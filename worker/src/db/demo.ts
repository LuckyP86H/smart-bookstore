// The gated reversibility demo (plan §9 Step 7 gate, PR 6).
//
// THE GATE, stated plainly: this module is reachable only when the
// Worker env WORK_DEMO_ENABLED is exactly "true" (it ships unset =
// off, and GetWork's demo_enabled flag tells the page whether to
// render the surface at all). The service layer checks the flag
// before calling in; split/rejoin additionally re-check it here.
// Even when enabled, the demo is fenced to fixture data:
//   * every listing it moves must be a synthetic fixture
//     (books.is_synthetic) — demo data, disclosed as such (§4.4);
//   * every member listing of the source work must be synthetic, so
//     the demo can never sit on a mixed real/demo work;
//   * NO listing it moves may carry an assertion — if a person has
//     asserted anything about a listing, the demo refuses outright.
// What the demo does: it rewrites listing_links (DERIVED state) and
// appends identity_events receipts (group_split / group_merge) whose
// manifests record the origin work and each listing's prior state.
// What it never does: INSERT / UPDATE / DELETE on assertions,
// evidence, reviews or sales. Reviews stay attached to their listing
// (§3.6) and roll up through the current link — so splitting a work
// un-merges its review set instantly, with correct denominators, and
// rejoining re-merges it. Assertions are byte-identical throughout:
// that is the §15 gate's exit criterion, proven at SQL level by
// scripts/work-pages/gate.py and re-counted live in every response.

import { create } from "@bufbuild/protobuf";

import {
  WorkSnapshotSchema,
  type GetWorkResponse,
  type WorkSnapshot,
} from "../gen/bookstore_pb";
import type { QueryRunner, TransactionRunner } from "./client";
import { getWork, MEMBER_STATUS_SQL } from "./works";

export interface DemoDeps {
  run: QueryRunner;
  begin: TransactionRunner;
  enabled: boolean;
}

export const DEMO_ACTOR = "work-demo";

function toBigIntOrNull(value: unknown): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(Math.trunc(value));
  return BigInt(String(value));
}

function toBigInt(value: unknown): bigint {
  return toBigIntOrNull(value) ?? 0n;
}

function snapshotOf(work: GetWorkResponse): WorkSnapshot {
  return create(WorkSnapshotSchema, {
    workId: work.workId,
    reviewCount: work.reviewCount,
    meanRating: work.meanRating,
    verifiedReviewCount: work.verifiedReviewCount,
    verifiedMeanRating: work.verifiedMeanRating,
    offerCount: work.offers.length,
  });
}

async function assertionCountFor(
  run: QueryRunner,
  listingIds: bigint[],
): Promise<number> {
  if (listingIds.length === 0) return 0;
  const rows = await run(
    `SELECT COUNT(*) AS n FROM public.assertions
     WHERE (left_kind = 'listing' AND left_id = ANY($1::bigint[]))
        OR (right_kind = 'listing' AND right_id = ANY($1::bigint[]))`,
    [listingIds],
  );
  const n = rows[0]?.["n"];
  return typeof n === "number" ? n : Number(String(n ?? 0));
}

interface ProjectionTarget {
  projectionId: bigint;
  workRefId: bigint | null;
  localWorkId: bigint | null;
  title: string;
  authorDisplay: string | null;
  categories: string[];
}

async function loadProjection(
  run: QueryRunner,
  workId: bigint,
): Promise<ProjectionTarget | null> {
  const rows = await run(
    `SELECT id, work_ref_id, local_work_id, title, author_display, categories
     FROM public.works WHERE id = $1`,
    [workId],
  );
  if (rows.length === 0) return null;
  const cats = rows[0]["categories"];
  return {
    projectionId: toBigInt(rows[0]["id"]),
    workRefId: toBigIntOrNull(rows[0]["work_ref_id"]),
    localWorkId: toBigIntOrNull(rows[0]["local_work_id"]),
    title: String(rows[0]["title"] ?? ""),
    authorDisplay:
      rows[0]["author_display"] === null || rows[0]["author_display"] === undefined
        ? null
        : String(rows[0]["author_display"]),
    categories: Array.isArray(cats) ? cats.map((c) => String(c)) : [],
  };
}

interface MemberLink {
  listingId: bigint;
  editionRefId: bigint | null;
  workRefId: bigint | null;
  localWorkId: bigint | null;
  status: string | null;
  isSynthetic: boolean;
}

async function memberLinks(
  run: QueryRunner,
  target: ProjectionTarget,
): Promise<MemberLink[]> {
  const rows = await run(
    `SELECT ll.listing_id AS listing_id, ll.edition_ref_id AS edition_ref_id,
            ll.work_ref_id AS work_ref_id, ll.local_work_id AS local_work_id,
            ll.status AS status, b.is_synthetic AS is_synthetic
     FROM public.listing_links ll
     JOIN public.books b ON b.id = ll.listing_id
     WHERE ll.work_ref_id IS NOT DISTINCT FROM $1
       AND ll.local_work_id IS NOT DISTINCT FROM $2
       AND ${MEMBER_STATUS_SQL}`,
    [target.workRefId, target.localWorkId],
  );
  return rows.map((row) => ({
    listingId: toBigInt(row["listing_id"]),
    editionRefId: toBigIntOrNull(row["edition_ref_id"]),
    workRefId: toBigIntOrNull(row["work_ref_id"]),
    localWorkId: toBigIntOrNull(row["local_work_id"]),
    status:
      row["status"] === null || row["status"] === undefined
        ? null
        : String(row["status"]),
    isSynthetic: row["is_synthetic"] === true,
  }));
}

/** The demo's fences, shared by split and rejoin. Throws on violation. */
async function checkFences(
  run: QueryRunner,
  members: MemberLink[],
  moving: bigint[],
): Promise<void> {
  if (members.length === 0) {
    throw new Error("demo: the work has no member listings");
  }
  if (members.some((m) => !m.isSynthetic)) {
    throw new Error(
      "demo: refused — the work has non-synthetic member listings; " +
        "the demo only ever runs on synthetic fixture works",
    );
  }
  const memberIds = new Set(members.map((m) => m.listingId.toString()));
  for (const id of moving) {
    if (!memberIds.has(id.toString())) {
      throw new Error(`demo: listing ${id} is not a member of this work`);
    }
  }
  const asserted = await assertionCountFor(run, moving);
  if (asserted > 0) {
    throw new Error(
      "demo: refused — an assertion names one of these listings; " +
        "the demo never overrides a person's assertion",
    );
  }
}

function linkStateJson(link: {
  editionRefId: bigint | null;
  workRefId: bigint | null;
  localWorkId: bigint | null;
  status: string | null;
}): Record<string, unknown> {
  return {
    edition_ref_id: link.editionRefId?.toString() ?? null,
    work_ref_id: link.workRefId?.toString() ?? null,
    local_work_id: link.localWorkId?.toString() ?? null,
    status: link.status,
  };
}

export interface SplitResult {
  before: WorkSnapshot;
  after: WorkSnapshot;
  splitWork: WorkSnapshot;
  assertionsCount: number;
}

/**
 * Splits the named member listings off a fixture work onto a new
 * local work, in one transaction: local_works + works projection
 * rows, the listing_links rewrite, and one group_split receipt per
 * listing carrying its full prior state (so rejoin can restore the
 * edition link exactly). Reviews and assertions are never touched.
 */
export async function splitWorkForDemo(
  deps: DemoDeps,
  workId: bigint,
  listingIds: bigint[],
): Promise<SplitResult> {
  if (!deps.enabled) throw new Error("demo: disabled");
  const moving = [...new Set(listingIds)];
  if (moving.length === 0) throw new Error("demo: no listings to split");

  const before = await getWork(deps.run, { workId });
  if (before === null) throw new Error("demo: work not found");
  const assertionsBefore = await assertionCountFor(deps.run, moving);

  let newProjectionId = 0n;
  await deps.begin(async (tx) => {
    const target = await loadProjection(tx, workId);
    if (target === null) throw new Error("demo: work not found");
    const members = await memberLinks(tx, target);
    await checkFences(tx, members, moving);
    if (moving.length >= members.length) {
      throw new Error(
        "demo: refused — splitting every member off is a move, not a split; " +
          "at least one listing must stay with the original work",
      );
    }
    const localRows = await tx(
      `INSERT INTO public.local_works (title, created_from)
       VALUES ($1, 'demo_split') RETURNING id`,
      [target.title],
    );
    const newLocalWorkId = toBigInt(localRows[0]["id"]);
    const projRows = await tx(
      `INSERT INTO public.works
         (work_ref_id, local_work_id, title, author_display, categories)
       VALUES (NULL, $1, $2, $3, $4) RETURNING id`,
      [newLocalWorkId, target.title, target.authorDisplay, target.categories],
    );
    newProjectionId = toBigInt(projRows[0]["id"]);

    for (const listingId of moving) {
      const prior = members.find(
        (m) => m.listingId.toString() === listingId.toString(),
      );
      if (prior === undefined) continue;
      await tx(
        `UPDATE public.listing_links
         SET edition_ref_id = NULL, work_ref_id = NULL, local_work_id = $1,
             updated_at = now()
         WHERE listing_id = $2`,
        [newLocalWorkId, listingId],
      );
      await tx(
        `INSERT INTO public.identity_events
           (listing_id, local_work_id, event_type, actor, from_state, to_state, manifest)
         VALUES ($1, $2, 'group_split', $3, $4::jsonb, $5::jsonb, $6::jsonb)`,
        [
          listingId,
          newLocalWorkId,
          DEMO_ACTOR,
          linkStateJson(prior),
          {
            edition_ref_id: null,
            work_ref_id: null,
            local_work_id: newLocalWorkId.toString(),
            status: prior.status,
          },
          {
            demo: true,
            origin_work_id: target.projectionId.toString(),
            origin_work_ref_id: target.workRefId?.toString() ?? null,
            origin_local_work_id: target.localWorkId?.toString() ?? null,
            split_work_id: newProjectionId.toString(),
          },
        ],
      );
    }
  });

  const after = await getWork(deps.run, { workId });
  const splitWork = await getWork(deps.run, { workId: newProjectionId });
  if (after === null || splitWork === null) {
    throw new Error("demo: post-split work read failed");
  }
  const assertionsAfter = await assertionCountFor(deps.run, moving);
  if (assertionsAfter !== assertionsBefore) {
    // Cannot happen (the demo writes no assertions) — but the gate's
    // exit criterion is important enough to check, not assume.
    throw new Error("demo: assertion count changed during split");
  }
  return {
    before: snapshotOf(before),
    after: snapshotOf(after),
    splitWork: snapshotOf(splitWork),
    assertionsCount: assertionsAfter,
  };
}

export interface RejoinResult {
  before: WorkSnapshot;
  after: WorkSnapshot;
  assertionsCount: number;
}

/**
 * Rejoins listings previously split off by the demo: each listing's
 * link is restored from its group_split receipt's from_state (the
 * exact prior edition/work target), a group_merge receipt is
 * appended, and the emptied demo local work is removed. The origin
 * work named in the request must match the receipt's origin.
 */
export async function rejoinWorkForDemo(
  deps: DemoDeps,
  workId: bigint,
  listingIds: bigint[],
): Promise<RejoinResult> {
  if (!deps.enabled) throw new Error("demo: disabled");
  const moving = [...new Set(listingIds)];
  if (moving.length === 0) throw new Error("demo: no listings to rejoin");

  const before = await getWork(deps.run, { workId });
  if (before === null) throw new Error("demo: work not found");
  const assertionsBefore = await assertionCountFor(deps.run, moving);

  await deps.begin(async (tx) => {
    const target = await loadProjection(tx, workId);
    if (target === null) throw new Error("demo: work not found");

    for (const listingId of moving) {
      const bookRows = await tx(
        `SELECT is_synthetic FROM public.books WHERE id = $1`,
        [listingId],
      );
      if (bookRows.length === 0) {
        throw new Error(`demo: listing ${listingId} not found`);
      }
      if (bookRows[0]["is_synthetic"] !== true) {
        throw new Error(
          "demo: refused — the demo only ever moves synthetic fixture listings",
        );
      }
      const asserted = await assertionCountFor(tx, [listingId]);
      if (asserted > 0) {
        throw new Error(
          "demo: refused — an assertion names one of these listings",
        );
      }
      // The listing's latest demo split receipt is the authority for
      // where it came from; without one it was never demo-split.
      const eventRows = await tx(
        `SELECT from_state, manifest FROM public.identity_events
         WHERE listing_id = $1 AND event_type = 'group_split' AND actor = $2
         ORDER BY id DESC LIMIT 1`,
        [listingId, DEMO_ACTOR],
      );
      if (eventRows.length === 0) {
        throw new Error(
          `demo: listing ${listingId} has no demo split receipt to rejoin from`,
        );
      }
      const fromState = eventRows[0]["from_state"] as Record<string, unknown>;
      const manifest = eventRows[0]["manifest"] as Record<string, unknown>;
      if (String(manifest["origin_work_id"] ?? "") !== workId.toString()) {
        throw new Error(
          `demo: listing ${listingId} was split from a different work`,
        );
      }
      const linkRows = await tx(
        `SELECT edition_ref_id, work_ref_id, local_work_id, status
         FROM public.listing_links WHERE listing_id = $1`,
        [listingId],
      );
      if (linkRows.length === 0) {
        throw new Error(`demo: listing ${listingId} is not linked`);
      }
      const current = {
        editionRefId: toBigIntOrNull(linkRows[0]["edition_ref_id"]),
        workRefId: toBigIntOrNull(linkRows[0]["work_ref_id"]),
        localWorkId: toBigIntOrNull(linkRows[0]["local_work_id"]),
        status:
          linkRows[0]["status"] === null || linkRows[0]["status"] === undefined
            ? null
            : String(linkRows[0]["status"]),
      };
      const restore = {
        editionRefId:
          fromState["edition_ref_id"] === null ||
          fromState["edition_ref_id"] === undefined
            ? null
            : BigInt(String(fromState["edition_ref_id"])),
        workRefId:
          fromState["work_ref_id"] === null ||
          fromState["work_ref_id"] === undefined
            ? null
            : BigInt(String(fromState["work_ref_id"])),
        localWorkId:
          fromState["local_work_id"] === null ||
          fromState["local_work_id"] === undefined
            ? null
            : BigInt(String(fromState["local_work_id"])),
        status:
          fromState["status"] === null || fromState["status"] === undefined
            ? null
            : String(fromState["status"]),
      };
      await tx(
        `UPDATE public.listing_links
         SET edition_ref_id = $1, work_ref_id = $2, local_work_id = $3,
             updated_at = now()
         WHERE listing_id = $4`,
        [restore.editionRefId, restore.workRefId, restore.localWorkId, listingId],
      );
      await tx(
        `INSERT INTO public.identity_events
           (listing_id, local_work_id, event_type, actor, from_state, to_state, manifest)
         VALUES ($1, $2, 'group_merge', $3, $4::jsonb, $5::jsonb, $6::jsonb)`,
        [
          listingId,
          restore.localWorkId,
          DEMO_ACTOR,
          linkStateJson(current),
          linkStateJson(restore),
          { demo: true, rejoined_work_id: workId.toString() },
        ],
      );
      // If the demo local work the listing came from is now empty,
      // remove it (projection first, then the local work row).
      if (current.localWorkId !== null) {
        const remaining = await tx(
          `SELECT COUNT(*) AS n FROM public.listing_links WHERE local_work_id = $1`,
          [current.localWorkId],
        );
        const n = remaining[0]?.["n"];
        const count = typeof n === "number" ? n : Number(String(n ?? 0));
        if (count === 0) {
          await tx(`DELETE FROM public.works WHERE local_work_id = $1`, [
            current.localWorkId,
          ]);
          await tx(`DELETE FROM public.local_works WHERE id = $1`, [
            current.localWorkId,
          ]);
        }
      }
    }
  });

  const after = await getWork(deps.run, { workId });
  if (after === null) throw new Error("demo: post-rejoin work read failed");
  const assertionsAfter = await assertionCountFor(deps.run, moving);
  if (assertionsAfter !== assertionsBefore) {
    throw new Error("demo: assertion count changed during rejoin");
  }
  return {
    before: snapshotOf(before),
    after: snapshotOf(after),
    assertionsCount: assertionsAfter,
  };
}
