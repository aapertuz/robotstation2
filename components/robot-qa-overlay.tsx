"use client";

import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, FormEvent, MouseEvent, RefObject } from "react";
import { computeOverlayLayout, type ProjectedRobotBounds, type Rect } from "@/lib/overlay-layout";
import { MAX_QUESTION_LENGTH, parseSseChunk, splitAnswerIntoBoxes, type AskRequestPayload } from "@/lib/qa-protocol";
import { initialQaState, qaReducer, STALE_DISMISS_MS, type QaOverlayState } from "@/lib/qa-state";

const reducedMotionQuery = "(prefers-reduced-motion: reduce)";
const requestFailed = "The answer was interrupted. Try asking again.";

function subscribeToMotionPreference(onChange: () => void) {
  const query = window.matchMedia(reducedMotionQuery);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

function useAnswerReveal(text: string) {
  const reducedMotion = useSyncExternalStore(
    subscribeToMotionPreference,
    () => window.matchMedia(reducedMotionQuery).matches,
    () => false,
  );
  const [length, setLength] = useState(0);
  const progress = useRef({ length: 0, time: 0 });

  useLayoutEffect(() => {
    if (progress.current.length >= text.length) return;

    const startedAt = performance.now();
    progress.current.time = Math.max(progress.current.time, startedAt - 1000 / 60);
    let frame = requestAnimationFrame(advance);

    function advance(now: number) {
      const cursor = progress.current;
      const elapsed = Math.max(0, now - cursor.time) / 1000;
      const backlog = text.length - cursor.length;
      const speed = 75 + Math.max(0, backlog - 7.5) * 10;
      cursor.length = reducedMotion ? text.length : Math.min(text.length, cursor.length + speed * elapsed);
      cursor.time = now;
      let end = Math.floor(cursor.length);
      if (end > 0 && (text.codePointAt(end - 1) ?? 0) > 0xffff) end -= 1;
      setLength(end);
      if (cursor.length < text.length) frame = requestAnimationFrame(advance);
    }

    return () => cancelAnimationFrame(frame);
  }, [text, reducedMotion]);

  return reducedMotion ? text : text.slice(0, length);
}

type OverlayMetrics = {
  viewport: { width: number; height: number };
  controlsRect: Rect | null;
  dockRect: Rect;
};

type OverlayProps = {
  slug: string;
  stage: RefObject<HTMLDivElement | null>;
  controls: RefObject<HTMLDivElement | null>;
  robotBounds: ProjectedRobotBounds | null;
};

function useOverlayMetrics(
  stage: OverlayProps["stage"],
  controls: OverlayProps["controls"],
  dock: RefObject<HTMLFormElement | null>,
) {
  const [metrics, setMetrics] = useState<OverlayMetrics | null>(null);

  useLayoutEffect(() => {
    const stageElement = stage.current;
    const controlsElement = controls.current;
    const dockElement = dock.current;
    if (!stageElement || !dockElement) return;

    const measure = () => {
      const origin = stageElement.getBoundingClientRect();
      function localRect(element: HTMLElement): Rect {
        const { x, y, width, height } = element.getBoundingClientRect();
        return { x: x - origin.x, y: y - origin.y, width, height };
      }

      setMetrics({
        viewport: { width: origin.width, height: origin.height },
        controlsRect: controlsElement ? localRect(controlsElement) : null,
        dockRect: localRect(dockElement),
      });
    };

    const observer = new ResizeObserver(measure);
    observer.observe(stageElement);
    observer.observe(dockElement);
    if (controlsElement) observer.observe(controlsElement);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [stage, controls, dock]);

  return metrics;
}

function position(rect: Rect | undefined): CSSProperties {
  if (!rect) return { visibility: "hidden" };
  return { left: rect.x, top: rect.y, width: rect.width, maxHeight: rect.height };
}

function QaOverlayTurn({ state, metrics, robotBounds, onDismiss, onStale }: {
  state: Exclude<QaOverlayState, { phase: "idle" }>;
  metrics: OverlayMetrics;
  robotBounds: ProjectedRobotBounds | null;
  onDismiss: (event: MouseEvent<HTMLButtonElement>) => void;
  onStale: (answeredAt: number) => void;
}) {
  const turn = useRef<HTMLDivElement>(null);
  const [heights, setHeights] = useState<readonly number[]>([]);
  const [activity, setActivity] = useState({ hover: false, focus: false, last: 0 });
  const text = state.phase === "streaming" ? state.receivedText.trimStart() : state.phase === "answered" ? state.answer : "";
  const revealed = useAnswerReveal(text);
  const answerBoxes = splitAnswerIntoBoxes(revealed);
  const thinking = state.phase !== "error" && answerBoxes.length === 0;
  const boxes = state.phase === "error" ? [state.message] : thinking ? ["Thinking…"] : answerBoxes;
  const boxCount = boxes.length;
  const answeredAt = state.phase === "answered" ? state.answeredAt : null;

  useLayoutEffect(() => {
    const elements = [...(turn.current?.querySelectorAll("[data-qa-measure]") ?? [])];
    const observer = new ResizeObserver(() => {
      const next = elements.map((element) => Math.ceil(element.getBoundingClientRect().height) + 2);
      setHeights((previous) => next.length === previous.length && next.every((height, index) => height === previous[index])
        ? previous
        : next);
    });
    elements.forEach((element) => observer.observe(element));
    return () => observer.disconnect();
  }, [boxCount]);

  useEffect(() => {
    if (answeredAt === null || activity.hover || activity.focus) return;
    const staleAt = Math.max(answeredAt, activity.last) + STALE_DISMISS_MS;
    const timer = window.setTimeout(() => onStale(answeredAt), Math.max(0, staleAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [answeredAt, activity, onStale]);

  const layout = computeOverlayLayout({
    ...metrics,
    robotBounds,
    questionHeight: heights[0] ?? 46,
    cardHeights: boxes.map((_, index) => heights[index + 1] ?? 44),
  });

  return (
    <div
      ref={turn}
      className="pointer-events-none absolute inset-0"
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") setActivity((value) => ({ ...value, hover: true }));
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === "mouse") setActivity((value) => ({ ...value, hover: false, last: Date.now() }));
      }}
      onPointerDown={() => setActivity((value) => ({ ...value, last: Date.now() }))}
      onFocus={() => setActivity((value) => ({ ...value, focus: true }))}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setActivity((value) => ({ ...value, focus: false, last: Date.now() }));
        }
      }}
    >
      <div data-testid="qa-question" className="stark-qa-panel stark-qa-question" style={position(layout.question)}>
        <div data-qa-measure className="stark-qa-question-content">
          <p>{state.question}</p>
          <button className="stark-qa-button" type="button" onClick={onDismiss}>Dismiss</button>
        </div>
      </div>
      {boxes.map((box, index) => (
        <div
          key={index}
          data-testid="qa-dialog-box"
          data-thinking={thinking}
          className="stark-qa-panel stark-qa-card"
          style={position(layout.cards[index])}
        >
          <p data-qa-measure>{box}</p>
        </div>
      ))}
      <div className="sr-only" role="status" aria-atomic="true">
        {state.phase === "answered" ? state.answer : state.phase === "error" ? state.message : "Thinking…"}
      </div>
    </div>
  );
}

export function RobotQaOverlay({ slug, stage, controls, robotBounds }: OverlayProps) {
  const [state, dispatch] = useReducer(qaReducer, initialQaState);
  const [turnNumber, nextTurn] = useReducer((turn: number) => turn + 1, 0);
  const [question, setQuestion] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const dock = useRef<HTMLFormElement>(null);
  const active = useRef<AbortController | null>(null);
  const metrics = useOverlayMetrics(stage, controls, dock);

  const stopStream = useCallback(() => {
    active.current?.abort();
    active.current = null;
  }, []);

  useEffect(() => stopStream, [stopStream]);

  const dismiss = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    stopStream();
    dispatch({ type: "DISMISS_OVERLAY" });
    if (event.detail === 0) input.current?.focus({ preventScroll: true });
  }, [stopStream]);

  const dismissStale = useCallback((answeredAt: number) => {
    dispatch({ type: "DISMISS_OVERLAY", answeredAt });
  }, []);

  function clear(event: MouseEvent<HTMLButtonElement>) {
    stopStream();
    dispatch({ type: "CLEAR_SESSION" });
    setQuestion("");
    if (event.detail === 0) input.current?.focus({ preventScroll: true });
  }

  async function ask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = question.trim();
    if (!value) return;

    stopStream();
    const controller = new AbortController();
    active.current = controller;
    const payload: AskRequestPayload = { slug, question: value, history: state.history };
    nextTurn();
    dispatch({ type: "SUBMIT_QUESTION", question: value });
    setQuestion("");

    try {
      const response = await fetch("/api/robot-ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!response.ok) {
        const error: unknown = await response.json().catch(() => undefined);
        if (!controller.signal.aborted) {
          const message = error && typeof error === "object" && "message" in error && typeof error.message === "string"
            ? error.message
            : requestFailed;
          dispatch({ type: "STREAM_ERROR", message });
        }
        return;
      }
      if (!response.body) throw new Error(requestFailed);

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        while (!controller.signal.aborted) {
          const chunk = await reader.read();
          if (controller.signal.aborted) return;
          if (chunk.done) break;

          const parsed = parseSseChunk(buffer + decoder.decode(chunk.value, { stream: true }));
          buffer = parsed.rest;
          for (const event of parsed.events) {
            if (event.type === "done") {
              dispatch({ type: "STREAM_COMPLETE", answeredAt: Date.now() });
              return;
            }
            if (event.type === "error") {
              dispatch({ type: "STREAM_ERROR", message: event.message });
              return;
            }
            dispatch({ type: "STREAM_DELTA", text: event.text });
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      throw new Error(requestFailed);
    } catch {
      if (!controller.signal.aborted) dispatch({ type: "STREAM_ERROR", message: requestFailed });
    } finally {
      if (active.current === controller) active.current = null;
    }
  }

  return (
    <div className="pointer-events-none absolute inset-0 z-10">
      {state.phase !== "idle" && metrics && (
        <QaOverlayTurn
          key={turnNumber}
          state={state}
          metrics={metrics}
          robotBounds={robotBounds}
          onDismiss={dismiss}
          onStale={dismissStale}
        />
      )}
      <form ref={dock} data-testid="qa-input-dock" className="stark-qa-dock" onSubmit={ask}>
        <input
          ref={input}
          type="text"
          aria-label="Ask about Reachy Mini"
          placeholder="Ask about Reachy Mini"
          value={question}
          maxLength={MAX_QUESTION_LENGTH}
          autoComplete="off"
          enterKeyHint="send"
          onChange={(event) => setQuestion(event.currentTarget.value)}
        />
        <button className="stark-qa-button stark-qa-submit" type="submit" disabled={!question.trim()}>Ask</button>
        <button className="stark-qa-button" type="button" onClick={clear} disabled={state.phase === "idle" && !state.history.length && !question}>Clear</button>
      </form>
    </div>
  );
}
