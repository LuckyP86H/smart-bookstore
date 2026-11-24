// Cron sweep reconciler (plan §5, PR 5 Step 6).
//
// The sweep is the ONLY driver of Path B background work in Act 1 —
// there is no Cloudflare Queue (decision D2 revised: the task table
// and this sweep carry every job; the Queue stays a documented
// wake-up-transport add-on if measured delay ever justifies it).
//
// Each tick:
//   1. RECONCILE — re-derive any job whose state says the work is
//      undone: listings with a 'same'/'not_same' assertion but no
//      matching task get a 'rederive' task; ISBN-less listings with
//      no link, no evidence yet and no open task get a
//      'pathb_resolve' task (priority = total_sold, the sales-
//      velocity proxy §5 names, so fast sellers resolve first).
//      Settled work is recognised by COMPLETION, not only by
//      receipts: a derivation that changes nothing writes no
//      identity_events receipt (deriveListingInTx), so 1a also
//      treats a 'done' rederive task finished at/after the newest
//      assertion as settled, and 1b treats ANY evidence row (a
//      resolve writes proposed + rejected alike) — or a 'done'
//      pathb_resolve task, for the zero-candidate case that writes
//      no evidence — as settled. Without those markers a rejected
//      never-linked listing (1a) and every all-rejected ISBN-less
//      listing (1b) re-enqueued on every tick forever (Lily round 1).
//   2. CLAIM + RUN — claim tasks through db/tasks.ts (SKIP LOCKED,
//      priority order, F5-guarded finish/fail) and execute them:
//      'pathb_resolve' scores the listing (evidence only, propose-
//      only), 'rederive' re-derives its link from assertions.
// A deliberately orphaned task (claimed, lock expired, never
// finished) is reclaimed by the claim loop's locked_until check and
// re-derived here — that is the exit-gate behaviour, not an accident.

import type { QueryRunner, TransactionRunner } from "./client";
import {
  rederiveListing,
  resolveListingPathB,
  type ListingForPathB,
} from "./pathb";
import { claimTasks, enqueueTask, failTask, finishTask } from "./tasks";

export interface SweepDeps {
  run: QueryRunner;
  begin: TransactionRunner;
  workerId: string;
  pathbEnabled: boolean;
  batchSize?: number;
}

export interface SweepResult {
  enqueuedResolve: number;
  enqueuedRederive: number;
  claimed: number;
  done: number;
  retried: number;
  failed: number;
}

function toBigIntOrNull(value: unknown): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(Math.trunc(value));
  return BigInt(String(value));
}

async function loadListing(
  run: QueryRunner,
  listingId: bigint,
): Promise<ListingForPathB | null> {
  const rows = await run(
    `SELECT b.id AS id, b.title AS title, b.author AS author,
            b.publisher AS publisher, b.publication_year AS publication_year,
            b.page_count AS page_count, b.language AS language,
            f.isbn13 AS isbn13, f.unified_book_number AS unified_book_number
     FROM public.books b
     LEFT JOIN public.listing_facets f ON f.listing_id = b.id
     WHERE b.id = $1`,
    [listingId],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  const num = (v: unknown): number | null => {
    if (v === null || v === undefined) return null;
    const n = typeof v === "number" ? v : Number(String(v));
    return Number.isFinite(n) ? Math.trunc(n) : null;
  };
  return {
    id: listingId,
    title: String(row["title"] ?? ""),
    author: String(row["author"] ?? ""),
    publisher:
      row["publisher"] === null || row["publisher"] === undefined
        ? null
        : String(row["publisher"]),
    publicationYear: num(row["publication_year"]),
    pageCount: num(row["page_count"]),
    language:
      row["language"] === null || row["language"] === undefined
        ? null
        : String(row["language"]),
    isbn13:
      row["isbn13"] === null || row["isbn13"] === undefined
        ? null
        : String(row["isbn13"]),
    unifiedBookNumber:
      row["unified_book_number"] === null ||
      row["unified_book_number"] === undefined
        ? null
        : String(row["unified_book_number"]),
  };
}

export async function runSweep(deps: SweepDeps): Promise<SweepResult> {
  const result: SweepResult = {
    enqueuedResolve: 0,
    enqueuedRederive: 0,
    claimed: 0,
    done: 0,
    retried: 0,
    failed: 0,
  };
  const pathb = { run: deps.run, begin: deps.begin, enabled: deps.pathbEnabled };

  // 1a. Reconcile: asserted listings with no open rederive task.
  const asserted = await deps.run(
    `SELECT DISTINCT a.left_id AS listing_id
     FROM public.assertions a
     WHERE a.left_kind = 'listing'
       AND NOT EXISTS (
         SELECT 1 FROM public.tasks t
         WHERE t.kind = 'rederive' AND t.listing_id = a.left_id
           AND t.status IN ('pending', 'claimed')
       )
       AND (
         NOT EXISTS (
           SELECT 1 FROM public.identity_events ev
           WHERE ev.listing_id = a.left_id
         )
         OR (SELECT max(a2.created_at) FROM public.assertions a2
             WHERE a2.left_kind = 'listing' AND a2.left_id = a.left_id)
            > (SELECT max(ev2.created_at) FROM public.identity_events ev2
               WHERE ev2.listing_id = a.left_id)
       )
       AND NOT EXISTS (
         SELECT 1 FROM public.tasks td
         WHERE td.kind = 'rederive' AND td.listing_id = a.left_id
           AND td.status = 'done'
           AND td.updated_at >= (
             SELECT max(a3.created_at) FROM public.assertions a3
             WHERE a3.left_kind = 'listing' AND a3.left_id = a.left_id
           )
       )
     LIMIT 50`,
    [],
  );
  // Dedupe: an asserted listing gets a fresh rederive task only when
  // its newest assertion is newer than its newest derivation receipt
  // (or it has no receipt yet), no rederive task is already open, and
  // no rederive task has completed at/after that assertion (a
  // derivation that changed nothing writes no receipt, but its task
  // completion is still proof the assertion was derived).
  for (const row of asserted) {
    const listingId = toBigIntOrNull(row["listing_id"]);
    if (listingId === null) continue;
    await enqueueTask(deps.run, { kind: "rederive", listingId, priority: 5 });
    result.enqueuedRederive += 1;
  }

  // 1b. Reconcile: unresolved ISBN-less listings (sales-velocity order).
  if (deps.pathbEnabled) {
    const orphans = await deps.run(
      `SELECT b.id AS listing_id, b.total_sold AS total_sold
       FROM public.books b
       WHERE (b.isbn IS NULL OR b.isbn = '')
         AND NOT EXISTS (SELECT 1 FROM public.listing_links ll WHERE ll.listing_id = b.id)
         AND NOT EXISTS (SELECT 1 FROM public.evidence ev WHERE ev.listing_id = b.id)
         AND NOT EXISTS (SELECT 1 FROM public.tasks t WHERE t.listing_id = b.id AND t.status IN ('pending', 'claimed'))
         AND NOT EXISTS (SELECT 1 FROM public.tasks t WHERE t.listing_id = b.id AND t.kind = 'pathb_resolve' AND t.status = 'done')
       ORDER BY b.total_sold DESC, b.id ASC
       LIMIT 50`,
      [],
    );
    for (const row of orphans) {
      const listingId = toBigIntOrNull(row["listing_id"]);
      if (listingId === null) continue;
      const sold = toBigIntOrNull(row["total_sold"]);
      await enqueueTask(deps.run, {
        kind: "pathb_resolve",
        listingId,
        priority: sold === null ? 0 : Number(sold),
      });
      result.enqueuedResolve += 1;
    }
  }

  // 2. Claim + run.
  const tasks = await claimTasks(deps.run, {
    workerId: deps.workerId,
    kinds: ["pathb_resolve", "rederive"],
    limit: deps.batchSize ?? 10,
  });
  result.claimed = tasks.length;
  for (const task of tasks) {
    try {
      if (task.listingId === null) {
        throw new Error(`task ${task.id} has no listing_id`);
      }
      if (task.kind === "pathb_resolve") {
        const listing = await loadListing(deps.run, task.listingId);
        if (listing === null) throw new Error(`listing ${task.listingId} gone`);
        await resolveListingPathB(pathb, listing);
      } else {
        await rederiveListing(pathb, task.listingId, deps.workerId);
      }
      await finishTask(deps.run, deps.workerId, task.id);
      result.done += 1;
    } catch (err) {
      const outcome = await failTask(
        deps.run,
        deps.workerId,
        task.id,
        err instanceof Error ? err.message : String(err),
      ).catch(() => "failed" as const);
      if (outcome === "failed") result.failed += 1;
      else result.retried += 1;
    }
  }
  return result;
}
