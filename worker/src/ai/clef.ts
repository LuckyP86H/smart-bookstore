// Cloudflare Clef client (WP-8D). Clef is a decision model on Workers AI
// with the same System One question and answer shapes as Jev, so this is
// the same TypedQuestionClient contract over the AI binding. Differences:
//   * images go in a top-level `images` list, placed before the state; the
//     state field the questions name says so;
//   * no outside company, no key and no per-request retention: it spends
//     the account's Workers AI neurons.
// Not wired into any service. WP-8D measures it beside the pre-registered
// pair (research/b-photo/PROTOCOL.md).
// Source: developers.cloudflare.com/workers-ai/models/clef-2 and the
// model's published schema (read 2027-01-02).

import type { Db } from "../db/client";
import { finishRun, startRun } from "./runs";
import {
  bytesToBase64,
  readTypedAnswers,
  validateQuestions,
  type AskRequest,
  type AskResult,
  type TypedQuestionClient,
} from "./jev";
import type { VisionAiBinding } from "./vision";

export const CLEF_DEFAULT_MODEL = "@cf/cloudflare/clef-2";

export class ClefError extends Error {
  constructor(readonly code: "invalid_request" | "provider" | "malformed", message: string) {
    super(`clef ${code}: ${message}`);
    this.name = "ClefError";
  }
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function imageInput(image: { bytes: Uint8Array; format: "jpg" | "png" }) {
  return {
    content_type: image.format === "jpg" ? "image/jpeg" : "image/png",
    base64: bytesToBase64(image.bytes),
  };
}

function count(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null;
}

export function createClefClient(config: {
  ai: VisionAiBinding;
  db: Db;
  model?: string;
}): TypedQuestionClient {
  const model = config.model ?? CLEF_DEFAULT_MODEL;
  return {
    attemptsPerCall: 1,
    async ask(request: AskRequest): Promise<AskResult> {
      try {
        validateQuestions(request.questions);
      } catch (err) {
        throw new ClefError("invalid_request", message(err));
      }
      const state = request.image
        ? { ...request.state, [request.image.field]: "The attached image." }
        : request.state;
      const runId = await startRun(config.db, {
        kind: request.kind,
        provider: "workers-ai",
        model,
        listingId: request.listingId ?? null,
        parentRunId: request.parentRunId ?? null,
        input: request.record ?? {
          state,
          questions: request.questions,
          image_bytes: request.image?.bytes.length ?? null,
        },
      });
      let raw: unknown = null;
      try {
        try {
          raw = await config.ai.run(model, {
            model: model.slice(model.lastIndexOf("/") + 1),
            state,
            questions: request.questions,
            ...(request.image ? { images: [imageInput(request.image)] } : {}),
          });
        } catch (err) {
          throw new ClefError("provider", message(err));
        }
        const body = (raw ?? {}) as { model?: unknown; answers?: unknown; usage?: Record<string, unknown> };
        let answers;
        try {
          answers = readTypedAnswers(request.questions, body.answers);
        } catch (err) {
          throw new ClefError("malformed", message(err));
        }
        const usage = {
          inputTokens: count(body.usage?.input_tokens),
          outputTokens: count(body.usage?.output_tokens),
        };
        await finishRun(config.db, runId, { output: { answers }, ...usage });
        return {
          provider: "workers-ai",
          model: typeof body.model === "string" ? body.model : model,
          calibrated: true,
          answers,
          unanswered: [],
          usage,
          runId,
          attempts: 1,
        };
      } catch (err) {
        const usage = ((raw ?? {}) as { usage?: Record<string, unknown> }).usage;
        await finishRun(config.db, runId, {
          inputTokens: count(usage?.input_tokens),
          outputTokens: count(usage?.output_tokens),
          error: request.record ? "clef error" : message(err),
        });
        throw err;
      }
    },
  };
}
