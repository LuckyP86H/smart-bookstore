// Runs the Worker's own photo flows for scripts/photo/run_benchmark.py.
// Bundled with the repo's esbuild; one JSON object per line on stdin and
// stdout. It opens no network connection except, for "shortlist", the
// database: every model call is handed to Python, which holds the keys,
// the spending limits and the record of what was sent and answered.
//
//   {"op":"shortlist","cases":[{case_id,title,author}]}  (DSN in $DATABASE_URL)
//   {"op":"flow","system","model","flow","page":{title,author,image,candidates},"isbns"}
//   {"op":"first_question","candidates"}
//
// While a flow runs it prints {"call":{"api","model","body"}} and reads one
// line back, {"body"} or {"error","status"}; then it prints {"result"} or
// {"failed"}.

import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";

import { createClairicReader } from "../../worker/src/ai/clairic";
import { createClefClient } from "../../worker/src/ai/clef";
import { createJevClient, type TypedQuestionClient } from "../../worker/src/ai/jev";
import { createVisionClient, type VisionAiBinding } from "../../worker/src/ai/vision";
import { createDb, type Db, type QueryRunner } from "../../worker/src/db/client";
import { countBlockedEditions, rankCandidates } from "../../worker/src/db/pathb";
import type { Env } from "../../worker/src/env";
import {
  firstQuestion,
  identifyEdition,
  identifyWork,
  questionShortlist,
  readEdition,
  type PhotoCandidate,
  type PhotoPage,
} from "../../worker/src/identity/photo-flow";

type Json = Record<string, unknown>;

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const print = (value: unknown) =>
  process.stdout.write(
    JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) + "\n",
  );
async function readLine(): Promise<Json | null> {
  const next = await lines.next();
  return next.done ? null : (JSON.parse(next.value) as Json);
}

let calls = 0;
async function call(api: string, model: string, body: unknown): Promise<Json> {
  calls++;
  print({ call: { api, model, body } });
  const reply = await readLine();
  if (reply === null) throw new Error("runner closed the pipe");
  return reply;
}

/** ai_runs stand-in: the clients open and close a row per call, and the
 * benchmark's own record is calls.jsonl, written by Python. */
const ledger: QueryRunner = async () => [{ id: 1 }];
const db: Db = { run: ledger, begin: async (fn) => fn(ledger), close: async () => undefined };

const ai: VisionAiBinding = {
  async run(model, inputs) {
    const reply = await call("workers_ai", model, inputs);
    if (reply["error"] !== undefined) throw new Error(String(reply["error"]));
    return reply["body"];
  },
};

/** The image's own hash as the asset key: unique to the image, and the same
 * request is byte-identical when a recorded run is replayed. */
function assetKey(image: Uint8Array): string {
  const h = createHash("sha256").update(image).digest("hex");
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20, 32)].join("-");
}

function client(system: string, model: string, image: Uint8Array): TypedQuestionClient {
  if (system === "jev") {
    return createJevClient({
      apiKey: "held-by-the-runner",
      model,
      db,
      // PR-4: a retry is attempt 2, so the client must never hide one.
      maxRetries: 0,
      // The runner has its own, longer limit.
      timeoutMs: 180_000,
      newAssetKey: () => assetKey(image),
      fetch: (async (_url: string, init: { body: string }) => {
        const reply = await call("jev", model, JSON.parse(init.body));
        if (reply["error"] !== undefined && typeof reply["status"] !== "number") throw new Error(String(reply["error"]));
        return new Response(
          reply["error"] !== undefined ? String(reply["error"]) : JSON.stringify(reply["body"]),
          { status: (reply["status"] as number | undefined) ?? 200 },
        );
      }) as unknown as typeof fetch,
    });
  }
  if (system === "clef" || system === "clef_flash") return createClefClient({ ai, db, model });
  if (system === "workers_ai_vision") return createVisionClient({ ai, db, model });
  throw new Error(`unknown system ${system}`);
}

function revive(rows: Json[]): PhotoCandidate[] {
  return rows.map((r) => ({
    ...(r as unknown as PhotoCandidate),
    editionId: BigInt(r["editionId"] as string),
    workId: BigInt(r["workId"] as string),
  }));
}

async function runFlow(op: Json): Promise<unknown> {
  const p = op["page"] as Json;
  const bytes = new Uint8Array(readFileSync(p["image"] as string));
  const page: PhotoPage = {
    title: p["title"] as string,
    author: p["author"] as string,
    image: { bytes, format: "jpg" },
    candidates: revive(p["candidates"] as Json[]),
  };
  const [system, model, flow] = [op["system"] as string, op["model"] as string, op["flow"] as string];
  if (!["a", "b", "c"].includes(flow)) throw new Error(`unknown flow ${flow}`);
  if (system === "clairic") {
    if (flow !== "a") throw new Error("clairic only runs flow a");
    const isbns = op["isbns"] as Record<string, string>;
    const byIsbn = (isbn: string) => (isbns[isbn] === undefined ? undefined : BigInt(isbns[isbn]));
    return readEdition(createClairicReader({ ai, db, model }), page, byIsbn);
  }
  const c = client(system, model, bytes);
  return flow === "a" ? identifyEdition(c, page) : flow === "b" ? questionShortlist(c, page) : identifyWork(c, page);
}

/** Path B's own ranking for each typed title and author, in one
 * transaction the database itself holds to read-only. */
async function shortlist(cases: Json[]): Promise<void> {
  const database = createDb({ HYPERDRIVE: { connectionString: process.env["DATABASE_URL"] } } as unknown as Env);
  try {
    await database.begin(async (run) => {
      // Sent as a statement: the Supabase pooler drops startup options.
      await run("SET TRANSACTION READ ONLY", []);
      let queries = 0;
      const counted: QueryRunner = (text, values) => (queries++, run(text, values));
      for (const c of cases) {
        queries = 0;
        const ranked = await rankCandidates(
          { run: counted, begin: database.begin, enabled: true },
          { id: 0n, title: c["title"] as string, author: c["author"] as string },
        );
        const queriesForRanking = queries;
        const proposed = ranked.filter((r) => r.outcome === "proposed");
        print({
          shortlist: {
            case_id: c["case_id"],
            db_queries: queriesForRanking,
            raw: await countBlockedEditions(run, { title: c["title"] as string }),
            ranked: ranked.length,
            candidates: proposed.map(({ bands: _b, suppressedByAssertion: _s, rejectReason: _r, outcome: _o, ...keep }) => keep),
          },
        });
      }
      const keys = await run(
        `SELECT e.id AS edition_id, e.source_key AS edition_key, w.source_key AS work_key, e.isbn13
         FROM public.ref_editions e JOIN public.ref_works w ON w.id = e.work_ref_id`,
        [],
      );
      print({
        catalogue: keys.map((k) => [String(k["edition_id"]), k["edition_key"], k["work_key"], k["isbn13"] ?? null]),
      });
    });
  } finally {
    await database.close();
  }
}

for (;;) {
  const op = await readLine();
  if (op === null) break;
  calls = 0;
  try {
    if (op["op"] === "shortlist") {
      await shortlist(op["cases"] as Json[]);
      print({ result: null });
    } else if (op["op"] === "first_question") {
      print({ result: firstQuestion(revive(op["candidates"] as Json[]))?.field ?? null });
    } else {
      const result = await runFlow(op);
      print({ result, calls });
    }
  } catch (err) {
    print({ failed: err instanceof Error ? err.message : String(err), calls });
  }
}
process.exit(0);
