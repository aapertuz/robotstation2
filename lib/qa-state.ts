import { MAX_HISTORY_ANSWER_LENGTH, MAX_HISTORY_TURNS, type QaTurn } from "./qa-protocol";

export { MAX_HISTORY_TURNS };
export const STALE_DISMISS_MS = 60_000;

export type QaOverlayState =
  | { phase: "idle"; history: readonly QaTurn[] }
  | { phase: "thinking"; question: string; history: readonly QaTurn[] }
  | { phase: "streaming"; question: string; receivedText: string; history: readonly QaTurn[] }
  | { phase: "answered"; question: string; answer: string; answeredAt: number; history: readonly QaTurn[] }
  | { phase: "error"; question: string; message: string; history: readonly QaTurn[] };

export type QaAction =
  | { type: "SUBMIT_QUESTION"; question: string }
  | { type: "STREAM_DELTA"; text: string }
  | { type: "STREAM_COMPLETE"; answeredAt: number }
  | { type: "STREAM_ERROR"; message: string }
  | { type: "DISMISS_OVERLAY"; answeredAt?: number }
  | { type: "CLEAR_SESSION" };

export const initialQaState: QaOverlayState = { phase: "idle", history: [] };

export function qaReducer(state: QaOverlayState, action: QaAction): QaOverlayState {
  switch (action.type) {
    case "SUBMIT_QUESTION":
      return { phase: "thinking", question: action.question, history: state.history };
    case "STREAM_DELTA":
      if (state.phase === "thinking") return { ...state, phase: "streaming", receivedText: action.text };
      if (state.phase === "streaming") return { ...state, receivedText: state.receivedText + action.text };
      return state;
    case "STREAM_COMPLETE": {
      if (state.phase === "thinking") {
        return { phase: "error", question: state.question, history: state.history, message: "No answer came through. Try asking again." };
      }
      if (state.phase !== "streaming") return state;
      const { question, receivedText, history } = state;
      const answer = receivedText.trim();
      if (!answer) return { phase: "error", question, history, message: "No answer came through. Try asking again." };
      const turn = { question, answer: answer.slice(0, MAX_HISTORY_ANSWER_LENGTH).trimEnd() };
      return {
        phase: "answered",
        question,
        answer,
        answeredAt: action.answeredAt,
        history: [...history.slice(1 - MAX_HISTORY_TURNS), turn],
      };
    }
    case "STREAM_ERROR":
      if (state.phase !== "thinking" && state.phase !== "streaming") return state;
      return { phase: "error", question: state.question, message: action.message, history: state.history };
    case "DISMISS_OVERLAY":
      if (action.answeredAt !== undefined && (state.phase !== "answered" || state.answeredAt !== action.answeredAt)) {
        return state;
      }
      return { phase: "idle", history: state.history };
    case "CLEAR_SESSION":
      return initialQaState;
  }
}
