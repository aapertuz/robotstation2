import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import test from "node:test";
import { buildCadExplosionParts } from "../scripts/generate-manifest.mjs";
import { REACHY_MINI_KNOWLEDGE, buildRobotSystemInstructions, getRobotKnowledge } from "../lib/robot-knowledge.ts";
import {
  AskValidationError,
  encodeSseEvent,
  parseAskRequest,
  parseSseChunk,
  splitAnswerIntoBoxes,
} from "../lib/qa-protocol.ts";
import { computeOverlayLayout, rectsOverlap, shouldAdoptRobotBounds } from "../lib/overlay-layout.ts";

// Let Node run the project's extensionless TypeScript imports as Next does.
const tsImports = registerHooks({
  resolve(specifier, context, resolve) {
    if (specifier.startsWith(".") && context.parentURL?.endsWith(".ts") && !/\.[^/]+$/.test(specifier)) {
      return resolve(`${specifier}.ts`, context);
    }
    return resolve(specifier, context);
  },
});
const { initialQaState, qaReducer, MAX_HISTORY_TURNS } = await import("../lib/qa-state.ts");
const { createRobotAskHandler } = await import("../app/api/robot-ask/route.ts");
tsImports.deregister();

test("the knowledge covers every part and subassembly in the Reachy Mini manifest", async () => {
  const generator = await readFile(new URL("../scripts/generate-manifest.mjs", import.meta.url), "utf8");
  const names = [...generator.matchAll(/put\("([^"]+)"/g)].map((match) => match[1]);
  for (const [, prefix] of generator.matchAll(/`([a-z_]+)\$\{i\}`/g)) {
    for (let i = 1; i <= 6; i++) names.push(`${prefix}${i}`);
  }
  const manifest = buildCadExplosionParts(names.map((name) => ({ name, center: [1, 1, 1] })));
  const groups = [...new Set(manifest.map((part) => part.subassembly))];

  assert.equal(manifest.length, 40);
  assert.equal(groups.length, 11);
  const knowledge = getRobotKnowledge("reachy-mini");
  assert.equal(knowledge, REACHY_MINI_KNOWLEDGE);
  assert.equal(knowledge.version, "1.13.0");
  assert.equal(getRobotKnowledge("unknown"), undefined);

  assert.deepEqual(Object.keys(knowledge.parts).sort(), [...names].sort());
  assert.deepEqual(Object.keys(knowledge.subassemblies).sort(), groups.sort());
  for (const { name, description } of [...Object.values(knowledge.parts), ...Object.values(knowledge.subassemblies)]) {
    assert.match(name, /[a-z]/i);
    assert.match(description, /[a-z]/i);
    assert.doesNotMatch(name + description, /_/);
  }
  const instructions = buildRobotSystemInstructions(knowledge);
  assert.match(instructions, /third person/);
  assert.match(instructions, /Reachy Mini Wireless.*Reachy Mini Lite/);
});

const firstTurn = { question: "What moves?", answer: "The head moves." };
const firstPayload = { slug: "reachy-mini", question: "What moves?" };

test("ask requests trim questions and history and default to empty history", () => {
  assert.deepEqual(parseAskRequest(firstPayload), { ...firstPayload, history: [] });
  assert.deepEqual(parseAskRequest({
    slug: " reachy-mini ",
    question: "  Can it turn? \n",
    history: [{ question: " What moves? ", answer: " The head moves. " }],
  }), { slug: "reachy-mini", question: "Can it turn?", history: [firstTurn] });
  assert.equal(parseAskRequest({ ...firstPayload, question: "x".repeat(600) }).question.length, 600);
  assert.equal(parseAskRequest({ ...firstPayload, history: Array(6).fill(firstTurn) }).history.length, 6);
});

test("ask requests reject unusable questions, slugs and history", () => {
  for (const value of [
    null,
    [],
    { ...firstPayload, question: "" },
    { ...firstPayload, question: " \n\t" },
    { ...firstPayload, question: 12 },
    { ...firstPayload, question: "x".repeat(601) },
    { ...firstPayload, slug: "../reachy-mini" },
    { ...firstPayload, slug: "reachy_ mini" },
    { ...firstPayload, history: null },
    { ...firstPayload, history: {} },
    { ...firstPayload, history: Array(7).fill(firstTurn) },
    { ...firstPayload, history: [{ question: "Hi" }] },
    { ...firstPayload, history: [{ ...firstTurn, question: "x".repeat(601) }] },
    { ...firstPayload, history: [{ ...firstTurn, answer: "x".repeat(2001) }] },
    { ...firstPayload, history: [{ ...firstTurn, answer: " " }] },
  ]) {
    assert.throws(() => parseAskRequest(value), AskValidationError);
  }
});

test("SSE preserves text and incomplete events across chunks", () => {
  const expected = [
    { type: "delta", text: "Its head moves.\n\nIt can turn 🤖" },
    { type: "delta", text: " left too." },
    { type: "done" },
    { type: "error", message: "Try again." },
  ];
  const wire = expected.map(encodeSseEvent).join("").replaceAll("\n", "\r\n");
  const events = [];
  let rest = "";
  for (const part of wire) {
    const parsed = parseSseChunk(rest + part);
    rest = parsed.rest;
    events.push(...parsed.events);
  }
  assert.deepEqual(events, expected);
  assert.equal(rest, "");
  assert.deepEqual(parseSseChunk(': keep-alive\n\ndata: {}\n\ndata: {"type":\n'), {
    events: [], rest: 'data: {"type":\n',
  });
});

test("answer boxes split on blank lines and fold overflow into the last card", () => {
  assert.deepEqual(splitAnswerIntoBoxes(" \n \n "), []);
  assert.deepEqual(splitAnswerIntoBoxes("One line.\nAnother line."), ["One line.\nAnother line."]);
  assert.deepEqual(splitAnswerIntoBoxes("  One.\r\n \r\n Two. "), ["One.", "Two."]);
  assert.deepEqual(splitAnswerIntoBoxes("One.\n\nTwo.\n\nThree."), ["One.", "Two.", "Three."]);
  assert.deepEqual(splitAnswerIntoBoxes("One.\n\nTwo.\n\nThree.\n\nFour."), ["One.", "Two.", "Three.\n\nFour."]);
  assert.deepEqual(splitAnswerIntoBoxes("One.\n\nTwo.\n\nThree.", 2), ["One.", "Two.\n\nThree."]);
});

const submit = (question) => ({ type: "SUBMIT_QUESTION", question });
const delta = (text) => ({ type: "STREAM_DELTA", text });
const complete = { type: "STREAM_COMPLETE", answeredAt: 500 };
const dismiss = { type: "DISMISS_OVERLAY" };
const clear = { type: "CLEAR_SESSION" };
const fail = { type: "STREAM_ERROR", message: "Try again." };

test("an answer survives dismissal for a follow-up until Clear", () => {
  const thinking = qaReducer(initialQaState, submit(firstTurn.question));
  assert.deepEqual(thinking, { phase: "thinking", question: firstTurn.question, history: [] });

  const partial = qaReducer(thinking, delta("The head "));
  assert.deepEqual(partial, {
    phase: "streaming", question: firstTurn.question, receivedText: "The head ", history: [],
  });

  const answered = qaReducer(qaReducer(partial, delta("moves.")), complete);
  assert.deepEqual(answered, { phase: "answered", ...firstTurn, answeredAt: 500, history: [firstTurn] });

  const hidden = qaReducer(answered, dismiss);
  assert.deepEqual(hidden, { phase: "idle", history: [firstTurn] });
  const next = qaReducer(hidden, submit("Can it turn?"));
  assert.deepEqual(next, { phase: "thinking", question: "Can it turn?", history: [firstTurn] });
  const stale = { ...dismiss, answeredAt: answered.answeredAt };
  assert.deepEqual(qaReducer(answered, stale), hidden);
  assert.deepEqual(qaReducer(next, stale), next);
  assert.deepEqual(qaReducer(next, clear), { phase: "idle", history: [] });
});

test("replacing or failing an active question preserves only completed history", () => {
  let state = qaReducer(initialQaState, submit(firstTurn.question));
  state = qaReducer(qaReducer(state, delta(firstTurn.answer)), complete);
  state = qaReducer(qaReducer(state, submit("Old question")), delta("Unfinished"));
  state = qaReducer(state, submit("New question"));
  assert.deepEqual(state, { phase: "thinking", question: "New question", history: [firstTurn] });
  assert.deepEqual(qaReducer(state, fail), {
    phase: "error", question: "New question", message: "Try again.", history: [firstTurn],
  });
  assert.deepEqual(qaReducer(qaReducer(state, dismiss), delta("Discarded")), { phase: "idle", history: [firstTurn] });
});

test("only the last six completed turns travel with a follow-up", () => {
  let state = initialQaState;
  for (let i = 0; i <= MAX_HISTORY_TURNS; i++) {
    state = [submit(`Question ${i}`), delta(`Answer ${i}`), complete].reduce(qaReducer, state);
  }
  assert.equal(state.history.length, 6);
  assert.deepEqual(state.history[0], { question: "Question 1", answer: "Answer 1" });
  assert.deepEqual(state.history.at(-1), { question: "Question 6", answer: "Answer 6" });
});

const desktopCases = [
  { width: 1440, height: 900, robotBounds: { x: 493, y: 15, width: 432, height: 867 } },
  { width: 1440, height: 900, robotBounds: { x: 445, y: 22, width: 485, height: 868 } },
  { width: 1024, height: 768, robotBounds: { x: 318, y: 13, width: 369, height: 740 } },
  { width: 1024, height: 768, robotBounds: { x: 277, y: 18, width: 414, height: 740 } },
];
const phoneCases = [
  { width: 390, height: 844, robotBounds: { x: 97, y: 233, width: 187, height: 376 } },
  { width: 390, height: 844, robotBounds: { x: 76, y: 236, width: 210, height: 376 } },
];

function layoutInput({ width, height, robotBounds }, cardHeights) {
  return {
    viewport: { width, height }, robotBounds, cardHeights,
    questionHeight: 54,
    controlsRect: { x: width - 248, y: 20, width: 228, height: 50 },
    dockRect: { x: 32, y: height - 68, width: width - 64, height: 52 },
  };
}

function assertNoOverlap(layout, input, checkCardsAgainstRobot, checkQuestionAgainstRobot = checkCardsAgainstRobot) {
  const { viewport, controlsRect, dockRect, robotBounds } = input;
  const items = [layout.question, ...layout.cards];
  for (const [index, rect] of items.entries()) {
    assert.ok(rect.width > 0 && rect.height > 0);
    assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= viewport.width);
    assert.ok(rect.y + rect.height <= viewport.height);
    const obstacles = [controlsRect, dockRect, ...items.slice(index + 1)];
    if (index === 0 ? checkQuestionAgainstRobot : checkCardsAgainstRobot) obstacles.push(robotBounds);
    for (const obstacle of obstacles) {
      assert.equal(rectsOverlap(rect, obstacle), false, JSON.stringify({ rect, obstacle }));
    }
  }
}

test("assembled and exploded desktop bounds leave room for one to three side cards", () => {
  for (const desktop of desktopCases) {
    for (const heights of [[85], [85, 132], [85, 132, 110]]) {
      const input = layoutInput(desktop, heights);
      const layout = computeOverlayLayout(input);
      assert.equal(layout.mode, "anchored");
      assert.equal(layout.cards.length, heights.length);
      assertNoOverlap(layout, input, true, false);
      const robotCenterX = desktop.robotBounds.x + desktop.robotBounds.width / 2;
      const questionCenterX = layout.question.x + layout.question.width / 2;
      assert.ok(Math.abs(questionCenterX - robotCenterX) <= 120);
      if (heights.length > 1) {
        const [left, right, extra] = layout.cards;
        assert.ok(left.x + left.width <= desktop.robotBounds.x);
        assert.ok(right.x >= desktop.robotBounds.x + desktop.robotBounds.width);
        if (extra) assert.ok(extra.x === right.x && extra.y >= right.y + right.height);
      }
    }
  }
});

test("a question with headroom sits above the robot and clears the controls", () => {
  const input = layoutInput({ width: 1440, height: 900, robotBounds: { x: 520, y: 240, width: 400, height: 430 } }, [88]);
  const layout = computeOverlayLayout(input);
  assert.equal(layout.mode, "anchored");
  assert.ok(layout.question.y + layout.question.height <= input.robotBounds.y);
  assert.ok(layout.cards[0].x > input.robotBounds.x);
  assertNoOverlap(layout, input, true);
});

test("narrow viewports and overly wide robot projections stack clear of both control groups", () => {
  const zoomedDesktop = { width: 1024, height: 768, robotBounds: { x: 92, y: 5, width: 840, height: 744 } };
  for (const viewport of [...phoneCases, zoomedDesktop]) {
    const input = layoutInput(viewport, [120, 190, 400]);
    const layout = computeOverlayLayout(input);
    assert.equal(layout.mode, "stacked");
    assertNoOverlap(layout, input, false);
    assert.equal(layout.cards.length, 3);
    assert.ok(layout.question.y < layout.cards[0].y && layout.cards[0].y < layout.cards[1].y);
  }
});

test("projection updates when a bound edge crosses the six-pixel deadband", () => {
  const previous = desktopCases[0].robotBounds;
  assert.equal(shouldAdoptRobotBounds(null, previous), true);
  assert.equal(shouldAdoptRobotBounds(previous, null), true);
  assert.equal(shouldAdoptRobotBounds(null, null), false);
  assert.equal(shouldAdoptRobotBounds(previous, { ...previous, y: previous.y + 5 }), false);
  assert.equal(shouldAdoptRobotBounds(previous, { ...previous, width: previous.width + 6 }), true);
});

function request(payload = firstPayload, signal) {
  return new Request("http://localhost/api/robot-ask", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal,
  });
}

const env = { OPENAI_API_KEY: "test-key" };

test("route fails calmly on invalid JSON, invalid input, unknown robots and missing configuration", async () => {
  const handler = createRobotAskHandler({ env: {}, openStream: () => assert.fail("Unexpected upstream call") });
  const malformed = new Request("http://localhost/api/robot-ask", { method: "POST", body: "{" });
  assert.equal((await handler(malformed)).status, 400);
  assert.equal((await handler(request({ ...firstPayload, question: "" }))).status, 400);
  assert.equal((await handler(request({ ...firstPayload, slug: "other-robot" }))).status, 404);
  const unavailable = await handler(request());
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { message: "Robot questions are unavailable right now." });
});

test("route replays the conversation to OpenAI and streams typed delta and done events", async () => {
  const handler = createRobotAskHandler({
    env,
    openStream: async (key, params, signal) => {
      assert.equal(key, env.OPENAI_API_KEY);
      assert.equal(params.model, "gpt-6.2-astra");
      assert.deepEqual(params.reasoning, { effort: "low" });
      assert.equal(params.stream, true);
      assert.equal(params.store, false);
      assert.equal(signal.aborted, false);
      assert.deepEqual(params.input, [
        { role: "user", content: firstTurn.question },
        { role: "assistant", content: firstTurn.answer },
        { role: "user", content: "Can it turn?" },
      ]);
      return (async function* () {
        yield { type: "response.created" };
        yield { type: "response.output_text.delta", delta: "Yes, it " };
        yield { type: "response.output_text.delta", delta: "can turn." };
        yield { type: "response.completed" };
      })();
    },
  });
  const response = await handler(request({ ...firstPayload, question: "Can it turn?", history: [firstTurn] }));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Content-Type"), /^text\/event-stream/);
  assert.deepEqual(parseSseChunk(await response.text()), {
    events: [{ type: "delta", text: "Yes, it " }, { type: "delta", text: "can turn." }, { type: "done" }],
    rest: "",
  });
});

test("route reports a calm SSE error on upstream failure or a truncated response", async () => {
  for (const openStream of [
    async () => { throw new Error("Private upstream details"); },
    async () => (async function* () {
      yield { type: "response.failed", message: "Private upstream details" };
    })(),
    async () => (async function* () {
      yield { type: "response.output_text.delta", delta: "An unfinished answer" };
    })(),
  ]) {
    let requestedModel;
    const handler = createRobotAskHandler({
      env: { ...env, OPENAI_MODEL: "configured-model" },
      openStream: async (key, params, signal) => {
        requestedModel = params.model;
        return openStream(key, params, signal);
      },
    });
    const text = await (await handler(request())).text();
    assert.equal(requestedModel, "configured-model");
    assert.doesNotMatch(text, /Private upstream details/);
    const { events } = parseSseChunk(text);
    assert.deepEqual(events.at(-1), { type: "error", message: "The answer was interrupted. Try asking again." });
    assert.equal(events.some((event) => event.type === "done"), false);
  }
});

for (const source of ["request signal", "reader cancel"]) {
  test(`aborting via ${source} closes the stream and cancels OpenAI`, { timeout: 1000 }, async () => {
    let upstreamSignal;
    const controller = new AbortController();
    const upstreamStopped = Promise.withResolvers();
    const handler = createRobotAskHandler({
      env,
      openStream: async (_key, _params, signal) => {
        upstreamSignal = signal;
        const stop = new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        return (async function* () {
          try {
            yield { type: "response.output_text.delta", delta: "A partial answer" };
            await stop;
            yield { type: "response.completed" };
          } finally {
            upstreamStopped.resolve();
          }
        })();
      },
    });
    const response = await handler(request(firstPayload, controller.signal));
    const reader = response.body.getReader();
    assert.equal((await reader.read()).done, false);
    if (source === "request signal") {
      controller.abort();
      assert.equal((await reader.read()).done, true);
    } else {
      await reader.cancel();
    }
    assert.equal(upstreamSignal.aborted, true);
    await upstreamStopped.promise;
  });
}
