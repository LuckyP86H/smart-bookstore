// TypeSafe Jev client for the Worker (P4 PR 8, WP-8C; plan §7, §7.3).
//
// Scope: the transport-level client only. It asks a batch of typed
// questions (Choice / Noul) about one state, optionally with ONE image,
// and returns typed answers. It decides nothing: callers (the shortlist
// flows in identity/shortlist.ts, wired by WP-8E) map answers to
// actions in code. Question wording lives in identity/shortlist.ts,
// never here.
//
// Rules this module enforces (plan §7, §7.3, §1):
//   * Version pin: the configured model must be an exact `jev-X.Y.Z`
//     at or above 1.14.0, and the model the response echoes must also
//     parse, be ≥ 1.14 and be the one asked for — anything else is
//     refused (JevError "version"), never silently accepted. Box needs 1.14; so does the
//     companion-Noul pattern the flows rely on.
//   * Image opt-in header `TypeSafe-Danger-Zone-Images: true` is sent
//     on every request that carries an image, and only then.
//   * Asset keys are UUIDs (crypto.randomUUID by default), and the
//     request is refused before any network call if the key is a
//     substring of any question text (instructions, criteria keys or
//     descriptions) or appears in the state anywhere other than the one
//     field that places the image. That is the 2026-11-10 `i` bug,
//     made impossible by construction.
//   * Each image is placed in the state exactly once (one field, one
//     asset) — the request shape allows a single image per call.
//   * Returned `confidence` is dropped from the typed answers: no
//     caller can gate on it (§7.3 "do not use the returned confidence
//     as a gate"; skill guidance "confidence is rarely the gate").
//     Choice probabilities and Noul values are kept.
//   * Box/Locate is not offered: no flow may depend on raw Locate
//     (§7.3). Score is not offered either: its request/response shape
//     was not observed offline and is not guessed (build log, A6).
//   * Every call is logged through ai/runs.ts (startRun before the
//     network call, finishRun with input/output token counts after).
//     A failed call is an `error` row and a thrown JevError — never an
//     answer (a failed call is not a "no").
//
// Dependency injection: apiKey, model pin, fetch, ledger Db, timeout,
// retries and the asset-key generator are all passed in. env.ts wiring
// (TYPESAFE_API_KEY secret, model var) is WP-8E's job.
//
// API shape source (no network was used to build this): the
// 2026-11-10 live-test scripts and raw results (research/jev-test-
// 2026-11-10/run.mjs, results.json; in git object ec3f8c2) and the
// offline helper's payload in scripts/catalogue/second_opinion.py
// (`jev_ask`, pinned `jev-1.14.0`; it shells out to a VM helper that is
// not in this repo). Every assumption is listed in
// docs/WP-8C-BUILD-LOG.md §"API assumptions".

import type { Db } from "../db/client";
import { finishRun, startRun } from "./runs";

// ---------------------------------------------------------------------------
// The typed-question contract (shared with ai/vision.ts for parity)
// ---------------------------------------------------------------------------

/** A Choice: exactly one option is picked. Option keys are sent to the
 * model, so they must describe content (never `A`/`option_1`). */
export interface ChoiceQuestion {
  type: "choice";
  instructions: string;
  /** option key -> description of that option. */
  criteria: Record<string, string>;
}

/** A Noul: the probability that a statement is true. */
export interface NoulQuestion {
  type: "noul";
  instructions: string;
  criteria?: { true: string; false: string };
}

export type TypedQuestion = ChoiceQuestion | NoulQuestion;

/** One image, placed in the state once at `field`. */
export interface AskImage {
  /** State field that will hold the asset reference; questions refer
   * to the image as `field` in backticks. */
  field: string;
  bytes: Uint8Array;
  format: "jpg" | "png";
}

export interface AskRequest {
  /** ai_runs.kind for the ledger row (e.g. "photo_edition_identify"). */
  kind: string;
  /** JSON state with named fields. Must not contain image bytes. */
  state: Record<string, unknown>;
  image?: AskImage;
  questions: Record<string, TypedQuestion>;
  listingId?: number | bigint | null;
  parentRunId?: number | bigint | null;
  /** What ai_runs keeps in place of the state and questions, when those
   * hold something the ledger must not (a shopper's words). The API's
   * error text, which can quote the request, is then left out too. */
  record?: Record<string, unknown>;
}

export interface ChoiceAnswer {
  type: "choice";
  choice: string;
  /** Per-option probability; null when the provider gives none
   * (Workers AI vision). */
  probabilities: Record<string, number> | null;
}

export interface NoulAnswer {
  type: "noul";
  /** Probability the statement is true, in [0, 1]. */
  noul: number;
}

export type TypedAnswer = ChoiceAnswer | NoulAnswer;

export interface AskResult {
  provider: "typesafe" | "workers-ai";
  /** Model id the provider reports (Jev: the response echo). */
  model: string;
  /** True only when probabilities are calibrated (Jev). Vision answers
   * are 0/1 readings of free text. */
  calibrated: boolean;
  answers: Record<string, TypedAnswer>;
  /** Question ids the provider did not answer validly. Always empty for
   * Jev (a missing answer throws); vision records them here so a
   * benchmark keeps the rest of the request. */
  unanswered: string[];
  usage: { inputTokens: number | null; outputTokens: number | null };
  /** ai_runs.id of the ledger row for this call. */
  runId: number;
  /** HTTP attempts (Jev) or model calls (vision) spent on this ask. */
  attempts: number;
}

/** What both clients implement, so WP-8D benchmarks them on identical
 * inputs. */
export interface TypedQuestionClient {
  ask(request: AskRequest): Promise<AskResult>;
  /** Upper bound on outbound subrequests one ask() can spend
   * (1 + retries) — the shortlist budget arithmetic reads this. */
  readonly attemptsPerCall: number;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** The pinned model the offline helper uses (second_opinion.py). */
export const JEV_DEFAULT_MODEL = "jev-1.14.0";
export const JEV_MIN_VERSION: readonly [number, number] = [1, 14];
export const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
export const JEV_IMAGE_HEADER = "TypeSafe-Danger-Zone-Images";
/** Vendor request limit quoted in plan §7.3. Requests whose state is
 * estimated above this are refused before sending. */
export const JEV_MAX_INPUT_TOKENS = 64_000;
/** Measured 2026-11-10: a 1,200-px image ≈ 3,800 input tokens once. */
export const JEV_IMAGE_TOKEN_ESTIMATE = 4_000;
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_RETRIES = 1;
const MIN_ASSET_KEY_LENGTH = 32;

export interface JevClientConfig {
  apiKey: string;
  /** Exact pinned model id, `jev-X.Y.Z` ≥ 1.14.0. */
  model?: string;
  fetch: typeof fetch;
  /** Ledger connection for ai_runs (ai/runs.ts). */
  db: Db;
  endpoint?: string;
  timeoutMs?: number;
  /** Retries on retryable failures only (timeout, network, 429, 5xx). */
  maxRetries?: number;
  /** Asset-key generator; defaults to crypto.randomUUID. */
  newAssetKey?: () => string;
}

export type JevErrorCode =
  | "config"
  | "invalid_request"
  | "auth"
  | "payment"
  | "rate_limited"
  | "bad_request"
  | "context_limit"
  | "server"
  | "timeout"
  | "network"
  | "malformed"
  | "version";

export class JevError extends Error {
  readonly code: JevErrorCode;
  readonly status: number | null;
  readonly retryable: boolean;
  constructor(code: JevErrorCode, message: string, status: number | null = null) {
    super(`jev ${code}: ${message}`);
    this.name = "JevError";
    this.code = code;
    this.status = status;
    this.retryable =
      code === "timeout" || code === "network" || code === "rate_limited" || code === "server";
  }
}

// ---------------------------------------------------------------------------
// Version pin
// ---------------------------------------------------------------------------

/** Parses `jev-X.Y.Z` (or `jev-X.Y`); null for anything else
 * (`jev-latest`, `jev-preview`, junk). */
export function parseJevVersion(model: string): [number, number, number] | null {
  const m = /^jev-(\d+)\.(\d+)(?:\.(\d+))?$/.exec(model.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
}

export function meetsJevPin(model: string): boolean {
  const v = parseJevVersion(model);
  if (v === null) return false;
  const [major, minor] = v;
  const [pinMajor, pinMinor] = JEV_MIN_VERSION;
  return major > pinMajor || (major === pinMajor && minor >= pinMinor);
}

// ---------------------------------------------------------------------------
// Request validation (pure; exported for tests and for WP-8D's harness)
// ---------------------------------------------------------------------------

/** Every string the model reads as question text. */
export function questionTexts(questions: Record<string, TypedQuestion>): string[] {
  const out: string[] = [];
  for (const [id, q] of Object.entries(questions)) {
    out.push(id, q.instructions);
    if (q.type === "choice") {
      for (const [key, desc] of Object.entries(q.criteria)) out.push(key, desc);
    } else if (q.criteria) {
      out.push(q.criteria.true, q.criteria.false);
    }
  }
  return out;
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + 1)) count++;
  return count;
}

/** Validates the question batch; throws JevError("invalid_request"). */
export function validateQuestions(questions: Record<string, TypedQuestion>): void {
  const ids = Object.keys(questions);
  if (ids.length === 0) throw new JevError("invalid_request", "no questions");
  for (const [id, q] of Object.entries(questions)) {
    if (!q.instructions || q.instructions.trim() === "") {
      throw new JevError("invalid_request", `question ${id} has no instructions`);
    }
    if (q.type === "choice") {
      const keys = Object.keys(q.criteria);
      if (keys.length < 2) {
        throw new JevError("invalid_request", `choice ${id} needs at least 2 options`);
      }
      for (const key of keys) {
        if (!/^[a-z0-9_]+$/.test(key)) {
          throw new JevError(
            "invalid_request",
            `choice ${id} option key "${key}" must match [a-z0-9_]+`,
          );
        }
      }
    }
  }
}

/**
 * The asset-naming rule (§7.3): the key is long and unique, is not a
 * substring of any question text, and appears in the serialised state
 * exactly once — as the value of the image field.
 */
export function assertAssetKeySafe(
  assetKey: string,
  questions: Record<string, TypedQuestion>,
  stateWithImage: Record<string, unknown>,
): void {
  if (assetKey.length < MIN_ASSET_KEY_LENGTH) {
    throw new JevError(
      "invalid_request",
      `asset key must be a long unique string (≥ ${MIN_ASSET_KEY_LENGTH} chars, a UUID)`,
    );
  }
  for (const text of questionTexts(questions)) {
    if (text.includes(assetKey)) {
      throw new JevError("invalid_request", "asset key appears inside question text");
    }
  }
  const occurrences = countOccurrences(JSON.stringify(stateWithImage), assetKey);
  if (occurrences !== 1) {
    throw new JevError(
      "invalid_request",
      `asset key must appear in the state exactly once (found ${occurrences})`,
    );
  }
}

export interface BuiltJevRequest {
  body: {
    model: string;
    state: Record<string, unknown>;
    questions: Record<string, TypedQuestion>;
    assets?: Record<string, { type: "image"; format: string; data_base64: string }>;
  };
  headers: Record<string, string>;
  assetKey: string | null;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Builds the exact HTTP body + headers (exported for tests/logging). */
export function buildJevRequest(
  request: AskRequest,
  model: string,
  apiKey: string,
  newAssetKey: () => string,
): BuiltJevRequest {
  validateQuestions(request.questions);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };
  let state: Record<string, unknown> = { ...request.state };
  let assets: BuiltJevRequest["body"]["assets"];
  let assetKey: string | null = null;
  if (request.image) {
    const { field, bytes, format } = request.image;
    if (field in request.state) {
      throw new JevError("invalid_request", `state already has a field named ${field}`);
    }
    assetKey = newAssetKey();
    state = { ...request.state, [field]: assetKey };
    assertAssetKeySafe(assetKey, request.questions, state);
    assets = { [assetKey]: { type: "image", format, data_base64: bytesToBase64(bytes) } };
    headers[JEV_IMAGE_HEADER] = "true";
  }
  const estimate =
    Math.ceil(JSON.stringify({ state, questions: request.questions }).length / 3) +
    (request.image ? JEV_IMAGE_TOKEN_ESTIMATE : 0);
  if (estimate > JEV_MAX_INPUT_TOKENS) {
    throw new JevError(
      "context_limit",
      `estimated ${estimate} input tokens exceeds ${JEV_MAX_INPUT_TOKENS}; cap the shortlist`,
    );
  }
  const body: BuiltJevRequest["body"] = { model, state, questions: request.questions };
  if (assets) body.assets = assets;
  return { body, headers, assetKey };
}

/** The request as logged in ai_runs.input: image bytes replaced by a
 * size note; the API key is never in the body. */
function loggableInput(built: BuiltJevRequest): Record<string, unknown> {
  const assets = built.body.assets
    ? Object.fromEntries(
        Object.entries(built.body.assets).map(([key, a]) => [
          key,
          { type: a.type, format: a.format, base64_chars: a.data_base64.length },
        ]),
      )
    : undefined;
  return {
    model: built.body.model,
    state: built.body.state,
    questions: built.body.questions,
    assets,
    image_header: JEV_IMAGE_HEADER in built.headers,
  };
}

// ---------------------------------------------------------------------------
// Response parsing
// ---------------------------------------------------------------------------

function mapStatus(status: number, detail: string): JevError {
  if (status === 401 || status === 403) return new JevError("auth", detail, status);
  if (status === 402) return new JevError("payment", detail, status);
  if (status === 429) return new JevError("rate_limited", detail, status);
  if (status === 413 || /context|too (many|long)|token limit/i.test(detail)) {
    return new JevError("context_limit", detail, status);
  }
  if (status >= 500) return new JevError("server", detail, status);
  return new JevError("bad_request", detail, status);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function finiteOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Reads a System One `answers` object against the questions asked (Jev
 * and Clef return the same one); throws JevError("malformed") on a
 * missing or invalid answer. Confidence is deliberately not carried over. */
export function readTypedAnswers(
  questions: Record<string, TypedQuestion>,
  answersRaw: unknown,
): Record<string, TypedAnswer> {
  if (!isRecord(answersRaw)) throw new JevError("malformed", "response has no answers object");
  const answers: Record<string, TypedAnswer> = {};
  for (const [id, q] of Object.entries(questions)) {
    const a = answersRaw[id];
    if (!isRecord(a)) throw new JevError("malformed", `no answer for question ${id}`);
    if (q.type === "choice") {
      const choice = a.choice;
      if (typeof choice !== "string" || !Object.hasOwn(q.criteria, choice)) {
        throw new JevError("malformed", `choice ${id} answered with an unknown option`);
      }
      let probabilities: Record<string, number> | null = null;
      if (isRecord(a.probabilities)) {
        probabilities = {};
        for (const key of Object.keys(q.criteria)) {
          const p = finiteOrNull(a.probabilities[key]);
          if (p === null || p < 0 || p > 1) {
            throw new JevError("malformed", `choice ${id} probability for ${key} is invalid`);
          }
          probabilities[key] = p;
        }
      }
      answers[id] = { type: "choice", choice, probabilities };
    } else {
      const noul = finiteOrNull(a.noul);
      if (noul === null || noul < 0 || noul > 1) {
        throw new JevError("malformed", `noul ${id} has no probability in [0, 1]`);
      }
      answers[id] = { type: "noul", noul };
    }
  }
  return answers;
}

/** Validates the response body: the version echo, then the answers. */
export function parseJevAnswers(
  questions: Record<string, TypedQuestion>,
  raw: unknown,
): { model: string; answers: Record<string, TypedAnswer>; inputTokens: number | null; outputTokens: number | null } {
  if (!isRecord(raw)) throw new JevError("malformed", "response is not an object");
  const model = typeof raw.model === "string" ? raw.model : "";
  if (!meetsJevPin(model)) {
    throw new JevError(
      "version",
      `response model echo "${model}" is not a Jev version ≥ ${JEV_MIN_VERSION.join(".")}`,
    );
  }
  const answers = readTypedAnswers(questions, raw.answers);
  const usage = isRecord(raw.usage) ? raw.usage : {};
  return {
    model,
    answers,
    inputTokens: finiteOrNull(usage.input_tokens),
    outputTokens: finiteOrNull(usage.output_tokens),
  };
}

// ---------------------------------------------------------------------------
// The client
// ---------------------------------------------------------------------------

export function createJevClient(config: JevClientConfig): TypedQuestionClient {
  const model = (config.model ?? JEV_DEFAULT_MODEL).trim();
  if (!config.apiKey || config.apiKey.trim() === "") {
    throw new JevError("config", "apiKey is required (TYPESAFE_API_KEY, owner-provisioned)");
  }
  if (parseJevVersion(model) === null || /^jev-\d+\.\d+$/.test(model)) {
    throw new JevError("config", `model "${model}" is not an exact pinned jev-X.Y.Z`);
  }
  if (!meetsJevPin(model)) {
    throw new JevError("config", `model "${model}" is below the Jev ≥ 1.14 pin`);
  }
  const endpoint = config.endpoint ?? JEV_ENDPOINT;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = Math.max(0, Math.trunc(config.maxRetries ?? DEFAULT_MAX_RETRIES));
  const newAssetKey = config.newAssetKey ?? (() => crypto.randomUUID());
  const doFetch = config.fetch;

  async function attempt(built: BuiltJevRequest): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await doFetch(endpoint, {
        method: "POST",
        headers: built.headers,
        body: JSON.stringify(built.body),
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted) {
        throw new JevError("timeout", `no response within ${timeoutMs} ms`);
      }
      throw new JevError("network", err instanceof Error ? err.message : String(err));
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text().catch(() => "");
    if (!response.ok) throw mapStatus(response.status, text.slice(0, 300));
    try {
      return JSON.parse(text);
    } catch {
      throw new JevError("malformed", "response body is not JSON", response.status);
    }
  }

  return {
    attemptsPerCall: 1 + maxRetries,
    async ask(request: AskRequest): Promise<AskResult> {
      const built = buildJevRequest(request, model, config.apiKey, newAssetKey);
      const runId = await startRun(config.db, {
        kind: request.kind,
        provider: "typesafe",
        model,
        listingId: request.listingId ?? null,
        parentRunId: request.parentRunId ?? null,
        input: request.record ? { model, ...request.record } : loggableInput(built),
      });
      let attempts = 0;
      let raw: unknown = undefined;
      try {
        for (;;) {
          attempts++;
          try {
            raw = await attempt(built);
            break;
          } catch (err) {
            if (err instanceof JevError && err.retryable && attempts <= maxRetries) continue;
            throw err;
          }
        }
        const parsed = parseJevAnswers(request.questions, raw);
        // Thresholds are chosen on one version, so another one's answer,
        // newer or older, is not the answer that was asked for.
        if (parsed.model !== model) {
          throw new JevError("version", `asked ${model}, answered by ${parsed.model}`);
        }
        await finishRun(config.db, runId, {
          output: { model_echo: parsed.model, answers: parsed.answers, attempts },
          inputTokens: parsed.inputTokens,
          outputTokens: parsed.outputTokens,
        });
        return {
          provider: "typesafe",
          model: parsed.model,
          calibrated: true,
          answers: parsed.answers,
          unanswered: [],
          usage: { inputTokens: parsed.inputTokens, outputTokens: parsed.outputTokens },
          runId,
          attempts,
        };
      } catch (err) {
        const error = err instanceof JevError ? err : new JevError("network", String(err));
        // A response that failed validation (version, malformed) was
        // still billed: record its token counts when it reported them.
        const usage = isRecord(raw) && isRecord(raw.usage) ? raw.usage : {};
        await finishRun(config.db, runId, {
          output: { attempts, code: error.code, status: error.status },
          inputTokens: finiteOrNull(usage.input_tokens),
          outputTokens: finiteOrNull(usage.output_tokens),
          error: request.record ? `jev ${error.code}` : error.message,
        });
        throw error;
      }
    },
  };
}
