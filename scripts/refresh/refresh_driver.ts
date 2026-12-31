// Re-derives every listing's identity after a reference refresh (WP-9B),
// through the REAL worker code and db/client.ts. Bundled by drill.py;
// refuses any database that is not 127.0.0.1 / localhost.
//
// Usage: node refresh-driver.mjs "<postgres DSN>"   (prints one JSON line)
//
// Order matters:
//   1. Path A over every listing with an ISBN, and over any automatic
//      edition link left on a listing whose ISBN was cleared (before
//      Path A removed those itself). It respects assertions.
//   2. Assertions: rederiveListing for every listing a person decided, so
//      a confirmed edition that moved to another work moves its link too.
//   3. Path B over ISBN-less listings with no reference link: the residue
//      is re-tested at every refresh (plan §3.1 Path C). Proposals only.
//   4. Listing pairs re-scored (alias data may have changed), then the
//      residue groups derived from the new rows.
//
// No network. On an index miss Path A would ask Open Library which
// edition an ISBN names; here the answer is the edition the listing is
// already linked to, so a link first found that way is re-checked against
// the refreshed row instead of being skipped.
//
// Listings on a `demo_split` local work are left alone (db/demo.ts owns
// them) and counted.

import { createDb } from "../../worker/src/db/client";
import { linkListingPathA } from "../../worker/src/db/identity";
import {
  loadListingForPathB,
  rederiveListing,
  rescoreResiduePairs,
  resolveListingPathB,
} from "../../worker/src/db/pathb";
import { deriveResidueGroups } from "../../worker/src/db/residue";
import type { Env } from "../../worker/src/env";

const ACTOR = "snapshot-refresh";

async function main(): Promise<void> {
  const dsn = process.argv[2];
  // Parse, do not pattern-match: a local-looking string in the path or
  // password must not pass, and libpq query parameters (host, hostaddr,
  // service) can redirect the connection away from the URL's host.
  let local = false;
  try {
    const url = new URL(dsn ?? "");
    const hosts = [url.hostname, url.searchParams.get("host"), url.searchParams.get("hostaddr")]
      .flatMap((h) => (h ?? "").split(","))
      .filter((h) => h !== "");
    local =
      !url.searchParams.has("service") &&
      hosts.length > 0 &&
      hosts.every((h) => h === "127.0.0.1" || h === "localhost");
  } catch {
    local = false;
  }
  if (!dsn || !local) {
    throw new Error("refresh_driver: refusing a non-local DSN");
  }
  const db = createDb({ HYPERDRIVE: { connectionString: dsn } } as unknown as Env);
  const pathb = { run: db.run, begin: db.begin, enabled: true };
  const visited = new Set<string>();
  const errors: { step: string; listingId: string; error: string }[] = [];
  const tally = (into: Record<string, number>, key: string) => {
    into[key] = (into[key] ?? 0) + 1;
  };
  // One listing's failure is reported, not hidden, and does not stop the rest.
  const each = async (
    step: string,
    sql: string,
    fn: (id: bigint, row: Record<string, unknown>) => Promise<string>,
  ): Promise<Record<string, number>> => {
    const counts: Record<string, number> = {};
    for (const row of await db.run(sql, [])) {
      const id = BigInt(String(row["id"]));
      visited.add(String(id));
      try {
        tally(counts, await fn(id, row));
      } catch (err) {
        tally(counts, "error");
        errors.push({ step, listingId: String(id), error: String(err) });
      }
    }
    return counts;
  };
  const onDemoSplit = `EXISTS (
    SELECT 1 FROM public.listing_links d JOIN public.local_works lw ON lw.id = d.local_work_id
    WHERE d.listing_id = b.id AND lw.created_from = 'demo_split')`;

  try {
    const pathA = await each(
      "path_a",
      `SELECT b.id, b.isbn, b.title, b.author, e.source_key AS linked_key
       FROM public.books b
       LEFT JOIN public.listing_links ll ON ll.listing_id = b.id
       LEFT JOIN public.ref_editions e ON e.id = ll.edition_ref_id
       WHERE (coalesce(btrim(b.isbn), '') <> ''
              OR (ll.status = 'automatic' AND ll.edition_ref_id IS NOT NULL)) AND NOT ${onDemoSplit}
       ORDER BY b.id`,
      async (id, row) => {
        const linkedKey = row["linked_key"];
        const outcome = await linkListingPathA(
          {
            run: db.run,
            begin: db.begin,
            lookupEdition: async () =>
              typeof linkedKey === "string"
                ? {
                    editionKey: linkedKey,
                    workKey: "",
                    title: "",
                    publisher: "",
                    publicationYear: 0,
                    pageCount: 0,
                    language: "",
                  }
                : null,
          },
          {
            id,
            isbn: String(row["isbn"] ?? ""),
            title: String(row["title"] ?? ""),
            author: String(row["author"] ?? ""),
          },
        );
        return outcome.status;
      },
    );
    const asserted = await each(
      "assertions",
      `SELECT DISTINCT b.id FROM public.books b
       JOIN public.assertions a ON a.left_kind = 'listing' AND a.left_id = b.id
         AND a.right_kind <> 'listing'
       WHERE NOT ${onDemoSplit} ORDER BY b.id`,
      async (id) => (await rederiveListing(pathb, id, ACTOR)).linkStatus,
    );
    const pathB = await each(
      "path_b",
      `SELECT b.id FROM public.books b
       LEFT JOIN public.listing_links ll ON ll.listing_id = b.id
       WHERE coalesce(btrim(b.isbn), '') = '' AND ll.work_ref_id IS NULL AND NOT ${onDemoSplit}
       ORDER BY b.id`,
      async (id) => {
        const listing = await loadListingForPathB(db.run, id);
        if (listing === null) return "gone";
        const { ranked } = await resolveListingPathB(pathb, listing);
        return ranked.some((c) => c.outcome === "proposed") ? "has_proposals" : "no_proposals";
      },
    );
    const rescored = await rescoreResiduePairs(pathb, { all: true });
    const residue = await deriveResidueGroups({ run: db.run, begin: db.begin });
    const demo = await db.run(`SELECT b.id FROM public.books b WHERE ${onDemoSplit}`, []);
    const missed = await db.run(
      `SELECT b.id FROM public.books b
       WHERE NOT ${onDemoSplit} AND NOT (b.id::text = ANY($1::text[])) ORDER BY b.id`,
      [[...visited]],
    );
    const out = {
      pathA,
      asserted,
      pathB,
      rescored,
      residue,
      visited: visited.size,
      demoSkipped: demo.length,
      missed: missed.map((r) => String(r["id"])),
      errors,
    };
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
