export type Rect = Readonly<{ x: number; y: number; width: number; height: number }>;
export type ProjectedRobotBounds = Rect;
export type OverlayLayoutInput = Readonly<{
  viewport: Readonly<{ width: number; height: number }>;
  robotBounds: ProjectedRobotBounds | null;
  controlsRect: Rect | null;
  dockRect: Rect | null;
  questionHeight: number;
  cardHeights: readonly number[];
}>;
export type DialogCardPlacement = Rect;
export type OverlayLayoutResult = Readonly<{
  mode: "anchored" | "stacked";
  question: Rect;
  cards: readonly DialogCardPlacement[];
}>;

const margin = 16;
const gap = 12;
const minCardWidth = 216;
const maxCardWidth = 328;
const maxQuestionWidth = 440;

const right = (rect: Rect) => rect.x + rect.width;
const bottom = (rect: Rect) => rect.y + rect.height;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export function rectsOverlap(a: Rect, b: Rect, pad = 0): boolean {
  return a.x < right(b) + pad && b.x < right(a) + pad && a.y < bottom(b) + pad && b.y < bottom(a) + pad;
}

export function shouldAdoptRobotBounds(
  prev: ProjectedRobotBounds | null,
  next: ProjectedRobotBounds | null,
  deadbandPx = 6,
): boolean {
  if (!prev || !next) return prev !== next;
  return Math.max(
    Math.abs(prev.x - next.x),
    Math.abs(prev.y - next.y),
    Math.abs(right(prev) - right(next)),
    Math.abs(bottom(prev) - bottom(next)),
  ) >= deadbandPx;
}

function fitRect(
  lane: Rect,
  size: Pick<Rect, "width" | "height">,
  anchor: Pick<Rect, "x" | "y">,
  obstacles: readonly Rect[],
  minHeight = size.height,
): Rect | null {
  const { width } = size;
  if (width > lane.width || minHeight > lane.height) return null;

  const clampX = (x: number) => clamp(x, lane.x, right(lane) - width);
  const xs = [clampX(anchor.x)];
  for (const obstacle of obstacles) {
    xs.push(clampX(obstacle.x - gap - width), clampX(right(obstacle) + gap));
  }

  const blockers = [...obstacles].sort((a, b) => a.y - b.y);
  let best: Rect | null = null;
  let score = Infinity;
  for (const x of xs) {
    let top = lane.y;
    const consider = (end: number) => {
      const height = Math.min(size.height, end - top);
      if (height < minHeight) return;
      const y = clamp(anchor.y, top, end - height);
      const distance = (x - anchor.x) ** 2 + (y - anchor.y) ** 2;
      if (!best || height > best.height || (height === best.height && distance < score)) {
        best = { x, y, width, height };
        score = distance;
      }
    };

    for (const obstacle of blockers) {
      if (x >= right(obstacle) + gap || x + width + gap <= obstacle.x) continue;
      consider(Math.min(bottom(lane), obstacle.y - gap));
      top = Math.max(top, bottom(obstacle) + gap);
    }
    consider(bottom(lane));
  }
  return best;
}

function fitHeights(wanted: readonly number[], available: number): number[] {
  // Give short cards their natural height and share the remaining space among longer ones.
  const heights = Array<number>(wanted.length);
  let remaining = available;
  const byHeight = wanted.map((height, index) => ({ height, index })).sort((a, b) => a.height - b.height);
  byHeight.forEach(({ height, index }, order) => {
    const allocated = Math.min(height, remaining / (wanted.length - order));
    heights[index] = allocated;
    remaining -= allocated;
  });
  return heights;
}

function stackCards(input: OverlayLayoutInput, safe: Rect, cardHeights: readonly number[]): OverlayLayoutResult {
  const top = Math.min(
    bottom(safe),
    Math.max(safe.y, input.controlsRect ? bottom(input.controlsRect) + gap : safe.y),
  );
  const height = bottom(safe) - top;
  const spacing = Math.min(8, height / (2 * Math.max(1, cardHeights.length)));
  const available = Math.max(0, height - spacing * cardHeights.length);
  const heights = fitHeights([input.questionHeight, ...cardHeights], available);

  const width = Math.min(maxQuestionWidth, safe.width);
  const x = safe.x + (safe.width - width) / 2;
  let y = top + available - heights.reduce((sum, height) => sum + height, 0);
  const placements = heights.map((height) => {
    const rect = { x, y, width, height };
    y += height + spacing;
    return rect;
  });
  const [question, ...cards] = placements;
  return { mode: "stacked", question, cards };
}

export function computeOverlayLayout(input: OverlayLayoutInput): OverlayLayoutResult {
  const { viewport, robotBounds: robot, controlsRect, dockRect, questionHeight } = input;
  const cardHeights = input.cardHeights.slice(0, 3);
  const safe: Rect = {
    x: margin,
    y: margin,
    width: Math.max(0, viewport.width - 2 * margin),
    height: Math.max(0, Math.min(viewport.height - margin, dockRect ? dockRect.y - gap : Infinity) - margin),
  };
  if (!robot || viewport.width < 820) return stackCards(input, safe, cardHeights);

  const left = { ...safe, width: Math.max(0, Math.min(robot.x - gap, right(safe)) - safe.x) };
  const rightX = clamp(right(robot) + gap, safe.x, right(safe));
  const rightLane = { ...safe, x: rightX, width: right(safe) - rightX };
  const firstLane = rightLane.width >= left.width ? rightLane : left;
  const columns = cardHeights.length <= 1
    ? [{ lane: firstLane, heights: cardHeights }]
    : [{ lane: left, heights: cardHeights.slice(0, 1) }, { lane: rightLane, heights: cardHeights.slice(1) }];
  if (columns.some(({ lane }) => lane.width < minCardWidth)) {
    return stackCards(input, safe, cardHeights);
  }

  const obstacles = controlsRect ? [controlsRect] : [];
  const above = { ...safe, height: clamp(robot.y - gap - safe.y, 0, safe.height) };
  const questionWidth = Math.min(maxQuestionWidth, safe.width);
  const questionAnchorX = robot.x + (robot.width - questionWidth) / 2;
  const questionOptions = [
    fitRect(above, { width: questionWidth, height: questionHeight }, {
      x: questionAnchorX,
      y: robot.y - gap - questionHeight,
    }, obstacles),
    fitRect(
      { ...safe, height: Math.min(safe.height, questionHeight + 8) },
      { width: questionWidth, height: questionHeight },
      { x: questionAnchorX, y: safe.y },
      obstacles,
      Math.min(questionHeight, 46),
    ),
  ];

  for (const question of questionOptions) {
    if (!question) continue;
    const cards: Rect[] = [];
    for (const { lane, heights } of columns) {
      if (!heights.length) continue;
      const width = Math.min(maxCardWidth, lane.width);
      const spacing = gap * (heights.length - 1);
      const height = heights.reduce((sum, height) => sum + height, spacing);
      const minHeight = heights.reduce((sum, height) => sum + Math.min(44, height), spacing);
      const column = fitRect(lane, { width, height }, {
        x: lane === left ? right(lane) - width : lane.x,
        y: robot.y + robot.height * 0.44 - height / 2,
      }, [...obstacles, question], minHeight);
      if (!column) break;
      let y = column.y;
      for (const height of fitHeights(heights, column.height - spacing)) {
        cards.push({ x: column.x, y, width, height });
        y += height + gap;
      }
    }
    if (cards.length === cardHeights.length) return { mode: "anchored", question, cards };
  }

  return stackCards(input, safe, cardHeights);
}
