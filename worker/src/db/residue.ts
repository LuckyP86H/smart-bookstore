// Path C — residue grouping under group-level constraint checks
// (plan §3.1 Path C, §3.2 rule 5, §3.6, §9 Step 10; WP-9A).
//
// THE RESIDUE is the set of listings with no reference link: each one
// rests on a local work. With the fitted model propose-only (upper
// threshold NULL, see pathb.ts), nothing here scores anything. Groups
// form ONLY from a person's 'same' assertions between two listings;
// every other listing rests as a singleton BY DECISION (T5's prior).
//
// RULE 5, enforced at GROUP level: a 'not_same' assertion between two
// listings, or a hard work-level veto recorded in listing↔listing
// evidence, is a CANNOT-LINK constraint. Two groups are merged only if
// no cannot-link pair spans them. Connected components of the 'same'
// edges do not guarantee that (A~B, B~C, A⊥C would give {A,B,C}), so
// the core below is a constraint-checked union-find, not a component
// pass. Two veto sets (§3.2): only the WORK veto set binds grouping; an
// edition-level veto (language, part, edition statement) and an
// edition-level 'not_same' do not separate works. They are reported,
// never silently dropped.
//
// DETERMINISM: must-link edges are applied in the order people made
// them (the id of the first 'same' in the pair's current run of
// 'same' assertions), so a later 'same' that would break a standing
// cannot-link is the one refused. Inputs are sorted before use, so the
// order rows arrive in never changes the answer. The batch result
// equals what deriving after every single assertion would have given.
//
// STORED vs DERIVED (§3.6): assertions and evidence are read, NEVER
// written. local_works / listing_links (derived) are changed
// minimally: a group that already matches its local work is left
// alone; each resulting group whose membership changed gets exactly
// one identity_events receipt (group_merge or group_split) with its
// evidence manifest (assertion ids, veto evidence ids, refused merges,
// prior state, actor = engine version). A re-run with no new input
// writes nothing at all, not even an ai_runs row.
//
// SCOPE FENCES (who owns what):
//   * only links of the "local alone" shape, with a membership status
//     (works.ts MEMBER_STATUS_SQL), on local works created_from
//     'residue'. Reference links (automatic or confirmed) are never
//     read for writing; 'demo_split' local works belong to demo.ts.
//   * a local work named by ANY assertion (kind 'local_work'), and the
//     local work of any listing that has an assertion naming a local
//     work, is PINNED: pathb.ts's deriveListingInTx put those links
//     where they are, and this module leaves the whole group untouched
//     (reported as skipped). A listing↔listing assertion with a pinned
//     or non-residue endpoint is reported as ignored, never applied.

import { finishRun, startRun } from "../ai/runs";
import type { Db, QueryRunner, TransactionRunner } from "./client";
import { appendIdentityEvent } from "./receipts";
import { MEMBER_STATUS_SQL } from "./works";

/** The actor stamped on every receipt this module writes. */
export const RESIDUE_ENGINE = "path-c-residue@2";

/**
 * The newest listing↔listing evidence row per unordered pair (§16.6
 * item 42, owner 2026-11-28: "newest bands + re-score"). Only this row
 * binds: its work veto is the pair's cannot-link, and only it can sit
 * in the review band. Older rows stay as history. A corrected input
 * lifts a stale veto by writing a newer row (pathb.ts
 * rescoreResiduePairs, run by the sweep when the band recipe changes).
 * @2 of the engine: @1 unioned the vetoes of every stored row.
 */
export const NEWEST_LISTING_PAIR_SQL = `SELECT DISTINCT ON (least(listing_id, candidate_listing_id), greatest(listing_id, candidate_listing_id))
         id, listing_id, candidate_listing_id, bands, outcome
  FROM public.evidence
  WHERE candidate_listing_id IS NOT NULL
  ORDER BY least(listing_id, candidate_listing_id), greatest(listing_id, candidate_listing_id), id DESC`;

// ---------------------------------------------------------------------------
// Pure grouping core
// ---------------------------------------------------------------------------

export interface ListingAssertion {
  id: bigint;
  leftId: bigint;
  rightId: bigint;
  relation: "same" | "not_same";
  level: "work" | "edition";
}

export interface VetoEvidence {
  /** evidence.id */
  id: bigint;
  listingId: bigint;
  candidateListingId: bigint;
  workVeto: string[];
  editionVeto: string[];
}

export interface GroupingInput {
  listings: bigint[];
  assertions: ListingAssertion[];
  vetoes: VetoEvidence[];
}

export type CannotLinkSource =
  | { kind: "assertion"; ids: bigint[] }
  | { kind: "work_veto"; ids: bigint[]; vetoes: string[]; editionVetoes: string[] };

export interface CannotLink {
  pair: [bigint, bigint];
  source: CannotLinkSource;
}

export interface MustLink {
  pair: [bigint, bigint];
  /** Order key: the first 'same' in the pair's current run. */
  precedence: bigint;
  assertionIds: bigint[];
}

export interface RefusedMerge {
  pair: [bigint, bigint];
  assertionIds: bigint[];
  reason: "cannot_link_across_groups";
  blocking: CannotLink[];
}

export type IgnoreReason =
  | "endpoint_not_residue"
  | "edition_level_not_same"
  | "superseded";

export interface IgnoredAssertion {
  id: bigint;
  reason: IgnoreReason;
}

export interface GroupingResult {
  /** Every residue listing in exactly one group; members ascending,
   * groups ordered by their smallest member. */
  groups: bigint[][];
  applied: MustLink[];
  refused: RefusedMerge[];
  cannotLinks: CannotLink[];
  ignored: IgnoredAssertion[];
  /** Evidence ids whose vetoes are edition-level only (do not bind). */
  editionOnlyVetoes: bigint[];
}

const cmp = (a: bigint, b: bigint): number => (a < b ? -1 : a > b ? 1 : 0);

function orderedPair(a: bigint, b: bigint): [bigint, bigint] {
  return a < b ? [a, b] : [b, a];
}

function pairKey(a: bigint, b: bigint): string {
  const [lo, hi] = orderedPair(a, b);
  return `${lo}:${hi}`;
}

/**
 * Groups residue listings from 'same' assertions under cannot-link
 * constraints checked at group level. Pure and deterministic: the
 * result depends on the input's content, never on its row order.
 */
export function groupResidue(input: GroupingInput): GroupingResult {
  const listings = [...new Set(input.listings.map((l) => l.toString()))]
    .map((s) => BigInt(s))
    .sort(cmp);
  const inPop = new Set(listings.map((l) => l.toString()));
  const ignored: IgnoredAssertion[] = [];

  // 1. Binding assertions per unordered pair, in id order.
  const byPair = new Map<string, ListingAssertion[]>();
  const assertions = [...input.assertions].sort((a, b) => cmp(a.id, b.id));
  for (const a of assertions) {
    if (
      a.leftId === a.rightId ||
      !inPop.has(a.leftId.toString()) ||
      !inPop.has(a.rightId.toString())
    ) {
      ignored.push({ id: a.id, reason: "endpoint_not_residue" });
      continue;
    }
    if (a.relation === "not_same" && a.level === "edition") {
      // Two veto sets: "different edition" says nothing about the work.
      ignored.push({ id: a.id, reason: "edition_level_not_same" });
      continue;
    }
    // 'same' at edition level implies same work; it binds here.
    const key = pairKey(a.leftId, a.rightId);
    const list = byPair.get(key) ?? [];
    list.push(a);
    byPair.set(key, list);
  }

  // 2. Latest decision per pair wins (append-only judgement log: a
  // person may correct themselves either way). Earlier assertions
  // outside the trailing run are reported as superseded.
  const mustLinks: MustLink[] = [];
  const cannotLinks: CannotLink[] = [];
  for (const list of byPair.values()) {
    const last = list[list.length - 1];
    let start = list.length - 1;
    while (start > 0 && list[start - 1].relation === last.relation) start -= 1;
    for (const a of list.slice(0, start)) {
      ignored.push({ id: a.id, reason: "superseded" });
    }
    const run = list.slice(start);
    const pair = orderedPair(last.leftId, last.rightId);
    if (last.relation === "same") {
      mustLinks.push({
        pair,
        precedence: run[0].id,
        assertionIds: run.map((a) => a.id),
      });
    } else {
      cannotLinks.push({
        pair,
        source: { kind: "assertion", ids: run.map((a) => a.id) },
      });
    }
  }

  // 3. Hard vetoes from listing↔listing evidence: the WORK set binds.
  const editionOnlyVetoes: bigint[] = [];
  const vetoes = [...input.vetoes].sort((a, b) => cmp(a.id, b.id));
  const vetoByPair = new Map<string, CannotLink>();
  for (const v of vetoes) {
    if (
      v.listingId === v.candidateListingId ||
      !inPop.has(v.listingId.toString()) ||
      !inPop.has(v.candidateListingId.toString())
    ) {
      continue;
    }
    if (v.workVeto.length > 0) {
      const key = pairKey(v.listingId, v.candidateListingId);
      const prior = vetoByPair.get(key);
      if (prior !== undefined && prior.source.kind === "work_veto") {
        prior.source.ids.push(v.id);
        prior.source.vetoes = [
          ...new Set([...prior.source.vetoes, ...v.workVeto]),
        ].sort();
        prior.source.editionVetoes = [
          ...new Set([...prior.source.editionVetoes, ...v.editionVeto]),
        ].sort();
      } else {
        vetoByPair.set(key, {
          pair: orderedPair(v.listingId, v.candidateListingId),
          source: {
            kind: "work_veto",
            ids: [v.id],
            vetoes: [...v.workVeto].sort(),
            editionVetoes: [...v.editionVeto].sort(),
          },
        });
      }
    } else if (v.editionVeto.length > 0) {
      editionOnlyVetoes.push(v.id);
    }
  }
  cannotLinks.push(...vetoByPair.values());
  cannotLinks.sort(
    (a, b) =>
      cmp(a.pair[0], b.pair[0]) ||
      cmp(a.pair[1], b.pair[1]) ||
      a.source.kind.localeCompare(b.source.kind),
  );

  // 4. Constraint-checked union-find.
  const parent = new Map<string, string>();
  const members = new Map<string, bigint[]>();
  for (const l of listings) {
    parent.set(l.toString(), l.toString());
    members.set(l.toString(), [l]);
  }
  const find = (x: string): string => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r) as string;
    let c = x;
    while (parent.get(c) !== r) {
      const next = parent.get(c) as string;
      parent.set(c, r);
      c = next;
    }
    return r;
  };
  const cannotOf = new Map<string, CannotLink[]>();
  for (const c of cannotLinks) {
    for (const end of c.pair) {
      const list = cannotOf.get(end.toString()) ?? [];
      list.push(c);
      cannotOf.set(end.toString(), list);
    }
  }

  mustLinks.sort(
    (a, b) =>
      cmp(a.precedence, b.precedence) ||
      cmp(a.pair[0], b.pair[0]) ||
      cmp(a.pair[1], b.pair[1]),
  );
  const applied: MustLink[] = [];
  const refused: RefusedMerge[] = [];
  for (const m of mustLinks) {
    const ra = find(m.pair[0].toString());
    const rb = find(m.pair[1].toString());
    if (ra === rb) {
      applied.push(m); // already together through earlier edges
      continue;
    }
    const ga = members.get(ra) as bigint[];
    const gb = members.get(rb) as bigint[];
    const otherSide = new Set(gb.map((x) => x.toString()));
    const blocking: CannotLink[] = [];
    const seen = new Set<CannotLink>();
    for (const x of ga) {
      for (const c of cannotOf.get(x.toString()) ?? []) {
        const other = c.pair[0] === x ? c.pair[1] : c.pair[0];
        if (otherSide.has(other.toString()) && !seen.has(c)) {
          seen.add(c);
          blocking.push(c);
        }
      }
    }
    if (blocking.length > 0) {
      refused.push({
        pair: m.pair,
        assertionIds: m.assertionIds,
        reason: "cannot_link_across_groups",
        blocking,
      });
      continue;
    }
    // Deterministic root: the smaller listing id.
    const [root, child] = cmp(BigInt(ra), BigInt(rb)) < 0 ? [ra, rb] : [rb, ra];
    parent.set(child, root);
    members.set(root, [...ga, ...gb].sort(cmp));
    members.delete(child);
    applied.push(m);
  }

  const groups = [...members.values()]
    .map((g) => [...g].sort(cmp))
    .sort((a, b) => cmp(a[0], b[0]));
  ignored.sort((a, b) => cmp(a.id, b.id));
  return { groups, applied, refused, cannotLinks, ignored, editionOnlyVetoes };
}

// ---------------------------------------------------------------------------
// Pure change planner: current partition + target groups -> minimal
// changes. Each local work hosts at most one group; a group keeps the
// local work it overlaps most (ties: the lower local work id, then the
// group with the lower smallest member); a group with no free host
// gets a new local work. The matching is greedy (largest overlap
// first); in rare ties it may mint an extra local work where a
// maximum-weight matching would not — the partition is still correct,
// only minimality is affected.
// ---------------------------------------------------------------------------

export interface PlannedGroup {
  listingIds: bigint[];
  /** null = a new local work must be created. */
  hostLocalWorkId: bigint | null;
  changed: boolean;
  eventType: "group_merge" | "group_split" | null;
  /** The prior groups the members came from (full prior membership). */
  priorGroups: { localWorkId: bigint; listingIds: bigint[] }[];
  /** Members whose local work changes. */
  moves: { listingId: bigint; fromLocalWorkId: bigint }[];
}

export function planResidueChanges(
  current: Map<bigint, bigint>,
  groups: bigint[][],
): PlannedGroup[] {
  const cur = new Map<string, bigint>();
  for (const [l, w] of current) cur.set(l.toString(), w);
  const membersOf = new Map<string, bigint[]>();
  for (const [l, w] of current) {
    const list = membersOf.get(w.toString()) ?? [];
    list.push(l);
    membersOf.set(w.toString(), list);
  }
  for (const list of membersOf.values()) list.sort(cmp);

  const options: { g: number; w: bigint; overlap: number }[] = [];
  groups.forEach((g, gi) => {
    const counts = new Map<string, number>();
    for (const l of g) {
      const w = cur.get(l.toString());
      if (w === undefined) continue;
      counts.set(w.toString(), (counts.get(w.toString()) ?? 0) + 1);
    }
    for (const [w, n] of counts) options.push({ g: gi, w: BigInt(w), overlap: n });
  });
  options.sort(
    (a, b) =>
      b.overlap - a.overlap ||
      cmp(a.w, b.w) ||
      cmp(groups[a.g][0], groups[b.g][0]),
  );
  const hostOf = new Map<number, bigint>();
  const used = new Set<string>();
  for (const o of options) {
    if (hostOf.has(o.g) || used.has(o.w.toString())) continue;
    hostOf.set(o.g, o.w);
    used.add(o.w.toString());
  }

  return groups.map((g, gi) => {
    const host = hostOf.get(gi) ?? null;
    const priorIds = [
      ...new Set(
        g
          .map((l) => cur.get(l.toString()))
          .filter((w): w is bigint => w !== undefined)
          .map((w) => w.toString()),
      ),
    ]
      .map((s) => BigInt(s))
      .sort(cmp);
    const priorGroups = priorIds.map((w) => ({
      localWorkId: w,
      listingIds: membersOf.get(w.toString()) ?? [],
    }));
    const moves = g
      .filter((l) => cur.get(l.toString()) !== host)
      .map((l) => ({ listingId: l, fromLocalWorkId: cur.get(l.toString()) as bigint }));
    const hostMembers =
      host === null ? [] : (membersOf.get(host.toString()) ?? []);
    const changed =
      host === null ||
      hostMembers.length !== g.length ||
      hostMembers.some((l, i) => l !== g[i]);
    return {
      listingIds: g,
      hostLocalWorkId: host,
      changed,
      eventType: !changed ? null : priorIds.length >= 2 ? "group_merge" : "group_split",
      priorGroups,
      moves,
    };
  });
}

// ---------------------------------------------------------------------------
// Derivation over the database
// ---------------------------------------------------------------------------

export interface ResidueDeps {
  run: QueryRunner;
  begin: TransactionRunner;
}

export interface ResidueSummary {
  population: number;
  groups: number;
  changedGroups: number;
  receipts: number;
  newLocalWorks: number;
  movedListings: number;
  refused: RefusedMerge[];
  ignored: IgnoredAssertion[];
  skippedPinnedListings: bigint[];
  runId: number | null;
}

function toBigIntOrNull(value: unknown): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(Math.trunc(value));
  return BigInt(String(value));
}

function toTextList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v));
  return [];
}

const ids = (xs: bigint[]): string[] => xs.map((x) => x.toString());

function cannotLinkJson(c: CannotLink): Record<string, unknown> {
  return {
    listing_ids: ids(c.pair),
    source: c.source.kind,
    ids: ids(c.source.ids),
    ...(c.source.kind === "work_veto"
      ? {
          vetoes: c.source.vetoes,
          ...(c.source.editionVetoes.length > 0
            ? { edition_vetoes: c.source.editionVetoes }
            : {}),
        }
      : {}),
  };
}

/** Reads everything the derivation needs, inside the caller's tx. */
async function readInputs(tx: QueryRunner): Promise<{
  current: Map<bigint, bigint>;
  titles: Map<string, { title: string; author: string | null }>;
  assertions: ListingAssertion[];
  vetoes: VetoEvidence[];
  skippedPinned: bigint[];
}> {
  // Lock the residue rows we may rewrite (FOR UPDATE OF ll), so a
  // concurrent deriveResidueGroups run serializes behind this plan.
  // (deriveListingInTx takes no such lock, so it can still interleave;
  // the guarded move UPDATE below is what aborts the transaction if a
  // link moved underneath us.)
  const popRows = await tx(
    `SELECT ll.listing_id AS listing_id, ll.local_work_id AS local_work_id,
            b.title AS title, b.author AS author
     FROM public.listing_links ll
     JOIN public.books b ON b.id = ll.listing_id
     JOIN public.local_works lw ON lw.id = ll.local_work_id
     WHERE ll.local_work_id IS NOT NULL
       AND ll.edition_ref_id IS NULL AND ll.work_ref_id IS NULL
       AND ${MEMBER_STATUS_SQL}
       AND lw.created_from = 'residue'
     ORDER BY ll.listing_id ASC
     FOR UPDATE OF ll`,
    [],
  );
  const pinRows = await tx(
    `SELECT left_kind, left_id, right_kind, right_id FROM public.assertions
     WHERE left_kind = 'local_work' OR right_kind = 'local_work'
     ORDER BY id ASC`,
    [],
  );
  const pinnedWorks = new Set<string>();
  const pinnedListings = new Set<string>();
  for (const r of pinRows) {
    for (const side of ["left", "right"] as const) {
      const kind = String(r[`${side}_kind`] ?? "");
      const id = toBigIntOrNull(r[`${side}_id`]);
      if (id === null) continue;
      if (kind === "local_work") pinnedWorks.add(id.toString());
      if (kind === "listing") pinnedListings.add(id.toString());
    }
  }
  const all: { listing: bigint; work: bigint; title: string; author: string | null }[] = [];
  for (const r of popRows) {
    const listing = toBigIntOrNull(r["listing_id"]);
    const work = toBigIntOrNull(r["local_work_id"]);
    if (listing === null || work === null) continue;
    all.push({
      listing,
      work,
      title: String(r["title"] ?? ""),
      author: r["author"] === null || r["author"] === undefined ? null : String(r["author"]),
    });
    if (pinnedListings.has(listing.toString())) pinnedWorks.add(work.toString());
  }
  const current = new Map<bigint, bigint>();
  const titles = new Map<string, { title: string; author: string | null }>();
  const skippedPinned: bigint[] = [];
  for (const row of all) {
    if (pinnedWorks.has(row.work.toString())) {
      skippedPinned.push(row.listing);
      continue;
    }
    current.set(row.listing, row.work);
    titles.set(row.listing.toString(), { title: row.title, author: row.author });
  }

  const aRows = await tx(
    `SELECT id, left_id, right_id, relation, level FROM public.assertions
     WHERE left_kind = 'listing' AND right_kind = 'listing'
     ORDER BY id ASC`,
    [],
  );
  const assertions: ListingAssertion[] = [];
  for (const r of aRows) {
    const id = toBigIntOrNull(r["id"]);
    const left = toBigIntOrNull(r["left_id"]);
    const right = toBigIntOrNull(r["right_id"]);
    const relation = String(r["relation"] ?? "");
    const level = String(r["level"] ?? "");
    if (id === null || left === null || right === null) continue;
    if (relation !== "same" && relation !== "not_same") continue;
    if (level !== "work" && level !== "edition") continue;
    assertions.push({ id, leftId: left, rightId: right, relation, level });
  }

  // Newest row per pair only (item 42): a veto from since-corrected
  // inputs stops binding once a newer row without it is written.
  const vRows = await tx(
    `SELECT n.id, n.listing_id, n.candidate_listing_id, n.bands
     FROM (${NEWEST_LISTING_PAIR_SQL}) n
     ORDER BY n.id ASC`,
    [],
  );
  const vetoes: VetoEvidence[] = [];
  for (const r of vRows) {
    const id = toBigIntOrNull(r["id"]);
    const a = toBigIntOrNull(r["listing_id"]);
    const b = toBigIntOrNull(r["candidate_listing_id"]);
    if (id === null || a === null || b === null) continue;
    const bands = (r["bands"] ?? {}) as Record<string, unknown>;
    const workVeto = toTextList(bands["work_veto"]);
    const editionVeto = toTextList(bands["edition_veto"]);
    if (workVeto.length === 0 && editionVeto.length === 0) continue;
    vetoes.push({ id, listingId: a, candidateListingId: b, workVeto, editionVeto });
  }
  return { current, titles, assertions, vetoes, skippedPinned };
}

/**
 * Re-derives residue groups in ONE transaction: reads membership,
 * assertions and veto evidence, groups under constraints, and applies
 * the minimal local_works / listing_links changes with one receipt per
 * changed group. Writes nothing when nothing changed.
 */
export async function deriveResidueGroups(
  deps: ResidueDeps,
): Promise<ResidueSummary> {
  return deps.begin(async (tx) => {
    const inputs = await readInputs(tx);
    const result = groupResidue({
      listings: [...inputs.current.keys()],
      assertions: inputs.assertions,
      vetoes: inputs.vetoes,
    });
    const plan = planResidueChanges(inputs.current, result.groups);
    const changed = plan.filter((p) => p.changed);
    const summary: ResidueSummary = {
      population: inputs.current.size,
      groups: result.groups.length,
      changedGroups: changed.length,
      receipts: 0,
      newLocalWorks: 0,
      movedListings: 0,
      refused: result.refused,
      ignored: result.ignored,
      skippedPinnedListings: inputs.skippedPinned,
      runId: null,
    };
    if (changed.length === 0) return summary;

    const txDb: Db = { run: tx, begin: deps.begin, close: async () => {} };
    const runId = await startRun(txDb, {
      kind: "derive_residue_groups",
      provider: "worker",
      input: { path: "c", engine: RESIDUE_ENGINE, population: inputs.current.size },
    });
    summary.runId = runId;

    for (const p of changed) {
      const inGroup = new Set(p.listingIds.map((l) => l.toString()));
      const touches = (pair: [bigint, bigint]): boolean =>
        inGroup.has(pair[0].toString()) || inGroup.has(pair[1].toString());
      let host = p.hostLocalWorkId;
      if (host === null) {
        const seed = inputs.titles.get(p.listingIds[0].toString());
        const rows = await tx(
          `INSERT INTO public.local_works (title, created_from)
           VALUES ($1, 'residue') RETURNING id`,
          [seed?.title ?? null],
        );
        host = toBigIntOrNull(rows[0]?.["id"]);
        if (host === null) throw new Error("residue: local_works insert returned no id");
        await tx(
          `INSERT INTO public.works (work_ref_id, local_work_id, title, author_display)
           VALUES (NULL, $1, $2, $3)
           ON CONFLICT (local_work_id) DO NOTHING`,
          [host, seed?.title ?? "", seed?.author ?? null],
        );
        summary.newLocalWorks += 1;
      }
      for (const m of p.moves) {
        const moved = await tx(
          `UPDATE public.listing_links
           SET local_work_id = $1, derivation_run_id = $2, updated_at = now()
           WHERE listing_id = $3 AND local_work_id = $4
             AND edition_ref_id IS NULL AND work_ref_id IS NULL
           RETURNING listing_id`,
          [host, runId, m.listingId, m.fromLocalWorkId],
        );
        if (moved.length !== 1) {
          throw new Error(
            `residue: listing ${m.listingId} moved under the derivation; aborting`,
          );
        }
        summary.movedListings += 1;
      }
      const cannot = result.cannotLinks.filter((c) => touches(c.pair));
      const vetoIds = cannot
        .filter((c) => c.source.kind === "work_veto")
        .flatMap((c) => c.source.ids);
      const editionOnly = inputs.vetoes
        .filter(
          (v) =>
            result.editionOnlyVetoes.includes(v.id) &&
            touches([v.listingId, v.candidateListingId]),
        )
        .map((v) => v.id);
      await appendIdentityEvent(tx, {
        listingId: null,
        localWorkId: host,
        eventType: p.eventType as "group_merge" | "group_split",
        actor: RESIDUE_ENGINE,
        fromState: {
          groups: p.priorGroups.map((g) => ({
            local_work_id: g.localWorkId.toString(),
            listing_ids: ids(g.listingIds),
          })),
        },
        toState: {
          local_work_id: host.toString(),
          listing_ids: ids(p.listingIds),
          new_local_work: p.hostLocalWorkId === null,
        },
        evidenceIds: [...vetoIds, ...editionOnly].sort(cmp),
        manifest: {
          path: "c",
          engine: RESIDUE_ENGINE,
          run_id: String(runId),
          model: "none (propose-only: groups come only from assertions)",
          same_assertion_ids: ids(
            result.applied
              .filter((m) => touches(m.pair))
              .flatMap((m) => m.assertionIds)
              .sort(cmp),
          ),
          cannot_links: cannot.map(cannotLinkJson),
          refused_merges: result.refused
            .filter((r) => touches(r.pair))
            .map((r) => ({
              listing_ids: ids(r.pair),
              assertion_ids: ids(r.assertionIds),
              reason: r.reason,
              blocking: r.blocking.map(cannotLinkJson),
            })),
          edition_vetoes_not_binding: ids(editionOnly),
          moved_listing_ids: ids(p.moves.map((m) => m.listingId)),
        },
        modelVersionId: null,
      });
      summary.receipts += 1;
    }
    await finishRun(txDb, runId, {
      output: {
        changed_groups: summary.changedGroups,
        receipts: summary.receipts,
        new_local_works: summary.newLocalWorks,
        moved_listings: summary.movedListings,
        refused_merges: summary.refused.length,
      },
    });
    return summary;
  });
}
