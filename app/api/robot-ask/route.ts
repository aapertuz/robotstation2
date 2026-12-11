import OpenAI from "openai";
import type { ResponseCreateParamsStreaming, ResponseStreamEvent } from "openai/resources/responses/responses";
import { AskValidationError, encodeSseEvent, parseAskRequest, type QaStreamEvent } from "../../../lib/qa-protocol";
import { buildRobotSystemInstructions, getRobotKnowledge } from "../../../lib/robot-knowledge";

const unavailable = "Robot questions are unavailable right now.";
const interrupted = "The answer was interrupted. Try asking again.";

type AskHandlerDeps = {
  env?: Pick<NodeJS.ProcessEnv, "OPENAI_API_KEY" | "OPENAI_MODEL">;
  openStream?: (
    apiKey: string,
    params: ResponseCreateParamsStreaming,
    signal: AbortSignal,
  ) => Promise<AsyncIterable<ResponseStreamEvent>>;
};

export function createRobotAskHandler({
  env,
  openStream = (apiKey, params, signal) => new OpenAI({ apiKey }).responses.create(params, { signal }),
}: AskHandlerDeps = {}) {
  return async function robotAsk(request: Request): Promise<Response> {
    let payload;
    try {
      payload = parseAskRequest(await request.json());
    } catch (error) {
      const message = error instanceof AskValidationError ? error.message : "Send a valid question.";
      return Response.json({ message }, { status: 400 });
    }

    const knowledge = getRobotKnowledge(payload.slug);
    if (!knowledge) return Response.json({ message: "Robot questions are unavailable for this model." }, { status: 404 });

    const settings = env ?? process.env;
    const apiKey = settings.OPENAI_API_KEY?.trim();
    if (!apiKey) return Response.json({ message: unavailable }, { status: 503 });

    const input: OpenAI.Responses.ResponseInput = [];
    for (const turn of payload.history) {
      input.push({ role: "user", content: turn.question }, { role: "assistant", content: turn.answer });
    }
    input.push({ role: "user", content: payload.question });

    const cancelled = new AbortController();
    const signal = AbortSignal.any([request.signal, cancelled.signal]);
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        if (signal.aborted) {
          controller.close();
          return;
        }

        const closeOnAbort = () => {
          if (!cancelled.signal.aborted) controller.close();
        };
        signal.addEventListener("abort", closeOnAbort, { once: true });
        const send = (event: QaStreamEvent) => controller.enqueue(encoder.encode(encodeSseEvent(event)));

        try {
          const stream = await openStream(apiKey, {
            model: settings.OPENAI_MODEL ?? "gpt-6.2-astra",
            reasoning: { effort: "low" },
            instructions: buildRobotSystemInstructions(knowledge),
            input,
            stream: true,
            store: false,
            max_output_tokens: 1_024,
          }, signal);

          let hasText = false;
          for await (const event of stream) {
            if (signal.aborted) return;
            if (event.type === "response.output_text.delta") {
              hasText ||= Boolean(event.delta.trim());
              send({ type: "delta", text: event.delta });
            } else if (event.type === "response.completed" && hasText) {
              send({ type: "done" });
              return;
            } else if (event.type === "response.failed" || event.type === "response.incomplete" || event.type === "error") {
              break;
            }
          }
          if (!signal.aborted) send({ type: "error", message: interrupted });
        } catch {
          if (!signal.aborted) send({ type: "error", message: interrupted });
        } finally {
          signal.removeEventListener("abort", closeOnAbort);
          if (!signal.aborted) controller.close();
        }
      },
      cancel(reason) {
        cancelled.abort(reason);
      },
    });

    return new Response(body, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  };
}

export const POST = createRobotAskHandler();
