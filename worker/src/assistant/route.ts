// POST /api/ai/chat: the book assistant.
//
//   { message, context?: string[] }  →  { reply, books: [...], mode, judged_by }
//
// mode is "assistant" when the model answered, "search" when it could not and
// the books are plain word matches; the reply says which. judged_by is "jev"
// when Jev chose which books may be shown (judge.ts), else null. Anyone signed in
// may ask. index.ts rate-limits the path before any credential work.
//
//   405 not POST · 401 no/invalid credentials · 413 body over 16 KB
//   400 not JSON, or no message, or a message over 1,000 characters
//
// ai_runs records each question's outcome, cost and candidates, never what
// the shopper wrote.

import { embedTexts } from "../ai/embeddings";
import { finishRun, startRun, type FinishRunOutcome } from "../ai/runs";
import { parseBasicAuth, type CredentialChecker } from "../auth/basic";
import { createStoreCredentialChecker, passwordPolicyFromEnv } from "../auth/store-checker";
import { createDb, type Db } from "../db/client";
import type { Env } from "../env";
import { askModel, PROMPT_VERSION, type Choice } from "./answer";
import { fittingBooks } from "./judge";
import { byWords, candidates, type Candidate } from "./search";

export const ASSISTANT_PATH = "/api/ai/chat";
const MAX_BODY_CHARS = 16_384;
/** Also the message box's maxLength in frontend/src/components/Chat.tsx. */
const MAX_MESSAGE = 1_000;
const MAX_EARLIER = 3;
const MAX_MATCHES = 3;

export interface AssistantReply {
  reply: string;
  mode: "assistant" | "search";
  judged_by: "jev" | null;
  books: {
    book_id: number;
    title: string;
    author: string;
    price: number;
    is_synthetic: boolean;
    reason: string;
  }[];
}

interface Question {
  message: string;
  earlier: string[];
}

const fail = (status: number, error: string, headers?: HeadersInit) =>
  Response.json({ error }, { status, headers });

function readQuestion(body: string): Question | string {
  let parsed: { message?: unknown; context?: unknown } | null;
  try {
    parsed = JSON.parse(body);
  } catch {
    return "The request is not JSON.";
  }
  const message = typeof parsed?.message === "string" ? parsed.message.trim() : "";
  if (message === "") return "Write a message first.";
  if (message.length > MAX_MESSAGE) return `Keep the message under ${MAX_MESSAGE} characters.`;
  const earlier = (Array.isArray(parsed?.context) ? parsed.context : [])
    .filter((m): m is string => typeof m === "string" && m.trim() !== "")
    .slice(-MAX_EARLIER)
    .map((m) => m.trim().slice(0, MAX_MESSAGE));
  return { message, earlier };
}

/** 0 means no limit. A blank or mistyped setting must not mean that too. */
function dailyLimit(env: Env): number {
  const limit = Number(env.ASSISTANT_DAILY_LIMIT?.trim() || NaN);
  return Number.isFinite(limit) && limit >= 0 ? limit : 800;
}

const toReply = (
  mode: AssistantReply["mode"],
  reply: string,
  picks: Choice[],
  judged: boolean,
): AssistantReply => ({
  reply,
  mode,
  judged_by: judged ? "jev" : null,
  books: picks.map(({ book, reason }) => ({
    book_id: book.bookId,
    title: book.title,
    author: book.author,
    price: book.price,
    is_synthetic: book.isSynthetic,
    reason,
  })),
});

async function answer(
  db: Db,
  env: Env,
  question: Question,
  runId: number | null,
  log: (event: Record<string, unknown>) => void,
): Promise<{ reply: AssistantReply; run: FinishRunOutcome }> {
  // A follow-up ("a cheaper one") only makes sense with what came before, so
  // both readings are searched.
  const whole = [...question.earlier, question.message].join("\n");
  let offered: Candidate[] = [];
  let fits: Candidate[] | null = null;
  const bookIds = (books: Candidate[]) => books.map((b) => b.bookId);
  try {
    const model = env.ASSISTANT_MODEL?.trim();
    if (!model) throw new Error("ASSISTANT_MODEL is not configured");
    // Daily cost cap (proposal step 1), shared by all shoppers: keeps the
    // assistant inside the day's free Workers AI allowance and bounds what
    // Jev can cost. Counted from the ledger, so it holds across isolates;
    // past the cap the honest word-match fallback answers instead.
    const cap = dailyLimit(env);
    if (cap > 0) {
      const rows = await db.run(
        `SELECT count(*) AS n FROM public.ai_runs
          WHERE kind = 'assistant_chat' AND created_at >= date_trunc('day', now())`,
        [],
      );
      if (Number(rows[0]?.n ?? 0) >= cap) throw new Error("assistant daily limit reached");
    }
    const embedding = await embedTexts(env, [...new Set([question.message, whole])]);
    offered = await candidates(db.run, whole, embedding);
    if (offered.length === 0) {
      // Nothing in stock, or only listings too new to have a vector.
      return {
        reply: toReply("assistant", "I couldn’t find a book like that in the catalogue right now.", [], false),
        run: { output: { mode: "assistant", candidates: [], picks: [] } },
      };
    }
    fits = await fittingBooks(env, question, offered, { db, parentRunId: runId, log });
    const out = await askModel(env, model, question, fits ?? offered);
    return {
      reply: toReply("assistant", out.reply, out.picks, fits !== null),
      run: {
        inputTokens: out.inputTokens,
        outputTokens: out.outputTokens,
        neurons: out.neurons,
        output: {
          mode: "assistant",
          candidates: bookIds(offered),
          fits: fits && bookIds(fits),
          picks: out.picks.map((p) => p.book.bookId),
        },
      },
    };
  } catch (err) {
    // No model, no allowance left, or no usable answer. Word matches are
    // still honest; vector neighbours are not (see search.ts).
    const message = err instanceof Error ? err.message : String(err);
    log({ event: "assistant_model_failed", message });
    const judged = fits !== null;
    // An empty fits list is Jev's veto: degraded mode must not override
    // it with word matches Jev already said do not fit.
    let matches: Candidate[] = [];
    try {
      matches = (judged ? fits! : await byWords(db.run, question.message)).slice(0, MAX_MATCHES);
    } catch (searchErr) {
      // DB down too: still answer honestly, finish the run row.
      log({ event: "assistant_word_search_failed", message: String(searchErr) });
    }
    return {
      reply: toReply(
        "search",
        judged && matches.length > 0
          ? "The assistant can’t write an answer right now, but these books fit what you asked for."
          : judged
            ? "The assistant can’t write an answer right now, and nothing in the catalogue fits that request."
          : matches.length > 0
            ? "The assistant can’t answer right now. These books match words in your message."
            : "The assistant can’t answer right now, and no book matches the words in your message. Try again in a little while, or browse the catalogue.",
        matches.map((book) => ({ book, reason: "" })),
        judged,
      ),
      run: {
        status: "error",
        error: message.slice(0, 500),
        output: {
          mode: "search",
          candidates: bookIds(offered),
          fits: fits && bookIds(fits),
          picks: bookIds(matches),
        },
      },
    };
  }
}

export interface AssistantDeps {
  db: Db;
  checker: CredentialChecker;
  log?: (event: Record<string, unknown>) => void;
}

/** The seam the tests use; handleAssistantRequest supplies production deps. */
export async function serveAssistant(
  request: Request,
  env: Env,
  deps: AssistantDeps,
): Promise<Response> {
  const log = deps.log ?? ((event) => console.warn(JSON.stringify(event)));
  if (request.method !== "POST") return fail(405, "Use POST to ask the assistant.", { Allow: "POST" });

  const credentials = parseBasicAuth(request.headers.get("authorization"));
  const identity =
    credentials && (await deps.checker.authenticate(credentials.username, credentials.password));
  if (!identity) return fail(401, "Sign in to use the book assistant.");

  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_CHARS) {
    return fail(413, "The message is too long.");
  }
  const body = await request.text();
  if (body.length > MAX_BODY_CHARS) return fail(413, "The message is too long.");
  const question = readQuestion(body);
  if (typeof question === "string") return fail(400, question);

  // The ledger is for us; a shopper's answer does not depend on it.
  const ledger = async <T>(write: () => Promise<T>): Promise<T | null> => {
    try {
      return await write();
    } catch (err) {
      log({ event: "assistant_ledger_failed", message: String(err) });
      return null;
    }
  };
  const runId = await ledger(() =>
    startRun(deps.db, {
      kind: "assistant_chat",
      provider: "workers-ai",
      model: env.ASSISTANT_MODEL ?? null,
      input: {
        prompt: PROMPT_VERSION,
        message_chars: question.message.length,
        earlier: question.earlier.length,
      },
    }),
  );
  const { reply, run } = await answer(deps.db, env, question, runId, log);
  if (runId !== null) await ledger(() => finishRun(deps.db, runId, run));
  return Response.json(reply, { headers: { "Cache-Control": "no-store" } });
}

/** Worker entry point (index.ts). */
export async function handleAssistantRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const db = createDb(env);
  try {
    return await serveAssistant(request, env, {
      db,
      checker: createStoreCredentialChecker({
        run: db.run,
        policy: passwordPolicyFromEnv(env),
        waitUntil: (promise) => ctx.waitUntil(promise),
      }),
    });
  } catch (err) {
    console.error(
      JSON.stringify({
        event: "assistant_failed",
        message: err instanceof Error ? err.message : String(err),
      }),
    );
    return fail(500, "The assistant could not answer.");
  } finally {
    await db.close().catch(() => undefined);
  }
}
