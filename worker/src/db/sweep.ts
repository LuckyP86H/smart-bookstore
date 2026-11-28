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
//      1a reads only ref/local assertions (right_kind <> 'listing',
//      WP-H5, §16.6 item 39): deriveListingInTx ignores listing↔listing
//      rows in every branch (same, not_same unlink, suppression), so a
//      rederive for one is a no-op; those pairs are step 1c's input.
//   1c. RESIDUE REGROUP (WP-H3, §16.6 item 7) — when a listing↔listing
//      assertion, or listing↔listing evidence (the veto input), is
//      newer than both the newest residue receipt and the start of the
//      last completed 'residue_regroup' task, and none is open, one
//      'residue_regroup' task is enqueued (listing_id NULL: it is about
//      the whole residue). assertIdentity already re-derives the
//      residue in the asserting transaction; this step catches
//      assertions written any other way (SQL, a rolled-back derive).
//      The completed task is the settle marker, as in 1a: a derivation
//      that changes nothing writes no receipt.
//   1d. RESIDUE RESCORE (§16.6 item 42) — Path B on only. When the
//      NEWEST row of any listing↔listing pair carries a band recipe
//      other than pathb.ts LISTING_BANDS_RECIPE (the comparison
//      changed since it was written) and no 'residue_rescore' task is
//      open, one is enqueued (listing_id NULL). It re-scores up to
//      RESCORE_BATCH stale pairs; each gets a newer row stamped with
//      the current recipe, so the step settles once none is stale, and
//      1c then regroups over the new rows (only the newest row binds).
//   2. CLAIM + RUN — claim tasks through db/tasks.ts (SKIP LOCKED,
//      priority order, F5-guarded finish/fail) and execute them:
//      'pathb_resolve' scores the listing (evidence only, propose-
//      only), 'rederive' re-derives its link from assertions,
//      'residue_regroup' runs residue.ts deriveResidueGroups, and
//      'residue_rescore' runs pathb.ts rescoreResiduePairs.
// A deliberately orphaned task (claimed, lock expired, never
// finished) is reclaimed by the claim loop's locked_until check and
// re-derived here — that is the exit-gate behaviour, not an accident.

import type { QueryRunner, TransactionRunner } from "./client";
import {
  LISTING_BANDS_RECIPE,
  loadListingForPathB,
  rederiveListing,
  rescoreResiduePairs,
  resolveListingPathB,
} from "./pathb";
import {
  deriveResidueGroups,
  NEWEST_LISTING_PAIR_SQL,
  RESIDUE_ENGINE,
} from "./residue";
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
  enqueuedRegroup: number;
  enqueuedRescore: number;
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

export async function runSweep(deps: SweepDeps): Promise<SweepResult> {
  const result: SweepResult = {
    enqueuedResolve: 0,
    enqueuedRederive: 0,
    enqueuedRegroup: 0,
    enqueuedRescore: 0,
    claimed: 0,
    done: 0,
    retried: 0,
    failed: 0,
  };
  const pathb = { run: deps.run, begin: deps.begin, enabled: deps.pathbEnabled };

  // 1a. Reconcile: asserted listings with no open rederive task.
  // Listing↔listing assertions are excluded from the row source AND
  // from both newest-assertion subqueries: deriveListingInTx reads
  // them but no branch acts on them, so they neither need a rederive
  // nor should make a settled ref/local assertion look unsettled.
  // Step 1c regroups them.
  const asserted = await deps.run(
    `SELECT DISTINCT a.left_id AS listing_id
     FROM public.assertions a
     WHERE a.left_kind = 'listing' AND a.right_kind <> 'listing'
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
             WHERE a2.left_kind = 'listing' AND a2.left_id = a.left_id
               AND a2.right_kind <> 'listing')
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
               AND a3.right_kind <> 'listing'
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

  // 1c. Residue regroup: one task for the whole residue when its
  // input (listing↔listing assertions or evidence) is newer than the
  // newest residue receipt and the newest completed regroup's claim.
  const regroup = await deps.run(
    `SELECT 1 AS due
     WHERE NOT EXISTS (
         SELECT 1 FROM public.tasks t
         WHERE t.kind = 'residue_regroup' AND t.status IN ('pending', 'claimed')
       )
       AND (
         SELECT max(x.created_at) FROM (
           SELECT a.created_at FROM public.assertions a
           WHERE a.left_kind = 'listing' AND a.right_kind = 'listing'
           UNION ALL
           SELECT e.created_at FROM public.evidence e
           WHERE e.candidate_listing_id IS NOT NULL
         ) x
       ) > greatest(
         coalesce((SELECT max(ev.created_at) FROM public.identity_events ev
                   WHERE ev.actor = $1), '-infinity'::timestamptz),
         coalesce((SELECT max(td.claimed_at) FROM public.tasks td
                   WHERE td.kind = 'residue_regroup' AND td.status = 'done'),
                  '-infinity'::timestamptz)
       )`,
    [RESIDUE_ENGINE],
  );
  if (regroup.length > 0) {
    await enqueueTask(deps.run, { kind: "residue_regroup", priority: 5 });
    result.enqueuedRegroup += 1;
  }

  // 1d. Residue re-score: listing↔listing pairs whose newest row was
  // scored by an older comparison recipe (item 42).
  if (deps.pathbEnabled) {
    const stale = await deps.run(
      `SELECT 1 AS due
       WHERE NOT EXISTS (
           SELECT 1 FROM public.tasks t
           WHERE t.kind = 'residue_rescore' AND t.status IN ('pending', 'claimed')
         )
         AND EXISTS (
           SELECT 1 FROM (${NEWEST_LISTING_PAIR_SQL}) n
           WHERE coalesce(n.bands->>'bands_recipe', '') <> $1
         )`,
      [LISTING_BANDS_RECIPE],
    );
    if (stale.length > 0) {
      await enqueueTask(deps.run, { kind: "residue_rescore", priority: 6 });
      result.enqueuedRescore += 1;
    }
  }

  // 2. Claim + run.
  const tasks = await claimTasks(deps.run, {
    workerId: deps.workerId,
    kinds: ["pathb_resolve", "rederive", "residue_regroup", "residue_rescore"],
    limit: deps.batchSize ?? 10,
  });
  result.claimed = tasks.length;
  for (const task of tasks) {
    try {
      if (task.kind === "residue_regroup") {
        // Whole-residue work: no listing_id by design.
        await deriveResidueGroups({ run: deps.run, begin: deps.begin });
      } else if (task.kind === "residue_rescore") {
        // Whole-residue work too; batched by RESCORE_BATCH.
        await rescoreResiduePairs(pathb);
      } else if (task.listingId === null) {
        throw new Error(`task ${task.id} has no listing_id`);
      } else if (task.kind === "pathb_resolve") {
        const listing = await loadListingForPathB(deps.run, task.listingId);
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
