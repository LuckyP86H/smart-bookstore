// Workers AI vision fallback client (P4 PR 8, WP-8C; plan §7.4).
//
// Same TypedQuestionClient contract as ai/jev.ts, so WP-8D can run
// Jev and this fallback on IDENTICAL AskRequests (same state, same
// image, same question ids and option keys) and score both with one
// scorer. The model is `@cf/meta/llama-3.2-11b-vision-instruct`
// (§1: 4,410 neurons/M input tokens), called through the existing
// Workers AI binding — never REST from the Worker (§16.5 reuse map).
//
// How the contract is met by a free-text model: ONE AI.run call per
// ask (the whole question batch in one prompt, like one Jev request),
// asking for a single JSON object {question_id: option_key | "yes" |
// "no"}. Answers are mapped onto the shared shapes:
//   * Choice -> { choice, probabilities: null } (no probabilities —
//     the model gives none, and none are invented);
//   * Noul   -> noul 1 for "yes", 0 for "no".
// `calibrated` is false. A question the model skips or answers with
// an unknown option lands in `unanswered` (never coerced to "no").
// An unparseable response is an error, logged and thrown.
//
// Every call is logged through ai/runs.ts with token counts when the
// binding reports `usage` (assumed shape, build log A9); neurons are
// left NULL because the binding does not report them per call.
//
// Owner/one-time note (build log A10): Meta's Llama 3.2 vision model
// on Workers AI is documented as requiring a one-time licence
// acceptance call ({ prompt: "agree" }) per account. This client never
// sends it — accepting terms is an owner action.

import type { Db } from "../db/client";
import { finishRun, startRun } from "./runs";
import {
  validateQuestions,
  type AskRequest,
  type AskResult,
  type TypedAnswer,
  type TypedQuestionClient,
} from "./jev";

export const VISION_DEFAULT_MODEL = "@cf/meta/llama-3.2-11b-vision-instruct";

/** The slice of the Workers AI binding this client needs (the `AI`
 * binding in env.ts satisfies it). */
export interface VisionAiBinding {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
}

export interface VisionClientConfig {
  ai: VisionAiBinding;
  db: Db;
  model?: string;
  maxTokens?: number;
}

export class VisionError extends Error {
  readonly code: "invalid_request" | "provider" | "malformed";
  constructor(code: VisionError["code"], message: string) {
    super(`vision ${code}: ${message}`);
    this.name = "VisionError";
    this.code = code;
  }
}

/** Builds the single prompt for a question batch (exported for tests
 * and for WP-8D's payload log). The image is passed once, as the
 * binding's `image` input; the prompt names its state field. */
export function buildVisionPrompt(request: AskRequest): string {
  const lines: string[] = [];
  if (request.image) {
    lines.push(
      `The attached image is the state field \`${request.image.field}\`.`,
    );
  }
  lines.push("State:", JSON.stringify(request.state, null, 1), "", "Questions:");
  for (const [id, q] of Object.entries(request.questions)) {
    if (q.type === "choice") {
      lines.push(`- ${id}: ${q.instructions} Answer with exactly one of these option keys:`);
      for (const [key, desc] of Object.entries(q.criteria)) lines.push(`    ${key}: ${desc}`);
    } else {
      lines.push(`- ${id}: ${q.instructions} Answer "yes" or "no".`);
      if (q.criteria) {
        lines.push(`    yes means: ${q.criteria.true}`, `    no means: ${q.criteria.false}`);
      }
    }
  }
  lines.push(
    "",
    "Reply with only one JSON object mapping each question id to its answer, " +
      'for example {"q1": "option_key", "q2": "yes"}.',
  );
  return lines.join("\n");
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Maps the model's JSON onto the shared answer shapes. */
export function parseVisionAnswers(
  request: AskRequest,
  responseText: string,
): { answers: Record<string, TypedAnswer>; unanswered: string[] } {
  const obj = extractJsonObject(responseText);
  if (obj === null) throw new VisionError("malformed", "response holds no JSON object");
  const answers: Record<string, TypedAnswer> = {};
  const unanswered: string[] = [];
  for (const [id, q] of Object.entries(request.questions)) {
    const value = typeof obj[id] === "string" ? (obj[id] as string).trim() : null;
    if (q.type === "choice") {
      const key = value?.toLowerCase() ?? null;
      if (key !== null && Object.hasOwn(q.criteria, key)) {
        answers[id] = { type: "choice", choice: key, probabilities: null };
      } else {
        unanswered.push(id);
      }
    } else {
      const v = value?.toLowerCase();
      if (v === "yes" || v === "true") answers[id] = { type: "noul", noul: 1 };
      else if (v === "no" || v === "false") answers[id] = { type: "noul", noul: 0 };
      else unanswered.push(id);
    }
  }
  return { answers, unanswered };
}

function finiteOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function createVisionClient(config: VisionClientConfig): TypedQuestionClient {
  const model = config.model ?? VISION_DEFAULT_MODEL;
  const maxTokens = config.maxTokens ?? 512;
  return {
    attemptsPerCall: 1,
    async ask(request: AskRequest): Promise<AskResult> {
      try {
        validateQuestions(request.questions);
      } catch (err) {
        throw new VisionError("invalid_request", err instanceof Error ? err.message : String(err));
      }
      const prompt = buildVisionPrompt(request);
      const inputs: Record<string, unknown> = { prompt, max_tokens: maxTokens, temperature: 0 };
      if (request.image) inputs.image = Array.from(request.image.bytes);
      const runId = await startRun(config.db, {
        kind: request.kind,
        provider: "workers-ai",
        model,
        listingId: request.listingId ?? null,
        parentRunId: request.parentRunId ?? null,
        input: {
          prompt,
          image: request.image
            ? { field: request.image.field, format: request.image.format, bytes: request.image.bytes.length }
            : null,
        },
      });
      let raw: unknown;
      try {
        raw = await config.ai.run(model, inputs);
      } catch (err) {
        const error = new VisionError("provider", err instanceof Error ? err.message : String(err));
        await finishRun(config.db, runId, { error: error.message });
        throw error;
      }
      const rec = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const usage =
        rec.usage !== null && typeof rec.usage === "object" ? (rec.usage as Record<string, unknown>) : {};
      const inputTokens = finiteOrNull(usage.prompt_tokens);
      const outputTokens = finiteOrNull(usage.completion_tokens);
      const text = typeof rec.response === "string" ? rec.response : "";
      let parsed: { answers: Record<string, TypedAnswer>; unanswered: string[] };
      try {
        parsed = parseVisionAnswers(request, text);
      } catch (err) {
        await finishRun(config.db, runId, {
          output: { response: text.slice(0, 2000) },
          inputTokens,
          outputTokens,
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
      await finishRun(config.db, runId, {
        output: { answers: parsed.answers, unanswered: parsed.unanswered, response: text.slice(0, 2000) },
        inputTokens,
        outputTokens,
      });
      return {
        provider: "workers-ai",
        model,
        calibrated: false,
        answers: parsed.answers,
        unanswered: parsed.unanswered,
        usage: { inputTokens, outputTokens },
        runId,
        attempts: 1,
      };
    },
  };
}
