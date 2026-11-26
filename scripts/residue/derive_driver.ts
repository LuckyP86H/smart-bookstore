// Offline driver for the WP-9A gate: runs the REAL
// worker/src/db/residue.ts deriveResidueGroups against a scratch
// Postgres, through the REAL db/client.ts createDb (postgres.js), and
// prints the summary as one JSON line. Bundled with the repo's own
// esbuild by run_gate.sh; never pointed at a live database (the gate
// refuses any DSN that is not 127.0.0.1 / localhost).
//
// Usage: node residue-driver.mjs "<postgres DSN>"

import type { Env } from "../../worker/src/env";
import { createDb } from "../../worker/src/db/client";
import { deriveResidueGroups } from "../../worker/src/db/residue";

async function main(): Promise<void> {
  const dsn = process.argv[2];
  if (!dsn || !/@(127\.0\.0\.1|localhost)[:/]/.test(dsn)) {
    throw new Error("derive_driver: refusing a non-local DSN");
  }
  const env = { HYPERDRIVE: { connectionString: dsn } } as unknown as Env;
  const db = createDb(env);
  try {
    const summary = await deriveResidueGroups({ run: db.run, begin: db.begin });
    process.stdout.write(
      JSON.stringify(summary, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) + "\n",
    );
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
