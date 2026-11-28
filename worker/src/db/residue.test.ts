import { describe, expect, it } from "vitest";

import type { QueryRow, QueryRunner, TransactionRunner } from "./client";
import {
  deriveResidueGroups,
  groupResidue,
  planResidueChanges,
  RESIDUE_ENGINE,
  type ListingAssertion,
  type VetoEvidence,
} from "./residue";
import { identityEventRecord } from "./receipts";

const A = 1n;
const B = 2n;
const C = 3n;
const D = 4n;

const same = (id: bigint, l: bigint, r: bigint, level: "work" | "edition" = "work"): ListingAssertion => ({
  id, leftId: l, rightId: r, relation: "same", level,
});
const notSame = (id: bigint, l: bigint, r: bigint, level: "work" | "edition" = "work"): ListingAssertion => ({
  id, leftId: l, rightId: r, relation: "not_same", level,
});

function shuffled<T>(xs: T[], seed: number): T[] {
  const out = [...xs];
  let s = seed;
  for (let i = out.length - 1; i > 0; i -= 1) {
    s = (s * 1103515245 + 12345) % 2147483648;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const str = (groups: bigint[][]): string =>
  groups.map((g) => g.join(",")).join(" | ");

describe("groupResidue (pure core)", () => {
  it("never yields {A,B,C} from the chain A~B~C with A⊥C, in any edge order", () => {
    for (const [first, second] of [[10n, 11n], [11n, 10n]]) {
      const res = groupResidue({
        listings: [A, B, C],
        assertions: [same(first, A, B), same(second, B, C), notSame(12n, A, C)],
        vetoes: [],
      });
      expect(res.groups.some((g) => g.length === 3)).toBe(false);
      for (const g of res.groups) {
        expect(g.includes(A) && g.includes(C)).toBe(false);
      }
      expect(res.refused).toHaveLength(1);
      expect(res.refused[0].reason).toBe("cannot_link_across_groups");
      expect(res.refused[0].blocking[0].pair).toEqual([A, C]);
    }
  });

  it("the earlier 'same' wins; the later conflicting one is refused with its reason", () => {
    const res = groupResidue({
      listings: [A, B, C],
      assertions: [same(10n, A, B), same(11n, B, C), notSame(5n, A, C)],
      vetoes: [],
    });
    expect(str(res.groups)).toBe("1,2 | 3");
    expect(res.refused[0].assertionIds).toEqual([11n]);
    expect(res.refused[0].blocking[0].source).toEqual({ kind: "assertion", ids: [5n] });
  });

  it("a hard WORK veto in listing↔listing evidence is a group-level cannot-link", () => {
    const veto: VetoEvidence = {
      id: 900n, listingId: C, candidateListingId: A,
      workVeto: ["companion_vs_parent"], editionVeto: [],
    };
    const res = groupResidue({
      listings: [A, B, C],
      assertions: [same(10n, A, B), same(11n, B, C)],
      vetoes: [veto],
    });
    expect(str(res.groups)).toBe("1,2 | 3");
    expect(res.refused[0].blocking[0].source).toEqual({
      kind: "work_veto", ids: [900n], vetoes: ["companion_vs_parent"], editionVetoes: [],
    });
  });

  it("a veto row with both work and edition vetoes keeps the edition part on the cannot-link", () => {
    const res = groupResidue({
      listings: [A, B, C],
      assertions: [same(10n, A, B), same(11n, B, C)],
      vetoes: [{
        id: 902n, listingId: A, candidateListingId: C,
        workVeto: ["author_conflict"], editionVeto: ["language_disjoint"],
      }],
    });
    expect(str(res.groups)).toBe("1,2 | 3");
    expect(res.editionOnlyVetoes).toEqual([]);
    expect(res.refused[0].blocking[0].source).toEqual({
      kind: "work_veto", ids: [902n], vetoes: ["author_conflict"],
      editionVetoes: ["language_disjoint"],
    });
  });

  it("two veto sets: edition-only vetoes and edition-level not_same do not separate works", () => {
    const res = groupResidue({
      listings: [A, B],
      assertions: [notSame(9n, A, B, "edition"), same(10n, A, B)],
      vetoes: [{ id: 901n, listingId: A, candidateListingId: B, workVeto: [], editionVeto: ["language_disjoint"] }],
    });
    expect(str(res.groups)).toBe("1,2");
    expect(res.editionOnlyVetoes).toEqual([901n]);
    expect(res.ignored).toContainEqual({ id: 9n, reason: "edition_level_not_same" });
  });

  it("an edition-level 'same' implies same work and groups", () => {
    const res = groupResidue({ listings: [A, B], assertions: [same(1n, A, B, "edition")], vetoes: [] });
    expect(str(res.groups)).toBe("1,2");
  });

  it("singletons rest by decision: no assertion, no group", () => {
    const res = groupResidue({ listings: [C, A, B], assertions: [], vetoes: [] });
    expect(str(res.groups)).toBe("1 | 2 | 3");
  });

  it("latest decision per pair wins; earlier ones are reported superseded", () => {
    const res = groupResidue({
      listings: [A, B],
      assertions: [same(1n, A, B), notSame(2n, B, A)],
      vetoes: [],
    });
    expect(str(res.groups)).toBe("1 | 2");
    expect(res.ignored).toContainEqual({ id: 1n, reason: "superseded" });
    const back = groupResidue({
      listings: [A, B],
      assertions: [same(1n, A, B), notSame(2n, B, A), same(3n, A, B)],
      vetoes: [],
    });
    expect(str(back.groups)).toBe("1,2");
  });

  it("endpoints outside the residue are ignored, never applied", () => {
    const res = groupResidue({ listings: [A, B], assertions: [same(1n, A, 77n)], vetoes: [] });
    expect(str(res.groups)).toBe("1 | 2");
    expect(res.ignored).toEqual([{ id: 1n, reason: "endpoint_not_residue" }]);
  });

  it("is order-independent: shuffled inputs give identical results", () => {
    const listings = [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n];
    const assertions = [
      same(1n, 1n, 2n), same(2n, 2n, 3n), notSame(3n, 1n, 3n),
      same(4n, 4n, 5n), same(5n, 5n, 6n), same(6n, 3n, 4n),
      notSame(7n, 6n, 2n), same(8n, 7n, 8n), same(9n, 8n, 1n),
    ];
    const vetoes: VetoEvidence[] = [
      { id: 50n, listingId: 7n, candidateListingId: 4n, workVeto: ["author_conflict"], editionVeto: [] },
    ];
    const base = groupResidue({ listings, assertions, vetoes });
    for (let seed = 1; seed <= 25; seed += 1) {
      const res = groupResidue({
        listings: shuffled(listings, seed),
        assertions: shuffled(assertions, seed + 100),
        vetoes: shuffled(vetoes, seed),
      });
      expect(str(res.groups)).toBe(str(base.groups));
      expect(res.refused.map((r) => r.pair.join("-"))).toEqual(
        base.refused.map((r) => r.pair.join("-")),
      );
    }
    // No group ever holds a cannot-link pair.
    for (const c of base.cannotLinks) {
      for (const g of base.groups) {
        expect(g.includes(c.pair[0]) && g.includes(c.pair[1])).toBe(false);
      }
    }
  });

  it("randomised: no output group ever contains a cannot-link pair", () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      let s = seed;
      const rnd = (n: number): number => {
        s = (s * 1103515245 + 12345) % 2147483648;
        return s % n;
      };
      const listings = Array.from({ length: 8 }, (_, i) => BigInt(i + 1));
      const assertions: ListingAssertion[] = [];
      for (let i = 0; i < 14; i += 1) {
        const l = BigInt(rnd(8) + 1);
        let r = BigInt(rnd(8) + 1);
        if (r === l) r = (l % 8n) + 1n;
        assertions.push(rnd(3) === 0 ? notSame(BigInt(i + 1), l, r) : same(BigInt(i + 1), l, r));
      }
      const res = groupResidue({ listings, assertions, vetoes: [] });
      for (const c of res.cannotLinks) {
        for (const g of res.groups) {
          expect(g.includes(c.pair[0]) && g.includes(c.pair[1])).toBe(false);
        }
      }
      expect(res.groups.flat().length).toBe(8);
    }
  });
});

describe("planResidueChanges (pure planner)", () => {
  it("leaves matching groups unchanged", () => {
    const plan = planResidueChanges(new Map([[A, 10n], [B, 10n], [C, 11n]]), [[A, B], [C]]);
    expect(plan.every((p) => !p.changed)).toBe(true);
  });

  it("a merge keeps the larger host and is one group_merge", () => {
    const plan = planResidueChanges(new Map([[A, 10n], [B, 10n], [C, 11n]]), [[A, B, C]]);
    expect(plan).toHaveLength(1);
    expect(plan[0].hostLocalWorkId).toBe(10n);
    expect(plan[0].eventType).toBe("group_merge");
    expect(plan[0].moves).toEqual([{ listingId: C, fromLocalWorkId: 11n }]);
  });

  it("a split keeps one fragment on the host and mints a new local work for the other", () => {
    const plan = planResidueChanges(new Map([[A, 10n], [B, 10n], [C, 10n]]), [[A, B], [C]]);
    expect(plan[0]).toMatchObject({ hostLocalWorkId: 10n, changed: true, eventType: "group_split" });
    expect(plan[1]).toMatchObject({ hostLocalWorkId: null, changed: true, eventType: "group_split" });
  });
});

// ---------------------------------------------------------------------------
// Stateful fake for deriveResidueGroups: applies the module's writes to
// its own state, so a second run reads what the first run wrote.
// ---------------------------------------------------------------------------

interface Link { edition: bigint | null; work: bigint | null; local: bigint | null; status: string }
interface Fake {
  links: Map<bigint, Link>;
  localWorks: Map<bigint, string>; // id -> created_from
  assertions: { id: bigint; lk: string; li: bigint; rk: string; ri: bigint; relation: string; level: string }[];
  evidence: { id: bigint; listing: bigint; candListing: bigint | null; bands: Record<string, unknown> }[];
  events: Record<string, unknown>[];
  writes: string[];
  nextLocal: bigint;
  runs: number;
}

function makeFake(init: Partial<Fake>): { state: Fake; run: QueryRunner; begin: TransactionRunner } {
  const state: Fake = {
    links: new Map(),
    localWorks: new Map(),
    assertions: [],
    evidence: [],
    events: [],
    writes: [],
    nextLocal: 500n,
    runs: 0,
    ...init,
  };
  const run: QueryRunner = async (text, values) => {
    if (/^\s*(INSERT|UPDATE|DELETE)/i.test(text)) state.writes.push(text.trim().split(/\s+/).slice(0, 3).join(" "));
    if (text.includes("FROM public.listing_links ll")) {
      expect(text).toContain("ll.status IN ('automatic', 'confirmed')");
      return [...state.links.entries()]
        .filter(([, l]) =>
          l.local !== null && l.edition === null && l.work === null &&
          (l.status === "automatic" || l.status === "confirmed") &&
          state.localWorks.get(l.local) === "residue")
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([id, l]) => ({ listing_id: id, local_work_id: l.local, title: `T${id}`, author: "X" })) as QueryRow[];
    }
    if (text.includes("left_kind = 'local_work' OR right_kind = 'local_work'")) {
      return state.assertions
        .filter((a) => a.lk === "local_work" || a.rk === "local_work")
        .map((a) => ({ left_kind: a.lk, left_id: a.li, right_kind: a.rk, right_id: a.ri })) as QueryRow[];
    }
    if (text.includes("left_kind = 'listing' AND right_kind = 'listing'")) {
      return state.assertions
        .filter((a) => a.lk === "listing" && a.rk === "listing")
        .map((a) => ({ id: a.id, left_id: a.li, right_id: a.ri, relation: a.relation, level: a.level })) as QueryRow[];
    }
    if (text.includes("FROM public.evidence")) {
      let rowsOut = state.evidence.filter((e) => e.candListing !== null);
      // NEWEST_LISTING_PAIR_SQL (item 42): the newest row per unordered
      // pair only, honoured only when the SQL asks for it.
      if (text.includes("DISTINCT ON (least(listing_id, candidate_listing_id)")) {
        const newest = new Map<string, (typeof rowsOut)[number]>();
        for (const e of rowsOut) {
          const pair = [e.listing, e.candListing as bigint].sort((x, y) => (x < y ? -1 : 1)).join("|");
          const prev = newest.get(pair);
          if (prev === undefined || e.id > prev.id) newest.set(pair, e);
        }
        rowsOut = [...newest.values()].sort((x, y) => (x.id < y.id ? -1 : 1));
      }
      return rowsOut.map((e) => ({ id: e.id, listing_id: e.listing, candidate_listing_id: e.candListing, bands: e.bands })) as QueryRow[];
    }
    if (text.includes("INSERT INTO ai_runs")) {
      state.runs += 1;
      return [{ id: state.runs }] as QueryRow[];
    }
    if (text.includes("UPDATE ai_runs")) return [{ id: values[6] }] as QueryRow[];
    if (text.includes("INSERT INTO public.local_works")) {
      const id = state.nextLocal;
      state.nextLocal += 1n;
      state.localWorks.set(id, "residue");
      return [{ id }] as QueryRow[];
    }
    if (text.includes("INSERT INTO public.works")) return [];
    if (text.includes("UPDATE public.listing_links")) {
      const [host, , listing, from] = values as bigint[];
      const l = state.links.get(listing);
      if (!l || l.local !== from) return [];
      l.local = host;
      return [{ listing_id: listing }] as QueryRow[];
    }
    if (text.includes("INSERT INTO public.identity_events")) {
      state.events.push(identityEventRecord(text, values));
      return [];
    }
    throw new Error(`unexpected SQL: ${text}`);
  };
  const begin: TransactionRunner = async (fn) => fn(run);
  return { state, run, begin };
}

const residueLink = (local: bigint): Link => ({ edition: null, work: null, local, status: "automatic" });
const listingAssertion = (id: bigint, l: bigint, r: bigint, relation: string, level = "work") => ({
  id, lk: "listing", li: l, rk: "listing", ri: r, relation, level,
});

describe("deriveResidueGroups (derivation + receipts)", () => {
  function chainFake() {
    return makeFake({
      links: new Map([
        [A, residueLink(10n)], [B, residueLink(11n)], [C, residueLink(12n)],
        // a CONFIRMED reference link that must never be touched
        [D, { edition: 70n, work: 71n, local: null, status: "confirmed" }],
      ]),
      localWorks: new Map([[10n, "residue"], [11n, "residue"], [12n, "residue"]]),
      assertions: [
        listingAssertion(1n, A, B, "same"),
        listingAssertion(2n, B, C, "same"),
        listingAssertion(3n, A, C, "not_same"),
        listingAssertion(4n, A, D, "same"), // ref-linked endpoint: ignored
      ],
    });
  }

  it("applies the chain without ever forming {A,B,C}; one receipt per changed group", async () => {
    const { state, run, begin } = chainFake();
    const summary = await deriveResidueGroups({ run, begin });
    expect(summary.changedGroups).toBe(1);
    expect(summary.receipts).toBe(1);
    expect(state.links.get(A)?.local).toBe(state.links.get(B)?.local);
    expect(state.links.get(C)?.local).not.toBe(state.links.get(A)?.local);
    expect(summary.refused).toHaveLength(1);
    expect(summary.ignored).toContainEqual({ id: 4n, reason: "endpoint_not_residue" });

    expect(state.events).toHaveLength(1);
    // listing_id is written as NULL: a group receipt.
    const ev = state.events[0];
    expect("listing_id" in ev && ev["listing_id"] === null).toBe(true);
    expect("model_version_id" in ev && ev["model_version_id"] === null).toBe(true);
    // Same columns as the pre-H3 inline INSERT.
    expect(Object.keys(ev)).toEqual([
      "listing_id", "local_work_id", "event_type", "actor", "from_state", "to_state",
      "evidence_ids", "manifest", "model_version_id",
    ]);
    const host = ev["local_work_id"];
    const type = ev["event_type"];
    const actor = ev["actor"];
    const from = ev["from_state"];
    const to = ev["to_state"];
    const evidenceIds = ev["evidence_ids"];
    const manifest = ev["manifest"] as Record<string, unknown>;
    expect(host).toBe(10n);
    expect(type).toBe("group_merge");
    expect(actor).toBe(RESIDUE_ENGINE);
    expect(from).toEqual({
      groups: [
        { local_work_id: "10", listing_ids: ["1"] },
        { local_work_id: "11", listing_ids: ["2"] },
      ],
    });
    expect(to).toMatchObject({ local_work_id: "10", listing_ids: ["1", "2"] });
    expect(evidenceIds).toEqual([]);
    expect(manifest["same_assertion_ids"]).toEqual(["1"]);
    expect(manifest["refused_merges"]).toEqual([
      {
        listing_ids: ["2", "3"],
        assertion_ids: ["2"],
        reason: "cannot_link_across_groups",
        blocking: [{ listing_ids: ["1", "3"], source: "assertion", ids: ["3"] }],
      },
    ]);
  });

  it("never writes an assertion and never touches the confirmed reference link", async () => {
    const { state, run, begin } = chainFake();
    await deriveResidueGroups({ run, begin });
    expect(state.writes.some((w) => /assertions|evidence/.test(w))).toBe(false);
    expect(state.links.get(D)).toEqual({ edition: 70n, work: 71n, local: null, status: "confirmed" });
  });

  it("is idempotent: a re-run with no new input writes nothing (no ai_runs row either)", async () => {
    const { state, run, begin } = chainFake();
    await deriveResidueGroups({ run, begin });
    const writesAfterFirst = state.writes.length;
    const second = await deriveResidueGroups({ run, begin });
    expect(second.changedGroups).toBe(0);
    expect(second.runId).toBeNull();
    expect(state.writes.length).toBe(writesAfterFirst);
  });

  it("a new not_same splits a standing group onto a new local work with a group_split receipt", async () => {
    const { state, run, begin } = makeFake({
      links: new Map([[A, residueLink(10n)], [B, residueLink(10n)], [C, residueLink(10n)]]),
      localWorks: new Map([[10n, "residue"]]),
      assertions: [
        listingAssertion(1n, A, B, "same"),
        listingAssertion(2n, B, C, "same"),
      ],
    });
    expect((await deriveResidueGroups({ run, begin })).changedGroups).toBe(0);
    state.assertions.push(listingAssertion(3n, C, A, "not_same"));
    const s = await deriveResidueGroups({ run, begin });
    expect(s.changedGroups).toBe(2);
    expect(s.newLocalWorks).toBe(1);
    expect(state.links.get(A)?.local).toBe(10n);
    expect(state.links.get(B)?.local).toBe(10n);
    expect(state.links.get(C)?.local).toBe(500n);
    expect(state.events.map((e) => e["event_type"])).toEqual(["group_split", "group_split"]);
    // and the next run is quiet
    const writes = state.writes.length;
    expect((await deriveResidueGroups({ run, begin })).changedGroups).toBe(0);
    expect(state.writes.length).toBe(writes);
  });

  it("a hard work veto in evidence lands in the receipt's evidence_ids", async () => {
    const { state, run, begin } = makeFake({
      links: new Map([[A, residueLink(10n)], [B, residueLink(11n)], [C, residueLink(12n)]]),
      localWorks: new Map([[10n, "residue"], [11n, "residue"], [12n, "residue"]]),
      assertions: [listingAssertion(1n, A, B, "same"), listingAssertion(2n, B, C, "same")],
      evidence: [{ id: 900n, listing: A, candListing: C, bands: { work_veto: ["author_conflict"], edition_veto: [] } }],
    });
    await deriveResidueGroups({ run, begin });
    expect(state.links.get(C)?.local).toBe(12n);
    expect(state.events).toHaveLength(1);
    expect(state.events[0]["evidence_ids"]).toEqual([900n]);
  });

  it("item 42: only a pair's newest evidence row binds — a superseded veto is no cannot-link", async () => {
    const { state, run, begin } = makeFake({
      links: new Map([[A, residueLink(10n)], [B, residueLink(11n)], [C, residueLink(12n)]]),
      localWorks: new Map([[10n, "residue"], [11n, "residue"], [12n, "residue"]]),
      assertions: [listingAssertion(1n, A, B, "same"), listingAssertion(2n, B, C, "same")],
      evidence: [
        { id: 900n, listing: A, candListing: C, bands: { work_veto: ["author_conflict"], edition_veto: [] } },
        // Re-scored after a correction, from the other side: no veto.
        { id: 901n, listing: C, candListing: A, bands: { work_veto: [], edition_veto: [] } },
      ],
    });
    await deriveResidueGroups({ run, begin });
    expect(state.links.get(A)?.local).toBe(state.links.get(C)?.local);
    expect(state.links.get(B)?.local).toBe(state.links.get(C)?.local);
  });

  it("item 42: a newer veto binds over an older clean row of the same pair", async () => {
    const { state, run, begin } = makeFake({
      links: new Map([[A, residueLink(10n)], [B, residueLink(11n)], [C, residueLink(12n)]]),
      localWorks: new Map([[10n, "residue"], [11n, "residue"], [12n, "residue"]]),
      assertions: [listingAssertion(1n, A, B, "same"), listingAssertion(2n, B, C, "same")],
      evidence: [
        { id: 900n, listing: A, candListing: C, bands: { work_veto: [], edition_veto: [] } },
        { id: 901n, listing: A, candListing: C, bands: { work_veto: ["author_conflict"], edition_veto: [] } },
      ],
    });
    await deriveResidueGroups({ run, begin });
    expect(state.links.get(C)?.local).toBe(12n);
    expect(state.events[0]["evidence_ids"]).toEqual([901n]);
  });

  it("pinned groups (named by a local_work assertion) are skipped, never moved", async () => {
    const { state, run, begin } = makeFake({
      links: new Map([[A, residueLink(10n)], [B, residueLink(10n)], [C, residueLink(12n)]]),
      localWorks: new Map([[10n, "residue"], [12n, "residue"]]),
      assertions: [
        { id: 1n, lk: "listing", li: A, rk: "local_work", ri: 10n, relation: "same", level: "work" },
        listingAssertion(2n, B, C, "same"),
      ],
    });
    const s = await deriveResidueGroups({ run, begin });
    expect(s.skippedPinnedListings).toEqual([A, B]);
    expect(s.changedGroups).toBe(0);
    expect(state.events).toHaveLength(0);
    expect(s.ignored).toContainEqual({ id: 2n, reason: "endpoint_not_residue" });
  });

  it("demo_split local works and proposed links are outside the residue", async () => {
    const { state, run, begin } = makeFake({
      links: new Map([
        [A, residueLink(10n)],
        [B, residueLink(20n)],
        [C, { edition: null, work: null, local: 12n, status: "proposed" }],
      ]),
      localWorks: new Map([[10n, "residue"], [20n, "demo_split"], [12n, "residue"]]),
      assertions: [listingAssertion(1n, A, B, "same"), listingAssertion(2n, A, C, "same")],
    });
    const s = await deriveResidueGroups({ run, begin });
    expect(s.population).toBe(1);
    expect(s.changedGroups).toBe(0);
    expect(state.links.get(B)?.local).toBe(20n);
  });
});
