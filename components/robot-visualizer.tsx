"use client";

import { useEffect, useRef, useState } from "react";
import type { ModelManifest, ViewerState } from "@/lib/model-manifest";
import type { ProjectedRobotBounds } from "@/lib/overlay-layout";
import { RobotQaOverlay } from "./robot-qa-overlay";
import { RobotSceneController, type RobotSceneInspection } from "./robot-scene";

const loadingState: ViewerState = {
  status: "loading",
  canZoomIn: false,
  canZoomOut: false,
};

const cornerPositions = [
  "top-3 left-3",
  "top-3 right-3 rotate-90",
  "bottom-3 right-3 rotate-180",
  "bottom-3 left-3 -rotate-90",
];

function ZoomIcon({ plus = false }: { plus?: boolean }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" className="size-5" fill="none">
      <path d={plus ? "M4.5 10h11M10 4.5v11" : "M4.5 10h11"} stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

export function RobotVisualizer({ manifest }: { manifest: ModelManifest }) {
  const container = useRef<HTMLDivElement>(null);
  const controls = useRef<HTMLDivElement>(null);
  const slider = useRef<HTMLInputElement>(null);
  const scene = useRef<RobotSceneController>(null);
  const [viewer, setViewer] = useState<ViewerState>(loadingState);
  const [explodePct, setExplodePct] = useState(0);
  const [robotBounds, setRobotBounds] = useState<ProjectedRobotBounds | null>(null);

  useEffect(() => {
    const host = container.current;
    if (!host) return;

    let active = true;
    let inspection: RobotSceneInspection;
    try {
      scene.current = new RobotSceneController(host, manifest, setViewer, setRobotBounds);
      inspection = scene.current.inspect();
    } catch (error) {
      const { framing } = manifest;
      inspection = Object.freeze({
        ready: false,
        error: error instanceof Error ? error.message : String(error),
        modelUrl: manifest.modelUrl,
        sha256: manifest.sha256,
        partCount: manifest.partCount,
        explode: 0,
        distance: Math.hypot(...framing.initialPosition.map((axis, index) => axis - framing.target[index])),
        minDistance: framing.minDistance,
        maxDistance: framing.maxDistanceAssembled,
        drawCalls: 0,
        triangles: 0,
        getPartWorldBoxes: () => [],
        getProjectedRobotBounds: () => null,
        setCamera: () => {},
      });
      queueMicrotask(() => {
        if (active) setViewer({ status: "unavailable", canZoomIn: false, canZoomOut: false });
      });
    }

    Object.defineProperty(window, "__robotStation", { value: inspection, configurable: true });

    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      const { target, key } = event;
      if (
        target instanceof HTMLElement &&
        target !== slider.current &&
        target.closest("input, textarea, select, [contenteditable='true'], [role='textbox']")
      ) return;

      if (key === "+" || key === "=") {
        event.preventDefault();
        scene.current?.zoomIn();
      } else if (key === "-" || key === "_") {
        event.preventDefault();
        scene.current?.zoomOut();
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => {
      active = false;
      window.removeEventListener("keydown", onKeyDown);
      scene.current?.dispose();
      scene.current = null;
      if (window.__robotStation === inspection) Reflect.deleteProperty(window, "__robotStation");
    };
  }, [manifest]);

  return (
    <main className="stark-stage fixed inset-0 overflow-hidden select-none">
      <div ref={container} className="stark-canvas absolute inset-0" />

      <div className="pointer-events-none absolute inset-0 text-sky-300/40" aria-hidden="true">
        {cornerPositions.map((position) => (
          <svg key={position} className={`absolute size-6 ${position}`} viewBox="0 0 24 24" fill="none">
            <path d="M1.5 20V1.5H20M5.5 12V5.5H12" stroke="currentColor" />
          </svg>
        ))}
      </div>

      <div className="stark-loader" data-loading={viewer.status === "loading"} aria-hidden="true">
        <div />
      </div>

      <div
        ref={controls}
        className="fixed top-5 right-5 z-20 flex items-center gap-1 rounded-lg border border-sky-400/30 bg-[#080e18]/90 p-1.5 shadow-[0_0_20px_#0ea5e91a] backdrop-blur-md"
        role="group"
        aria-label="Robot viewport controls"
      >
        <button
          className="stark-zoom"
          type="button"
          aria-label="Zoom in"
          disabled={!viewer.canZoomIn}
          onClick={() => scene.current?.zoomIn()}
        >
          <ZoomIcon plus />
        </button>
        <button
          className="stark-zoom"
          type="button"
          aria-label="Zoom out"
          disabled={!viewer.canZoomOut}
          onClick={() => scene.current?.zoomOut()}
        >
          <ZoomIcon />
        </button>
        <div className="ml-1 h-5 w-px bg-sky-400/20" aria-hidden="true" />
        <input
          ref={slider}
          className="stark-range"
          type="range"
          min={0}
          max={100}
          step={0.5}
          value={explodePct}
          aria-label="Explode robot assembly"
          aria-valuetext={`${Math.round(explodePct)}%`}
          onChange={(event) => {
            const value = event.currentTarget.valueAsNumber;
            setExplodePct(value);
            scene.current?.setExplode(value / 100);
          }}
        />
      </div>

      <RobotQaOverlay slug={manifest.slug} stage={container} controls={controls} robotBounds={robotBounds} />
    </main>
  );
}
