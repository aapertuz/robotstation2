export type QaTurn = Readonly<{ question: string; answer: string }>;
export type AskRequestPayload = Readonly<{ slug: string; question: string; history: readonly QaTurn[] }>;
export type QaStreamEvent =
  | { type: "delta"; text: string }
  | { type: "done" }
  | { type: "error"; message: string };

export const MAX_HISTORY_TURNS = 6;
export const MAX_QUESTION_LENGTH = 600;
export const MAX_HISTORY_ANSWER_LENGTH = 2_000;

export class AskValidationError extends Error {}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

function readText(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return;
  const text = value.trim();
  if (text.length > 0 && text.length <= limit) return text;
}

export function parseAskRequest(raw: unknown): AskRequestPayload {
  if (!isRecord(raw)) throw new AskValidationError("Send a question about the robot.");

  const slug = readText(raw.slug, 80);
  if (!slug || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    throw new AskValidationError("Choose a valid robot.");
  }

  const question = readText(raw.question, MAX_QUESTION_LENGTH);
  if (!question) {
    throw new AskValidationError(`Enter a question of up to ${MAX_QUESTION_LENGTH} characters.`);
  }

  const previous = raw.history === undefined ? [] : raw.history;
  if (!Array.isArray(previous) || previous.length > MAX_HISTORY_TURNS) {
    throw new AskValidationError("The question history is too long or invalid.");
  }

  const history = previous.map((turn: unknown): QaTurn => {
    if (!isRecord(turn)) throw new AskValidationError("The question history is invalid.");
    const question = readText(turn.question, MAX_QUESTION_LENGTH);
    const answer = readText(turn.answer, MAX_HISTORY_ANSWER_LENGTH);
    if (!question || !answer) throw new AskValidationError("The question history is invalid.");
    return { question, answer };
  });

  return { slug, question, history };
}

export function encodeSseEvent(event: QaStreamEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

function readSseEvent(frame: string): QaStreamEvent | undefined {
  const data = frame.split(/\r\n|\n/).filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, "")).join("\n");
  if (!data) return;

  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return;
  }

  if (!isRecord(raw)) return;
  if (raw.type === "delta" && typeof raw.text === "string") return { type: "delta", text: raw.text };
  if (raw.type === "done") return { type: "done" };
  if (raw.type === "error" && typeof raw.message === "string") return { type: "error", message: raw.message };
}

export function parseSseChunk(buffer: string): { events: QaStreamEvent[]; rest: string } {
  const frames = buffer.split(/\r?\n\r?\n/);
  const rest = frames.pop() ?? "";
  const events = [];
  for (const frame of frames) {
    const event = readSseEvent(frame);
    if (event) events.push(event);
  }
  return { events, rest };
}

export function splitAnswerIntoBoxes(text: string, maxBoxes = 3): readonly string[] {
  const limit = Math.max(1, Math.min(3, Math.floor(maxBoxes) || 1));
  const paragraphs = text.split(/\n\s*\n/).map((paragraph) => paragraph.trim()).filter(Boolean);
  if (paragraphs.length <= limit) return paragraphs;

  return [...paragraphs.slice(0, limit - 1), paragraphs.slice(limit - 1).join("\n\n")];
}
