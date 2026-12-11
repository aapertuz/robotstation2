import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";
import {
  clamp,
  computeExplodeMaxDistance,
  computeExplodeTarget,
  computeLogZoomDistance,
  computeZoomBoundsState,
  evaluatePartPosition,
  smoothstep,
} from "@/lib/explosion-math";
import type { ExplosionPartSpec, ModelManifest, Vec3, ViewerState } from "@/lib/model-manifest";
import { shouldAdoptRobotBounds, type ProjectedRobotBounds } from "@/lib/overlay-layout";

type ScenePart = Readonly<{
  spec: ExplosionPartSpec;
  object: THREE.Object3D;
  rest: Vec3;
}>;

type ModelLoad =
  | { kind: "loading" }
  | { kind: "loaded"; root: THREE.Group; parts: ScenePart[]; baseFoot: ScenePart | undefined }
  | { kind: "failed"; error: string };

type PartWorldBox = Readonly<{ name: string; min: Vec3; max: Vec3 }>;

export type RobotSceneInspection = Readonly<{
  ready: boolean;
  error: string | null;
  modelUrl: string;
  sha256: string;
  partCount: number;
  explode: number;
  distance: number;
  minDistance: number;
  maxDistance: number;
  drawCalls: number;
  triangles: number;
  getPartWorldBoxes: () => PartWorldBox[];
  getProjectedRobotBounds: () => ProjectedRobotBounds | null;
  setCamera: (position: Vec3, target: Vec3) => void;
}>;

declare global {
  interface Window {
    readonly __robotStation?: RobotSceneInspection;
  }
}

const studioPanels = [
  { size: [5.5, 1.6], position: [0, 4.8, 1.8], color: 0xe8f4ff, intensity: 5.2 },
  { size: [1.4, 6], position: [-4.6, 1.2, 2.2], color: 0xbae6fd, intensity: 3.8 },
  { size: [1.2, 5.5], position: [4.6, 0.8, -1.8], color: 0x38bdf8, intensity: 4.2 },
  { size: [4.2, 1.8], position: [0.4, 2.8, -4.8], color: 0x7dd3fc, intensity: 3.4 },
  { size: [2.4, 2.4], position: [3.2, 2, 3.6], color: 0xdbeafe, intensity: 2.6 },
  { size: [6, 6], position: [0, -4.2, 0], color: 0x0b2239, intensity: 1.4 },
] satisfies { size: [number, number]; position: Vec3; color: number; intensity: number }[];

function createStudioEnvironment(renderer: THREE.WebGLRenderer): THREE.WebGLRenderTarget {
  const studio = new THREE.Scene();
  studio.background = new THREE.Color(0x050a14);
  for (const { size, position, color, intensity } of studioPanels) {
    const panel = new THREE.Mesh(
      new THREE.PlaneGeometry(...size),
      new THREE.MeshBasicMaterial({
        color: new THREE.Color(color).multiplyScalar(intensity),
        toneMapped: false,
      }),
    );
    panel.position.set(...position);
    panel.lookAt(0, 0, 0);
    studio.add(panel);
  }

  const pmrem = new THREE.PMREMGenerator(renderer);
  try {
    return pmrem.fromScene(studio);
  } finally {
    pmrem.dispose();
    disposeMeshes(studio);
  }
}

function createFloorReticle(floorY: number): THREE.Group {
  const floor = new THREE.Group();
  floor.position.y = floorY;
  floor.rotation.x = -Math.PI / 2;
  const rings = [
    { inner: 0.118, outer: 0.1205, opacity: 0.32, color: 0x38bdf8 },
    { inner: 0.185, outer: 0.1865, opacity: 0.16, color: 0x38bdf8 },
    { inner: 0.255, outer: 0.2562, opacity: 0.08, color: 0x0ea5e9 },
  ];

  for (const { inner, outer, opacity, color } of rings) {
    floor.add(new THREE.Mesh(
      new THREE.RingGeometry(inner, outer, 128),
      new THREE.MeshBasicMaterial({
        color, opacity, transparent: true, depthWrite: false, side: THREE.DoubleSide, toneMapped: false,
      }),
    ));
  }

  const tickGeometry = new THREE.PlaneGeometry(0.005, 0.0008);
  const tickMaterial = new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    opacity: 0.22,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    toneMapped: false,
  });

  for (let cardinal = 0; cardinal < 4; cardinal++) {
    const angle = cardinal * Math.PI / 2;
    const tick = new THREE.Mesh(tickGeometry, tickMaterial);
    tick.position.set(Math.cos(angle) * 0.265, Math.sin(angle) * 0.265, 0);
    tick.rotation.z = angle;
    floor.add(tick);
  }

  return floor;
}

function addDirectionalLight(scene: THREE.Scene, color: number, intensity: number, position: Vec3) {
  const light = new THREE.DirectionalLight(color, intensity);
  light.position.set(...position);
  scene.add(light);
}

function disposeMeshes(root: THREE.Object3D, environment?: THREE.Texture) {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();
  const bitmaps = new Set<ImageBitmap>();
  root.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return;
    geometries.add(object.geometry);
    const meshMaterials = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of meshMaterials) materials.add(material);
  });
  for (const material of materials) {
    for (const value of Object.values(material)) {
      if (value instanceof THREE.Texture && value !== environment) textures.add(value);
    }
    material.dispose();
  }
  for (const texture of textures) {
    const image: unknown = texture.source.data;
    if (typeof ImageBitmap !== "undefined" && image instanceof ImageBitmap) bitmaps.add(image);
    texture.dispose();
  }
  for (const bitmap of bitmaps) bitmap.close();
  for (const geometry of geometries) geometry.dispose();
}

function collectParts(root: THREE.Group, specs: readonly ExplosionPartSpec[]): ScenePart[] {
  return specs.map((spec) => {
    const object = root.getObjectByName(spec.name);
    if (!object) throw new Error(`The GLB is missing manifest part "${spec.name}"`);
    return { spec, object, rest: object.position.toArray() };
  });
}

function dampTo(value: number, target: number, rate: number, delta: number): number {
  const next = THREE.MathUtils.damp(value, target, rate, delta);
  return Math.abs(next - target) < 0.0001 ? target : next;
}

export class RobotSceneController {
  private readonly scene = new THREE.Scene();
  private readonly renderer: THREE.WebGLRenderer;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly controls: OrbitControls;
  private readonly floorGroup: THREE.Group;
  private readonly observer: ResizeObserver;
  private readonly meshMaterials = new Set<THREE.MeshStandardMaterial>();
  private readonly cameraDirection = new THREE.Vector3();
  private readonly targetShift = new THREE.Vector3();
  private readonly robotBox = new THREE.Box3();
  private readonly cameraCorners = Array.from({ length: 8 }, () => new THREE.Vector3());
  private readonly projectedPoint = new THREE.Vector3();
  private projectedBounds: ProjectedRobotBounds | null = null;
  private boxedExplosion = -1;
  private viewportWidth = 0;
  private viewportHeight = 0;
  private environment: THREE.WebGLRenderTarget | null = null;
  private model: ModelLoad = { kind: "loading" };
  private disposed = false;
  private contextError: string | null = null;
  private previousFrame: number | null = null;
  private zoomDistance: number | null = null;
  private explodeTarget = 0;
  private explode = 0;
  private state: ViewerState = { status: "loading", canZoomIn: false, canZoomOut: false };

  constructor(
    private readonly container: HTMLElement,
    private readonly manifest: ModelManifest,
    private readonly onState: (state: ViewerState) => void,
    private readonly onBounds?: (bounds: ProjectedRobotBounds | null) => void,
  ) {
    const { framing } = manifest;
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      powerPreference: "high-performance",
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.AgXToneMapping;
    this.renderer.toneMappingExposure = 1.24;
    this.renderer.domElement.setAttribute("aria-hidden", "true");

    this.camera = new THREE.PerspectiveCamera(framing.fovDeg, 1, framing.near, framing.far);
    this.camera.position.set(...framing.initialPosition);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(...framing.target);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.06;
    this.controls.enablePan = false;
    this.controls.minPolarAngle = 0.12;
    this.controls.maxPolarAngle = Math.PI * 0.54;
    this.controls.minDistance = framing.minDistance;
    this.controls.maxDistance = framing.maxDistanceAssembled;
    this.controls.update();

    this.scene.environmentIntensity = 1.25;
    addDirectionalLight(this.scene, 0xe6f2ff, 1.4, [1.6, 2.8, 2.2]);
    addDirectionalLight(this.scene, 0x38bdf8, 1.15, [-2.2, 1.2, -2]);
    addDirectionalLight(this.scene, 0x94a3b8, 0.55, [2, -0.8, 1.4]);
    this.floorGroup = createFloorReticle(framing.floorY);
    this.floorGroup.visible = false;
    this.scene.add(this.floorGroup);

    const canvas = this.renderer.domElement;
    canvas.addEventListener("pointerdown", this.cancelZoom, { capture: true });
    canvas.addEventListener("wheel", this.cancelZoom, { capture: true, passive: true });
    canvas.addEventListener("webglcontextlost", this.onContextLost);
    canvas.addEventListener("webglcontextrestored", this.onContextRestored);
    container.append(canvas);
    this.observer = new ResizeObserver(this.resize);
    this.observer.observe(container);
    this.resize();
    this.renderer.setAnimationLoop(this.render);
    void this.loadModel();
  }

  private async loadModel() {
    let root: THREE.Group | undefined;
    try {
      await MeshoptDecoder.ready;
      if (this.disposed) return;
      const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
      const gltf = await loader.loadAsync(this.manifest.modelUrl);
      root = gltf.scene;
      if (this.disposed) {
        disposeMeshes(root);
        return;
      }

      const parts = collectParts(root, this.manifest.parts);
      const baseFoot = parts.find((part) => part.spec.name === "base_foot");
      if (!this.contextError) this.refreshEnvironment();

      root.traverse((object) => {
        if (!(object instanceof THREE.Mesh)) return;
        const materials = Array.isArray(object.material) ? object.material : [object.material];
        for (const material of materials) {
          if (!(material instanceof THREE.MeshStandardMaterial)) continue;
          const optical = material.name === "optic_glass";
          if (optical) material.depthWrite = false;
          material.envMapIntensity = optical ? 1.6 : 1.35;
          material.envMap = this.environment?.texture ?? null;
          this.meshMaterials.add(material);
        }
      });

      this.scene.add(root);
      this.model = { kind: "loaded", root, parts, baseFoot };
      this.floorGroup.visible = true;
    } catch (error) {
      if (this.disposed) return;
      if (root) disposeMeshes(root, this.environment?.texture);
      this.meshMaterials.clear();
      this.model = { kind: "failed", error: error instanceof Error ? error.message : String(error) };
      this.publishState("unavailable");
    }
  }

  private refreshEnvironment() {
    const environment = createStudioEnvironment(this.renderer);
    this.environment?.dispose();
    this.environment = environment;
    this.scene.environment = environment.texture;
    for (const material of this.meshMaterials) {
      material.envMap = environment.texture;
      material.needsUpdate = true;
    }
  }

  private resize = () => {
    const width = this.container.clientWidth;
    const height = this.container.clientHeight;
    if (!width || !height) return;
    this.viewportWidth = width;
    this.viewportHeight = height;

    const aspect = width / height;
    const { fovDeg } = this.manifest.framing;
    const halfFov = THREE.MathUtils.degToRad(fovDeg / 2);
    this.camera.aspect = aspect;
    this.camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(halfFov) / Math.min(1, aspect)));
    this.camera.updateProjectionMatrix();
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(width, height, false);
  };

  private onContextLost = (event: Event) => {
    event.preventDefault();
    this.contextError = "The WebGL context was lost";
    this.controls.enabled = false;
    this.cancelZoom();
    this.publishBounds(null);
    this.publishState("unavailable");
  };

  private onContextRestored = () => {
    this.contextError = null;
    this.previousFrame = null;
    try {
      if (this.model.kind === "loaded") this.refreshEnvironment();
      if (this.model.kind === "loading") this.publishState("loading");
      this.controls.enabled = true;
      this.resize();
    } catch (error) {
      this.contextError = error instanceof Error ? error.message : String(error);
      this.publishState("unavailable");
    }
  };

  private publishState(status: ViewerState["status"]) {
    const bounds = status === "ready"
      ? computeZoomBoundsState(
        this.zoomDistance ?? this.controls.getDistance(),
        this.controls.minDistance,
        this.controls.maxDistance,
      )
      : { canZoomIn: false, canZoomOut: false };
    if (
      status === this.state.status &&
      bounds.canZoomIn === this.state.canZoomIn &&
      bounds.canZoomOut === this.state.canZoomOut
    ) return;

    this.state = { status, ...bounds };
    this.onState(this.state);
  }

  setExplode(value: number) {
    this.explodeTarget = clamp(value, 0, 1);
  }

  zoomIn() {
    this.zoom("in");
  }

  zoomOut() {
    this.zoom("out");
  }

  private zoom(direction: "in" | "out") {
    if (this.state.status !== "ready") return;
    this.zoomDistance = computeLogZoomDistance(
      this.zoomDistance ?? this.controls.getDistance(),
      direction,
      this.controls.minDistance,
      this.controls.maxDistance,
    );
    this.publishState("ready");
  }

  private cancelZoom = () => {
    this.zoomDistance = null;
  };

  private setDistance(distance: number) {
    const { target } = this.controls;
    this.cameraDirection.subVectors(this.camera.position, target).setLength(distance);
    this.camera.position.copy(target).add(this.cameraDirection);
  }

  private updateExplosion(delta: number, model: Extract<ModelLoad, { kind: "loaded" }>) {
    if (this.explode === this.explodeTarget) return;
    const { framing } = this.manifest;
    const previous = this.explode;
    this.explode = dampTo(previous, this.explodeTarget, 16, delta);

    for (const part of model.parts) {
      part.object.position.set(...evaluatePartPosition(part.rest, part.spec, this.explode));
    }
    const footOffset = model.baseFoot ? model.baseFoot.object.position.y - model.baseFoot.rest[1] : 0;
    this.floorGroup.position.y = framing.floorY + footOffset;

    const target = computeExplodeTarget(framing, this.explode);
    this.targetShift.set(...target).sub(this.controls.target);
    this.camera.position.add(this.targetShift);
    this.controls.target.set(...target);
    this.controls.maxDistance = computeExplodeMaxDistance(framing, this.explode);

    const oldRadius = THREE.MathUtils.lerp(framing.assembledRadius, framing.explodedRadius, smoothstep(0, 1, previous));
    const newRadius = THREE.MathUtils.lerp(framing.assembledRadius, framing.explodedRadius, smoothstep(0, 1, this.explode));
    const scale = newRadius / oldRadius;
    const { minDistance, maxDistance } = this.controls;
    this.setDistance(clamp(this.controls.getDistance() * scale, minDistance, maxDistance));
    if (this.zoomDistance !== null) {
      this.zoomDistance = clamp(this.zoomDistance * scale, minDistance, maxDistance);
    }
  }

  private render = (time: number) => {
    if (this.contextError) return;
    const delta = this.previousFrame === null ? 1 / 60 : clamp((time - this.previousFrame) / 1000, 0, 0.05);
    this.previousFrame = time;

    if (this.model.kind === "loaded") this.updateExplosion(delta, this.model);
    if (this.zoomDistance !== null) {
      const distance = this.controls.getDistance();
      const next = Math.exp(dampTo(Math.log(distance), Math.log(this.zoomDistance), 17, delta));
      this.setDistance(next);
      if (Math.abs(next - this.zoomDistance) < 1e-12) this.cancelZoom();
    }

    this.controls.update(delta);
    this.renderer.render(this.scene, this.camera);
    if (this.model.kind === "loaded") {
      this.publishBounds(this.projectRobotBounds(this.model.root));
      this.publishState("ready");
    }
  };

  private publishBounds(bounds: ProjectedRobotBounds | null) {
    if (!shouldAdoptRobotBounds(this.projectedBounds, bounds)) return;
    this.projectedBounds = bounds;
    this.onBounds?.(bounds);
  }

  private projectRobotBounds(root: THREE.Group): ProjectedRobotBounds | null {
    if (this.boxedExplosion !== this.explode) {
      this.robotBox.setFromObject(root);
      this.boxedExplosion = this.explode;
    }
    if (this.robotBox.isEmpty()) return null;

    const { min, max } = this.robotBox;
    this.cameraCorners.forEach((corner, index) => {
      corner.set(index & 1 ? max.x : min.x, index & 2 ? max.y : min.y, index & 4 ? max.z : min.z)
        .applyMatrix4(this.camera.matrixWorldInverse);
    });

    let left = Infinity;
    let right = -Infinity;
    let top = Infinity;
    let bottom = -Infinity;
    const include = (point: THREE.Vector3) => {
      const { x, y } = this.projectedPoint.copy(point).applyMatrix4(this.camera.projectionMatrix);
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, -y);
      bottom = Math.max(bottom, -y);
    };

    // At close zoom, include the intersections where the box crosses the camera's near plane.
    const near = -this.camera.near;
    this.cameraCorners.forEach((corner, index) => {
      if (corner.z > near) return;
      include(corner);
      for (const axis of [1, 2, 4]) {
        const neighbor = this.cameraCorners[index ^ axis];
        if (neighbor.z <= near) continue;
        const fraction = (near - corner.z) / (neighbor.z - corner.z);
        include(this.projectedPoint.copy(corner).lerp(neighbor, fraction));
      }
    });

    const toX = (x: number) => (clamp(x, -1, 1) + 1) * this.viewportWidth / 2;
    const toY = (y: number) => (clamp(y, -1, 1) + 1) * this.viewportHeight / 2;
    const x = toX(left);
    const y = toY(top);
    const width = toX(right) - x;
    const height = toY(bottom) - y;
    return width > 0 && height > 0 ? { x, y, width, height } : null;
  }

  inspect(): RobotSceneInspection {
    const readMetrics = () => ({
      ready: this.state.status === "ready",
      error: this.contextError ?? (this.model.kind === "failed" ? this.model.error : null),
      explode: this.explode,
      distance: this.controls.getDistance(),
      maxDistance: this.controls.maxDistance,
      drawCalls: this.renderer.info.render.calls,
      triangles: this.renderer.info.render.triangles,
    });
    return Object.freeze({
      get ready() { return readMetrics().ready; },
      get error() { return readMetrics().error; },
      modelUrl: this.manifest.modelUrl,
      sha256: this.manifest.sha256,
      partCount: this.manifest.partCount,
      get explode() { return readMetrics().explode; },
      get distance() { return readMetrics().distance; },
      minDistance: this.controls.minDistance,
      get maxDistance() { return readMetrics().maxDistance; },
      get drawCalls() { return readMetrics().drawCalls; },
      get triangles() { return readMetrics().triangles; },
      getPartWorldBoxes: this.getPartWorldBoxes,
      getProjectedRobotBounds: () => this.projectedBounds,
      setCamera: this.setCamera,
    });
  }

  private getPartWorldBoxes = (): PartWorldBox[] => {
    if (this.model.kind !== "loaded") return [];
    this.scene.updateMatrixWorld(true);
    const box = new THREE.Box3();
    return this.model.parts.map(({ spec, object }) => {
      box.setFromObject(object, true);
      return { name: spec.name, min: box.min.toArray(), max: box.max.toArray() };
    });
  };

  private setCamera = (position: Vec3, target: Vec3) => {
    this.cancelZoom();
    this.camera.position.set(...position);
    this.controls.target.set(...target);
    this.controls.update();
  };

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.renderer.setAnimationLoop(null);
    this.observer.disconnect();

    const canvas = this.renderer.domElement;
    canvas.removeEventListener("pointerdown", this.cancelZoom, true);
    canvas.removeEventListener("wheel", this.cancelZoom, true);
    canvas.removeEventListener("webglcontextlost", this.onContextLost);
    canvas.removeEventListener("webglcontextrestored", this.onContextRestored);
    this.controls.dispose();

    disposeMeshes(this.scene, this.environment?.texture);
    this.environment?.dispose();
    this.scene.environment = null;
    this.scene.clear();
    this.meshMaterials.clear();
    this.model = { kind: "loading" };
    this.projectedBounds = null;
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    canvas.remove();
  }
}
