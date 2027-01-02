// Offline driver for the WP-9A gate: runs the REAL worker code against
// a scratch Postgres, through the REAL db/client.ts createDb
// (postgres.js), and prints the result as one JSON line. Bundled with
// the repo's own esbuild by run_gate.sh; never pointed at a live
// database (the gate refuses any DSN that is not 127.0.0.1 / localhost).
//
// Usage: node residue-driver.mjs "<postgres DSN>" ['<json op>']
//
//   no op                 residue.ts deriveResidueGroups (WP-9A)
//   {"op":"assert",...}   pathb.ts assertIdentity, the RPC write path that
//                         routes a residue listing's local_work `same`
//                         through the group check (WP-H3 item 7b)
//   {"op":"sweep"}        sweep.ts runSweep, whose step 1c enqueues and
//                         runs residue_regroup (WP-H3 item 7c)
//   {"op":"sweep","pathb":true}  the same with Path B on, so step 1b
//                         enqueues and runs pathb_resolve, which writes
//                         the residue blocking's listing↔listing
//                         evidence (§16.6 item 11)
//   {"op":"rescore","all":true}  pathb.ts rescoreResiduePairs: stale-recipe
//                         pairs, or every pair with "all" (§16.6 item 42)
//   {"op":"band"}         pathb.ts listReviewBand(100): the review band
//   {"op":"words","text":"…"}  assistant/search.ts byWords: the book
//                         assistant's word search, whose patterns only a
//                         real Postgres can refuse

import type { Env } from "../../worker/src/env";
import { byWords } from "../../worker/src/assistant/search";
import { createDb } from "../../worker/src/db/client";
import {
  assertIdentity,
  listReviewBand,
  rescoreResiduePairs,
  type AssertionInput,
} from "../../worker/src/db/pathb";
import { deriveResidueGroups } from "../../worker/src/db/residue";
import { runSweep } from "../../worker/src/db/sweep";

async function main(): Promise<void> {
  const dsn = process.argv[2];
  if (!dsn || !/@(127\.0\.0\.1|localhost)[:/]/.test(dsn)) {
    throw new Error("derive_driver: refusing a non-local DSN");
  }
  const op = process.argv[3] ? (JSON.parse(process.argv[3]) as Record<string, unknown>) : null;
  const env = { HYPERDRIVE: { connectionString: dsn } } as unknown as Env;
  const db = createDb(env);
  try {
    let out: unknown;
    if (op === null) {
      out = await deriveResidueGroups({ run: db.run, begin: db.begin });
    } else if (op["op"] === "assert") {
      out = await assertIdentity(
        { run: db.run, begin: db.begin, enabled: true },
        {
          listingId: BigInt(op["listingId"] as number),
          candidateKind: op["kind"] as AssertionInput["candidateKind"],
          candidateId: BigInt(op["candidateId"] as number),
          relation: op["relation"] as AssertionInput["relation"],
          level: (op["level"] as AssertionInput["level"] | undefined) ?? "work",
          assertedBy: "wp9a-gate",
          reason: (op["reason"] as string | undefined) ?? null,
        },
      );
    } else if (op["op"] === "sweep") {
      out = await runSweep({
        run: db.run,
        begin: db.begin,
        workerId: "wp9a-gate-sweep",
        pathbEnabled: op["pathb"] === true,
      });
    } else if (op["op"] === "rescore") {
      out = await rescoreResiduePairs(
        { run: db.run, begin: db.begin, enabled: true },
        { all: op["all"] === true },
      );
    } else if (op["op"] === "band") {
      out = await listReviewBand(db.run, 100);
    } else if (op["op"] === "words") {
      out = await byWords(db.run, String(op["text"]));
    } else {
      throw new Error(`derive_driver: unknown op ${JSON.stringify(op["op"])}`);
    }
    process.stdout.write(
      JSON.stringify(out, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) + "\n",
    );
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
