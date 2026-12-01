// Pitfall check (plan §16.5 "Pitfalls become checks"): a read-only session
// set through a Postgres startup option (`-c default_transaction_read_only`,
// via psycopg `options=` or PGOPTIONS) is silently dropped by the Supabase
// pooler, so the "read-only" session stays writable (found 2026-12-01).
// Use psycopg `conn.read_only = True` (band-trial `trial.connect_read_only`)
// or psql `-1 -c 'SET TRANSACTION READ ONLY'` instead. Dated build logs
// under docs/ may still quote the old form as history.

import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "..");
const NEEDLE = "default_transaction_read_" + "only";

describe("read-only sessions", () => {
  it("never rely on a startup option the pooler drops", () => {
    let hits = "";
    try {
      hits = execFileSync(
        "git",
        ["grep", "-n", "-F", NEEDLE, "--", ".", ":!docs", ":!temp",
         ":!scripts/readonly-guard.test.ts"],
        { cwd: root, encoding: "utf8" },
      );
    } catch (e) {
      // git grep exits 1 when nothing matches.
      if ((e as { status?: number }).status !== 1) throw e;
    }
    expect(hits.trim().split("\n").filter(Boolean)).toEqual([]);
  });
});
