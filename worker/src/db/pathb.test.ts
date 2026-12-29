import { describe, expect, it } from "vitest";

import type { QueryRow, QueryRunner, QueryValue, TransactionRunner } from "./client";
import {
  assertIdentity,
  authorVerdict,
  chineseNumeralToInt,
  extractEditionStatementLite,
  extractPartLite,
  hasAbridgedMarker,
  hasCompanionMarker,
  LISTING_BANDS_RECIPE,
  loadPathBModel,
  rankCandidates,
  rederiveListing,
  rescoreResiduePairs,
  resolveListingPathB,
  type Bands,
  type PathBDeps,
} from "./pathb";
import { identityEventRecord } from "./receipts";
import {
  capShortlist,
  pickDiscriminatingQuestion,
  type ShortlistEdition,
} from "../identity/shortlist";

// ---------------------------------------------------------------------------
// Stateful fake DB in the identity.test.ts style. It models just the
// tables Path B touches, and its pathb_bands stub bands by the same
// thresholds the SQL function uses (the SQL itself is proven against
// real Postgres by scripts/pathb-online/run_gate.sh).
// ---------------------------------------------------------------------------

const WEIGHTS = {
  identifier: { agree: 3, disjoint: -3, missing: 0 },
  title: { high: 10, mid: 5, low: 1, none: 0, missing: 0 },
  author: { agree: 5, alias: 4, partial: 2, conflict: 0, missing: 0 },
  year: { exact: 1, near: 0, far: 0, distant: 0, missing: 0 },
  publisher: { agree: 1, disagree: 0, missing: 0 },
  language: { same: 1, overlap: 0, disjoint: 0, missing: 0 },
  pages: { exact: 1, near: 0, far: 0, missing: 0 },
};

interface FakeCandidate {
  edition_id: bigint;
  work_id: bigint;
  edition_title: string;
  work_title: string;
  author_display: string;
  isbn13: string | null;
  publisher: string | null;
  publish_year: number | null;
  language: string | null;
  page_count: number | null;
  title_trgm: number;
}

const CANDIDATES: FakeCandidate[] = [
  {
    edition_id: 11n,
    work_id: 21n,
    edition_title: "Effective Java",
    work_title: "Effective Java",
    author_display: "Joshua Bloch",
    isbn13: "9780134685991",
    publisher: "Addison-Wesley",
    publish_year: 2018,
    language: "eng",
    page_count: 412,
    title_trgm: 0.95,
  },
  {
    edition_id: 12n,
    work_id: 22n,
    edition_title: "Effective Java — Study Guide",
    work_title: "Effective Java — Study Guide",
    author_display: "Joshua Bloch",
    isbn13: null,
    publisher: "Addison-Wesley",
    publish_year: 2019,
    language: "eng",
    page_count: 200,
    title_trgm: 0.9,
  },
];

interface FakeEvidence {
  id: bigint;
  listing_id: bigint;
  candidate_edition_id: bigint;
  candidate_listing_id?: bigint;
  bands: Bands;
  outcome: string;
}

interface FakeAssertion {
  id: bigint;
  left_id: bigint;
  right_kind: string;
  right_id: bigint;
  relation: string;
  level: string;
}

class FakeDb {
  calls: { text: string; values: QueryValue[] }[] = [];
  evidence: FakeEvidence[] = [];
  assertions: FakeAssertion[] = [];
  events: { values: QueryValue[] }[] = [];
  link: {
    edition_ref_id: bigint | null;
    work_ref_id: bigint | null;
    local_work_id: bigint | null;
    status: string | null;
  } | null = null;
  facetIsbn13: string | null = null;
  /** Item 11: whether the resolving listing has no reference link, and
   * the other non-reference listings its residue blocking returns. */
  residueEligible = false;
  residueCandidates: QueryRow[] = [];
  /** loadListingForPathB rows beyond the candidates (keyed by listing_id). */
  listings: QueryRow[] = [];
  /** aliasAuthorNames rows by normalised author key. */
  aliasesFor: Record<string, QueryRow[]> = {};
  upperThreshold: number | null = null;
  omitUpperKey = false;
  private nextId = 100n;

  run: QueryRunner = async (text, values) => {
    this.calls.push({ text, values });
    const rows = (v: unknown): QueryRow[] => v as QueryRow[];
    if (text.includes("FROM public.model_versions WHERE name")) {
      return rows([
        {
          id: 5n,
          weights: WEIGHTS,
          thresholds: this.omitUpperKey
            ? { lower: -1 }
            : { upper: this.upperThreshold, lower: -1 },
        },
      ]);
    }
    if (text.includes("SELECT id FROM public.model_versions")) {
      return rows([{ id: 5n }]);
    }
    if (text.includes("FROM public.ref_editions e")) {
      return rows(CANDIDATES);
    }
    if (text.includes("FROM public.ref_author_aliases")) {
      if (text.includes("ra.name AS author_name")) {
        return rows(this.aliasesFor[values[0] as string] ?? []);
      }
      return rows([]);
    }
    if (text.includes("FROM public.pathb_bands")) {
      const v = values as unknown[];
      const trgm = v[1] as number | null;
      const titleBand =
        trgm === null ? "missing" : trgm >= 0.85 ? "high" : trgm >= 0.65 ? "mid" : trgm >= 0.4 ? "low" : "none";
      const yearA = v[4] as number | null;
      const yearB = v[5] as number | null;
      const yearBand =
        yearA === null || yearB === null
          ? "missing"
          : Math.abs(yearA - yearB) <= 1
            ? "exact"
            : "far";
      const workVeto: string[] = [];
      if (v[13] !== v[14]) workVeto.push("companion_vs_parent");
      if (v[15] !== v[16]) workVeto.push("abridgement_mismatch");
      if (v[3] === "conflict") workVeto.push("author_conflict");
      return rows([
        {
          identifier_band: v[0],
          title_band: titleBand,
          author_band: v[3],
          year_band: yearBand,
          publisher_band:
            v[6] === null || v[7] === null ? "missing" : v[6] === v[7] ? "agree" : "disagree",
          language_band: v[8],
          pages_band: "missing",
          work_veto: workVeto,
          edition_veto: [],
        },
      ]);
    }
    if (text.includes("SELECT 1 AS ok")) {
      return rows(this.residueEligible ? [{ ok: 1 }] : []);
    }
    if (text.includes("FROM public.books b") && text.includes("WHERE b.id = $1")) {
      return rows(
        [...this.listings, ...this.residueCandidates].filter((r) => r["listing_id"] === values[0]).slice(0, 1),
      );
    }
    if (text.includes("FROM public.books b") && text.includes("LEFT JOIN public.listing_facets f")) {
      return rows(this.residueCandidates);
    }
    if (text.includes("unnest($2::text[])")) {
      const [key, keys] = values as [string, string[]];
      return rows(keys.map((k) => ({ s: k === key ? 1 : 0.5 })));
    }
    if (text.includes("SELECT left_id, right_id FROM public.assertions")) {
      return rows(
        this.assertions
          .filter((a) => a.right_kind === "listing" && a.relation === "not_same")
          .map((a) => ({ left_id: a.left_id, right_id: a.right_id })),
      );
    }
    if (
      text.includes("FROM public.evidence") &&
      text.includes("candidate_listing_id IS NOT NULL") &&
      text.includes("(listing_id = $1 OR candidate_listing_id = $1)") &&
      !text.includes("DISTINCT ON")
    ) {
      // Every pair row involving $1 (no newest-row reduction), so a
      // reader that skips NEWEST_LISTING_PAIR_SQL sees all history.
      return rows(
        this.evidence
          .filter((e) => e.candidate_listing_id !== undefined)
          .filter((e) => e.listing_id === values[0] || e.candidate_listing_id === values[0])
          .map((e) => ({ id: e.id, listing_id: e.listing_id, candidate_listing_id: e.candidate_listing_id, bands: e.bands })),
      );
    }
    if (text.includes("DISTINCT ON (least(listing_id, candidate_listing_id)")) {
      // NEWEST_LISTING_PAIR_SQL: newest row per unordered pair.
      const newest = new Map<string, FakeEvidence>();
      for (const e of this.evidence) {
        if (e.candidate_listing_id === undefined) continue;
        const [lo, hi] = [e.listing_id, e.candidate_listing_id].sort((x, y) => (x < y ? -1 : 1));
        const k = `${lo}|${hi}`;
        const prev = newest.get(k);
        if (prev === undefined || e.id > prev.id) newest.set(k, e);
      }
      let out = [...newest.values()].sort((x, y) => (x.id < y.id ? -1 : 1));
      if (text.includes("n.listing_id = $1 OR n.candidate_listing_id = $1")) {
        out = out.filter((e) => e.listing_id === values[0] || e.candidate_listing_id === values[0]);
      } else if (text.includes("bands_recipe")) {
        const [all, recipe, limit, only] = values as [boolean, string, number | null, bigint | null];
        out = out.filter((e) => all || (e.bands.bands_recipe ?? "") !== recipe);
        if (only !== null && only !== undefined) {
          out = out.filter((e) => e.listing_id === only || e.candidate_listing_id === only);
        }
        if (limit !== null) out = out.slice(0, limit);
      }
      return rows(
        out.map((e) => ({
          id: e.id,
          listing_id: e.listing_id,
          candidate_listing_id: e.candidate_listing_id,
          bands: e.bands,
          outcome: e.outcome,
        })),
      );
    }
    if (text.includes("INSERT INTO public.evidence") && text.includes("candidate_listing_id")) {
      // Identity ids only grow: never below a fixture row's id.
      for (const e of this.evidence) if (e.id >= this.nextId) this.nextId = e.id + 1n;
      const id = this.nextId++;
      this.evidence.push({
        id,
        listing_id: values[0] as bigint,
        candidate_edition_id: 0n,
        candidate_listing_id: values[1] as bigint,
        bands: values[2] as unknown as Bands,
        outcome: values[6] as string,
      });
      return rows([{ id }]);
    }
    if (text.includes("SELECT right_kind, right_id, relation FROM public.assertions")) {
      return rows(
        this.assertions
          .filter((a) => a.left_id === values[0])
          .map((a) => ({
            right_kind: a.right_kind,
            right_id: a.right_id,
            relation: a.relation,
          })),
      );
    }
    if (text.includes("SELECT id, right_kind, right_id, relation, level FROM public.assertions")) {
      return rows(
        this.assertions
          .filter((a) => a.left_id === values[0])
          .map((a) => ({
            id: a.id,
            right_kind: a.right_kind,
            right_id: a.right_id,
            relation: a.relation,
            level: a.level,
          })),
      );
    }
    if (text.includes("INSERT INTO public.assertions")) {
      const id = this.nextId++;
      this.assertions.push({
        id,
        left_id: values[0] as bigint,
        right_kind: values[1] as string,
        right_id: values[2] as bigint,
        relation: values[3] as string,
        level: values[4] as string,
      });
      return rows([{ id }]);
    }
    if (text.includes("SELECT candidate_edition_id, bands FROM public.evidence")) {
      return rows(
        this.evidence
          .filter((e) => e.listing_id === values[0] && e.candidate_listing_id === undefined)
          .map((e) => ({ candidate_edition_id: e.candidate_edition_id, bands: e.bands })),
      );
    }
    if (text.includes("INSERT INTO public.evidence")) {
      const id = this.nextId++;
      this.evidence.push({
        id,
        listing_id: values[0] as bigint,
        candidate_edition_id: values[1] as bigint,
        bands: values[2] as unknown as Bands,
        outcome: values[6] as string,
      });
      return rows([{ id }]);
    }
    if (text.includes("FROM public.evidence ev")) {
      return rows(
        this.evidence
          .filter((e) => e.listing_id === values[0] && e.outcome === "proposed")
          .map((e) => ({
            id: e.id,
            edition_id: e.candidate_edition_id,
            work_id:
              CANDIDATES.find((c) => c.edition_id === e.candidate_edition_id)
                ?.work_id ?? null,
          })),
      );
    }
    if (text.includes("UPDATE public.evidence SET outcome")) {
      const ev = this.evidence.find((e) => e.id === values[0]);
      if (ev) ev.outcome = "rejected";
      return rows([]);
    }
    if (text.includes("SELECT id FROM public.evidence WHERE listing_id")) {
      return rows(
        this.evidence
          .filter((e) => e.listing_id === values[0])
          .map((e) => ({ id: e.id })),
      );
    }
    if (text.includes("SELECT created_from FROM public.local_works")) {
      return rows([{ created_from: "residue" }]);
    }
    if (text.includes("FROM public.listing_links WHERE") && !text.includes("DELETE")) {
      return rows(this.link ? [this.link] : []);
    }
    if (text.includes("INSERT INTO public.listing_links")) {
      this.link = {
        edition_ref_id: values[1] as bigint | null,
        work_ref_id: values[2] as bigint | null,
        local_work_id: values[3] as bigint | null,
        status: "confirmed",
      };
      return rows([]);
    }
    if (text.includes("DELETE FROM public.listing_links")) {
      this.link = null;
      return rows([]);
    }
    if (text.includes("INSERT INTO public.identity_events")) {
      this.events.push({ values });
      return rows([]);
    }
    if (text.includes("SELECT work_ref_id, isbn13 FROM public.ref_editions WHERE id")) {
      const c = CANDIDATES.find((x) => x.edition_id === values[0]);
      return rows(c ? [{ work_ref_id: c.work_id, isbn13: c.isbn13 }] : []);
    }
    if (text.includes("SELECT isbn13 FROM public.ref_editions WHERE work_ref_id")) {
      const c = CANDIDATES.find((x) => x.work_id === values[0] && x.isbn13 !== null);
      return rows(c ? [{ isbn13: c.isbn13 }] : []);
    }
    if (text.includes("INSERT INTO public.listing_facets")) {
      this.facetIsbn13 = values[1] as string;
      return rows([]);
    }
    if (text.includes("INSERT INTO ai_runs")) return rows([{ id: 42 }]);
    if (text.includes("UPDATE ai_runs")) return rows([{ id: 42 }]);
    return rows([]);
  };

  begin: TransactionRunner = async (fn) => fn(this.run);

  deps(enabled = true): PathBDeps {
    return { run: this.run, begin: this.begin, enabled };
  }

  callsTo(needle: string) {
    return this.calls.filter((c) => c.text.includes(needle));
  }
}

// Direct unit tests for the facet-lite extractors (Lily round 1:
// previously the stub dropped part/statement outputs, so TS↔Python
// divergences were unobservable). Every expectation below was first
// produced by running scripts/catalogue/facets.py's extract_part /
// extract_edition_statement on the same input in the data venv.
describe("extractPartLite — Python facets.extract_part parity", () => {
  it.each([
    ["Vol 2", null], // VOLUME_RE gate: period-less "Vol" never fires
    ["Vol. 2", "vol:2"],
    ["Volume 3", "vol:3"],
    ["Part II", "vol:2"], // roman numerals on the part branch
    ["Part 2", "vol:2"],
    ["第１２册", "vol:12"], // full-width digits, NFKC-folded
    ["第十二册", "vol:12"], // Chinese numerals
    ["第3卷", "vol:3"],
    ["Vol. II", "marker"], // vol branch reads digits only
    ["上册", "pos:upper"],
    ["中卷", "pos:middle"],
    ["下篇", "pos:lower"],
    ["Effective Java", null],
    ["", null],
    [null, null],
  ])("extractPartLite(%j) = %j", (title, expected) => {
    expect(extractPartLite(title as string | null)).toBe(expected);
  });
});

describe("extractEditionStatementLite — Python parity", () => {
  it.each([
    ["第3版", "ed:3"],
    ["第三版", "ed:3"],
    ["3rd edition", "ed:3"],
    ["Revised Edition", "ed:revised"],
    ["Effective Java", null],
    // F1 regression (polish round): Python's single _EDITION_NUM_RE
    // search is leftmost across all forms; the old TS tried 第X版
    // globally first and returned ed:2 for the first case below.
    ["Edition 3 第2版", "ed:3"],
    ["第2版 Edition 3", "ed:2"],
  ])("extractEditionStatementLite(%j) = %j", (title, expected) => {
    expect(extractEditionStatementLite(title)).toBe(expected);
  });
});

// PR 7 parity probes: every expectation below was produced FIRST
// by running scripts/catalogue/facets.py on the same input in the
// data venv (the PR 5 discipline). The traditional-script cases are
// the point: before PR 7 the TS lite extractors had no OpenCC, so
// 修訂版/增訂版 returned null here while Python returned
// ed:revised/ed:expanded (the one sanctioned divergence, PR 5
// polish round), and 上冊/導讀 could not pass the simplified-only
// gates on EITHER side (Python's gates were raw-text too — PR 7
// fixed both sides to gate on the normalised text).
describe("PR 7 OpenCC parity — traditional-script probes", () => {
  it.each([
    ["叢書（上冊）", "pos:upper"],
    ["叢書（下卷）", "pos:lower"],
    ["講義第十二冊", "vol:12"],
    ["红楼梦", null],
  ])("extractPartLite(%j) = %j (Python facets.extract_part)", (title, expected) => {
    expect(extractPartLite(title)).toBe(expected);
  });

  it.each([
    ["小說（修訂版）", "ed:revised"], // PR 5 residue case, now closed
    ["小說（增訂版）", "ed:expanded"], // PR 5 residue case, now closed
    ["物理學（第3版）", "ed:3"],
    ["小说（修订版）", "ed:revised"],
  ])("extractEditionStatementLite(%j) = %j (Python facets)", (title, expected) => {
    expect(extractEditionStatementLite(title)).toBe(expected);
  });

  it("companion and abridged markers fire on traditional forms", () => {
    expect(hasCompanionMarker("紅樓夢導讀")).toBe(true);
    expect(hasCompanionMarker("紅樓夢解讀")).toBe(true);
    expect(hasCompanionMarker("紅樓夢")).toBe(false);
    expect(hasAbridgedMarker("西遊記（縮寫本）")).toBe(true);
    expect(hasAbridgedMarker("西遊記")).toBe(false);
  });
});

describe("authorVerdict — pinyin evidence (PR 7)", () => {
  it("a pinyin listing author aliases to the Chinese display author via its stored pinyin key", () => {
    expect(
      authorVerdict("Cao Xueqin", "曹雪芹", [], "cao xue qin"),
    ).toBe("alias");
    // Spacing variants of the romanisation meet the same key.
    expect(
      authorVerdict("Cao Xue Qin", "曹雪芹", [], "cao xue qin"),
    ).toBe("alias");
  });

  it("a Chinese listing author aliases to a pinyin display through the alias author's pinyin key", () => {
    expect(
      authorVerdict("曹雪芹", "Cao Xueqin", [
        { name: "曹雪芹", pinyinKey: "cao xue qin" },
      ]),
    ).toBe("alias");
  });

  it("a different author's pinyin does not alias", () => {
    expect(
      authorVerdict("Lu Xun", "曹雪芹", [], "cao xue qin"),
    ).toBe("conflict");
  });
});

describe("chineseNumeralToInt", () => {
  it.each([
    ["12", 12],
    ["十二", 12],
    ["二十三", 23],
    ["三", 3],
    ["abc", null],
    ["", null],
  ])("chineseNumeralToInt(%j) = %j", (text, expected) => {
    expect(chineseNumeralToInt(text)).toBe(expected);
  });
});

describe("authorVerdict — Python author_verdict parity", () => {
  it("agrees on identical names and reports missing without a display name", () => {
    expect(authorVerdict("Joshua Bloch", "Joshua Bloch", [])).toBe("agree");
    expect(authorVerdict("Joshua Bloch", null, [])).toBe("missing");
    expect(authorVerdict("", "Joshua Bloch", [])).toBe("missing");
  });

  it("partial requires a shared token of length >= 3 (Python), not >= 2", () => {
    // "Li" is a shared 2-char token: Python says conflict, the old
    // TS threshold said partial.
    expect(authorVerdict("Li Na", "Li Wei", [])).toBe("conflict");
    // A shared 3+ char token is partial in both.
    expect(authorVerdict("Joshua Bloch", "Joshua Smith", [])).toBe("partial");
  });

  it("conflicts when nothing of length >= 3 is shared", () => {
    expect(authorVerdict("Joshua Bloch", "Brian Goetz", [])).toBe("conflict");
  });
});

const LISTING = {
  id: 55n,
  title: "Effective Java",
  author: "Joshua Bloch",
  publisher: "Addison-Wesley",
  publicationYear: 2018,
  pageCount: 412,
  language: "en",
  isbn13: null,
};

describe("rankCandidates — propose-only ranking", () => {
  it("ranks the true candidate first as proposed; the companion is veto-rejected", async () => {
    const db = new FakeDb();
    const ranked = await rankCandidates(db.deps(), LISTING);
    expect(ranked).toHaveLength(2);
    expect(ranked[0].editionId).toBe(11n);
    expect(ranked[0].outcome).toBe("proposed");
    const companion = ranked.find((r) => r.editionId === 12n);
    expect(companion?.outcome).toBe("rejected");
    expect(companion?.rejectReason).toContain("work_veto");
    // No candidate is ever auto-linked: outcomes are only proposed/rejected.
    expect(ranked.every((r) => r.outcome !== ("auto_linked" as string))).toBe(true);
  });

  it("returns nothing when the feature flag is dark", async () => {
    const db = new FakeDb();
    expect(await rankCandidates(db.deps(false), LISTING)).toEqual([]);
    expect(db.calls).toHaveLength(0);
  });
});

describe("loadPathBModel — propose-only invariant", () => {
  it("refuses a model version with a non-null upper threshold", async () => {
    const db = new FakeDb();
    db.upperThreshold = 9.5;
    await expect(loadPathBModel(db.run)).rejects.toThrow("propose-only");
  });

  it("refuses a model version whose thresholds omit the upper key", async () => {
    const db = new FakeDb();
    db.omitUpperKey = true;
    await expect(loadPathBModel(db.run)).rejects.toThrow("propose-only");
  });
});

describe("resolveListingPathB — evidence, negative lineage, no links", () => {
  it("writes proposed + rejected evidence and NO listing_links row", async () => {
    const db = new FakeDb();
    const { status, ranked } = await resolveListingPathB(db.deps(), LISTING);
    expect(status).toBe("resolved");
    expect(ranked).toHaveLength(2);
    expect(db.evidence).toHaveLength(2);
    expect(db.evidence.map((e) => e.outcome).sort()).toEqual([
      "proposed",
      "rejected",
    ]);
    expect(db.callsTo("INSERT INTO public.listing_links")).toHaveLength(0);
    expect(db.link).toBeNull();
  });

  it("does not re-write an unchanged rejected pair (negative lineage)", async () => {
    const db = new FakeDb();
    await resolveListingPathB(db.deps(), LISTING);
    const count = db.evidence.length;
    await resolveListingPathB(db.deps(), LISTING);
    expect(db.evidence.length).toBe(count);
  });

  it("is a no-op when disabled", async () => {
    const db = new FakeDb();
    const out = await resolveListingPathB(db.deps(false), LISTING);
    expect(out.status).toBe("disabled");
    expect(db.evidence).toHaveLength(0);
  });
});

describe("resolveListingPathB — residue blocking writes listing↔listing evidence (§16.6 item 11)", () => {
  const other = (id: bigint, title: string, author: string): QueryRow => ({
    listing_id: id,
    title,
    author,
    publisher: null,
    publication_year: null,
    page_count: null,
    language: null,
    isbn13: null,
    unified_book_number: null,
  });
  const fresh = () => {
    const db = new FakeDb();
    db.residueEligible = true;
    db.residueCandidates = [
      other(70n, "Effective Java", "Joshua Bloch"),
      other(71n, "Effective Java", "Somebody Else"),
    ];
    return db;
  };
  const pairs = (db: FakeDb) => db.evidence.filter((e) => e.candidate_listing_id !== undefined);

  it("scores the blocking candidates and writes one evidence row per pair, vetoes rejected", async () => {
    const db = fresh();
    const out = await resolveListingPathB(db.deps(), LISTING);
    expect(out.listingRanked.map((c) => c.candidateListingId).sort()).toEqual([70n, 71n]);
    const byId = new Map(pairs(db).map((e) => [e.candidate_listing_id, e]));
    expect(byId.get(70n)).toMatchObject({ listing_id: 55n, outcome: "proposed" });
    expect(byId.get(70n)?.bands.work_veto).toEqual([]);
    // A different author is an author_conflict work veto: rejected,
    // and the veto is what residue.ts will bind on.
    expect(byId.get(71n)).toMatchObject({ outcome: "rejected" });
    expect(byId.get(71n)?.bands.work_veto).toContain("author_conflict");
    // The edition evidence is still written alongside, in one run.
    expect(db.evidence.filter((e) => e.candidate_listing_id === undefined)).toHaveLength(2);
    expect(db.callsTo("INSERT INTO ai_runs")).toHaveLength(1);
    expect(db.link).toBeNull();
  });

  it("does not block a listing that has a reference link", async () => {
    const db = fresh();
    db.residueEligible = false;
    const out = await resolveListingPathB(db.deps(), LISTING);
    expect(out.listingRanked).toEqual([]);
    expect(pairs(db)).toHaveLength(0);
    expect(db.callsTo("LEFT JOIN public.listing_facets f")).toHaveLength(0);
  });

  it("does not re-write a pair already scored with identical bands, from either side", async () => {
    const db = fresh();
    await resolveListingPathB(db.deps(), LISTING);
    expect(pairs(db)).toHaveLength(2);
    await resolveListingPathB(db.deps(), LISTING);
    expect(pairs(db)).toHaveLength(2);
    // Flip the stored direction of the 70 row: still recognised.
    const row = pairs(db).find((e) => e.candidate_listing_id === 70n) as FakeEvidence;
    row.listing_id = 70n;
    row.candidate_listing_id = 55n;
    await resolveListingPathB(db.deps(), LISTING);
    expect(pairs(db)).toHaveLength(2);
  });

  it("the author verdict is symmetric: an alias known only from the candidate's side is not a veto", async () => {
    const db = new FakeDb();
    db.residueEligible = true;
    db.residueCandidates = [other(70n, "Effective Java", "Mark Twain")];
    // Only "Mark Twain" resolves an alias (to Samuel Clemens); resolving
    // FROM "Samuel Clemens" alone would say author_conflict.
    db.aliasesFor["mark twain"] = [{ author_name: "Samuel Clemens", pinyin_key: null }];
    const out = await resolveListingPathB(db.deps(), { ...LISTING, author: "Samuel Clemens" });
    const c70 = out.listingRanked[0];
    expect(c70.bands.author_band).toBe("alias");
    expect(c70.bands.work_veto).toEqual([]);
    expect(c70.outcome).toBe("proposed");
  });

  it("item 42: a fresh score without the veto supersedes a stale stored one (only the newest row binds)", async () => {
    const db = fresh();
    db.evidence.push({
      id: 1n, listing_id: 70n, candidate_edition_id: 0n, candidate_listing_id: 55n, outcome: "rejected",
      bands: { ...({} as Bands), work_veto: ["abridgement_mismatch"], edition_veto: [] } as Bands,
    });
    const out = await resolveListingPathB(db.deps(), LISTING);
    const c70 = out.listingRanked.find((c) => c.candidateListingId === 70n);
    expect(c70).toMatchObject({ outcome: "proposed", rejectReason: null });
    const rows70 = pairs(db).filter((e) => e.candidate_listing_id === 70n || e.listing_id === 70n);
    expect(rows70).toHaveLength(2);
    const newest = rows70.reduce((a, b) => (a.id > b.id ? a : b));
    expect(newest.bands.work_veto).toEqual([]);
    expect(newest.bands.bands_recipe).toBe(LISTING_BANDS_RECIPE);
  });

  it("item 42: identical bands in an OLDER row do not stop the fresh row from superseding a newer veto", async () => {
    const db = fresh();
    await resolveListingPathB(db.deps(), LISTING);
    const clean = pairs(db).find((e) => e.candidate_listing_id === 70n) as FakeEvidence;
    // A newer row for the pair (say, from inputs since corrected) vetoes it.
    db.evidence.push({
      ...clean, id: 900n, outcome: "rejected",
      bands: { ...clean.bands, work_veto: ["author_conflict"] },
    });
    await resolveListingPathB(db.deps(), LISTING);
    const rows70 = pairs(db).filter((e) => e.candidate_listing_id === 70n);
    expect(rows70).toHaveLength(3);
    expect(rows70.reduce((a, b) => (a.id > b.id ? a : b)).bands.work_veto).toEqual([]);
  });

  it("a listing↔listing not_same on the pair rejects it before scoring decides", async () => {
    const db = fresh();
    db.assertions.push({ id: 1n, left_id: 70n, right_kind: "listing", right_id: 55n, relation: "not_same", level: "work" });
    const out = await resolveListingPathB(db.deps(), LISTING);
    const c70 = out.listingRanked.find((c) => c.candidateListingId === 70n);
    expect(c70).toMatchObject({ outcome: "rejected", rejectReason: "not_same_assertion" });
  });
});

describe("deriveListingInTx — the latest assertion per pair wins (§16.6 item 41)", () => {
  const say = (db: FakeDb, kind: "ref_work" | "ref_edition", id: bigint, relation: "same" | "not_same") =>
    assertIdentity(db.deps(), {
      listingId: 55n, candidateKind: kind, candidateId: id, relation,
      level: kind === "ref_edition" ? "edition" : "work", assertedBy: "owner",
    });

  it("the #102 probe: 'same' work 21 then 'not_same' work 21 unlinks", async () => {
    const db = new FakeDb();
    await say(db, "ref_work", 21n, "same");
    expect(db.link?.work_ref_id).toBe(21n);
    const out = await say(db, "ref_work", 21n, "not_same");
    expect(out.linkStatus).toBe("unlinked");
    expect(db.link).toBeNull();
  });

  it("the reverse: 'not_same' work 21 then 'same' work 21 links", async () => {
    const db = new FakeDb();
    await say(db, "ref_work", 21n, "not_same");
    const out = await say(db, "ref_work", 21n, "same");
    expect(out.linkStatus).toBe("linked");
    expect(db.link?.work_ref_id).toBe(21n);
  });

  it("a newer 'not_same' on the chosen edition's WORK overrides that 'same'", async () => {
    const db = new FakeDb();
    await say(db, "ref_edition", 11n, "same");
    expect(db.link?.edition_ref_id).toBe(11n);
    await say(db, "ref_work", 21n, "not_same");
    expect(db.link).toBeNull();
  });

  it("an overridden newest 'same' falls back to the next older standing one", async () => {
    const db = new FakeDb();
    await say(db, "ref_work", 22n, "same");
    await say(db, "ref_edition", 11n, "same");
    expect(db.link?.work_ref_id).toBe(21n);
    await say(db, "ref_work", 21n, "not_same");
    expect(db.link?.work_ref_id).toBe(22n);
    expect(db.link?.edition_ref_id).toBeNull();
  });

  it("an OLDER 'not_same' on the work does not override a newer 'same' on its edition", async () => {
    const db = new FakeDb();
    await say(db, "ref_work", 21n, "not_same");
    const out = await say(db, "ref_edition", 11n, "same");
    expect(out.linkStatus).toBe("linked");
    expect(db.link?.edition_ref_id).toBe(11n);
    expect(db.link?.work_ref_id).toBe(21n);
  });

  it("residue-owned: a 'not_same' older than the listing 'same' does not unlink; a newer one does", async () => {
    const db = new FakeDb();
    db.link = { edition_ref_id: null, work_ref_id: null, local_work_id: 31n, status: "confirmed" };
    db.assertions.push(
      { id: 1n, left_id: 55n, right_kind: "local_work", right_id: 31n, relation: "not_same", level: "work" },
      { id: 2n, left_id: 55n, right_kind: "listing", right_id: 70n, relation: "same", level: "work" },
    );
    const kept = await rederiveListing(db.deps(), 55n, "sweep");
    expect(kept.linkStatus).toBe("unchanged");
    expect(db.link?.local_work_id).toBe(31n);
    db.assertions.push(
      { id: 3n, left_id: 55n, right_kind: "local_work", right_id: 31n, relation: "not_same", level: "work" },
    );
    const dropped = await rederiveListing(db.deps(), 55n, "sweep");
    expect(dropped.linkStatus).toBe("unlinked");
    expect(db.link).toBeNull();
  });

  it("a 'same' after a 'not_same' on one work lifts that work's suppression in the ranking", async () => {
    const db = new FakeDb();
    await say(db, "ref_work", 21n, "not_same");
    let { ranked } = await resolveListingPathB(db.deps(), LISTING);
    expect(ranked.find((r) => r.editionId === 11n)?.suppressedByAssertion).toBe(true);
    await say(db, "ref_work", 21n, "same");
    ({ ranked } = await resolveListingPathB(db.deps(), LISTING));
    expect(ranked.find((r) => r.editionId === 11n)?.suppressedByAssertion).toBe(false);
  });
});

describe("rescoreResiduePairs — stale listing↔listing pairs are scored again (§16.6 item 42)", () => {
  const listingRow = (id: bigint, title: string, author: string): QueryRow => ({
    listing_id: id, title, author, publisher: null, publication_year: null,
    page_count: null, language: null, isbn13: null, unified_book_number: null,
  });
  const setup = () => {
    const db = new FakeDb();
    db.listings = [listingRow(55n, "Effective Java", "Joshua Bloch"), listingRow(70n, "Effective Java", "Joshua Bloch")];
    return db;
  };
  const stalePair = (db: FakeDb, veto: string[]) =>
    db.evidence.push({
      id: 1n, listing_id: 55n, candidate_edition_id: 0n, candidate_listing_id: 70n, outcome: "rejected",
      bands: {
        identifier_band: "missing", title_band: "high", author_band: "conflict", year_band: "missing",
        publisher_band: "missing", language_band: "missing", pages_band: "missing",
        work_veto: veto, edition_veto: [],
      },
    });
  const newestRow = (db: FakeDb) =>
    db.evidence.filter((e) => e.candidate_listing_id !== undefined).reduce((a, b) => (a.id > b.id ? a : b));

  it("re-scores a pair whose newest row predates the recipe; the stale veto stops binding", async () => {
    const db = setup();
    stalePair(db, ["author_conflict"]);
    const out = await rescoreResiduePairs(db.deps());
    expect(out).toEqual({ scanned: 1, written: 1 });
    const n = newestRow(db);
    expect(n).toMatchObject({ listing_id: 55n, candidate_listing_id: 70n, outcome: "proposed" });
    expect(n.bands.work_veto).toEqual([]);
    expect(n.bands.bands_recipe).toBe(LISTING_BANDS_RECIPE);
    const run = db.calls.find((c) => c.text.includes("INSERT INTO ai_runs"));
    expect(run?.values).toContain("residue_rescore");
    // Settled: the pair's newest row now carries the current recipe.
    expect(await rescoreResiduePairs(db.deps())).toEqual({ scanned: 0, written: 0 });
  });

  it("a veto the current inputs still produce keeps binding, re-stamped", async () => {
    const db = setup();
    db.listings[1] = listingRow(70n, "Effective Java", "Somebody Else");
    stalePair(db, ["author_conflict"]);
    await rescoreResiduePairs(db.deps());
    const n = newestRow(db);
    expect(n.bands.work_veto).toContain("author_conflict");
    expect(n.bands.bands_recipe).toBe(LISTING_BANDS_RECIPE);
    expect(n.outcome).toBe("rejected");
  });

  it("`all` re-scores current pairs too (9B), writing only where the bands changed", async () => {
    const db = setup();
    stalePair(db, []);
    await rescoreResiduePairs(db.deps());
    expect(await rescoreResiduePairs(db.deps(), { all: true })).toEqual({ scanned: 1, written: 0 });
    // A corrected author (or refreshed alias data) changes the verdict.
    db.listings[1] = listingRow(70n, "Effective Java", "Somebody Else");
    expect(await rescoreResiduePairs(db.deps(), { all: true })).toEqual({ scanned: 1, written: 1 });
    expect(newestRow(db).bands.work_veto).toContain("author_conflict");
  });

  it("`listingId` re-scores only that listing's pairs, current recipe or not (item 43)", async () => {
    const db = setup();
    db.listings.push(listingRow(80n, "Effective Java", "Joshua Bloch"), listingRow(90n, "Effective Java", "Joshua Bloch"));
    stalePair(db, []);
    await rescoreResiduePairs(db.deps()); // 55↔70 now current
    db.evidence.push({
      id: 50n, listing_id: 80n, candidate_edition_id: 0n, candidate_listing_id: 90n, outcome: "rejected",
      bands: { bands_recipe: "listing-bands@0" } as unknown as Bands,
    });
    // The merchant corrects listing 70's author: only 55↔70 is re-scored,
    // and the stale 80↔90 pair is left to the sweep.
    db.listings[1] = listingRow(70n, "Effective Java", "Somebody Else");
    expect(await rescoreResiduePairs(db.deps(), { listingId: 70n })).toEqual({ scanned: 1, written: 1 });
    expect(newestRow(db)).toMatchObject({ listing_id: 55n, candidate_listing_id: 70n });
    expect(newestRow(db).bands.work_veto).toContain("author_conflict");
  });

  it("a stored bands object missing the veto arrays does not break the re-score", async () => {
    const db = setup();
    db.evidence.push({
      id: 1n, listing_id: 55n, candidate_edition_id: 0n, candidate_listing_id: 70n, outcome: "rejected",
      bands: { bands_recipe: "listing-bands@0" } as unknown as Bands,
    });
    expect(await rescoreResiduePairs(db.deps())).toEqual({ scanned: 1, written: 1 });
    expect(await rescoreResiduePairs(db.deps())).toEqual({ scanned: 0, written: 0 });
  });

  it("does nothing while Path B is disabled", async () => {
    const db = setup();
    stalePair(db, ["author_conflict"]);
    expect(await rescoreResiduePairs({ ...db.deps(), enabled: false })).toEqual({ scanned: 0, written: 0 });
    expect(db.calls).toHaveLength(0);
  });
});

describe("assertIdentity — the shared write path (exit-gate behaviours)", () => {
  it("assisted entry: 'same' on an edition links, recovers the ISBN into the facet ONLY, and receipts it", async () => {
    const db = new FakeDb();
    const out = await assertIdentity(db.deps(), {
      listingId: 55n,
      candidateKind: "ref_edition",
      candidateId: 11n,
      relation: "same",
      level: "edition",
      assertedBy: "merchant1",
    });
    expect(out.linkStatus).toBe("linked");
    expect(db.link?.work_ref_id).toBe(21n);
    expect(db.link?.edition_ref_id).toBe(11n);
    // Facet recovery: listing_facets.isbn13 set; books.isbn never written.
    expect(db.facetIsbn13).toBe("9780134685991");
    expect(out.recoveredIsbn13).toBe("9780134685991");
    expect(db.callsTo("UPDATE public.books")).toHaveLength(0);
    expect(db.callsTo("INSERT INTO public.books")).toHaveLength(0);
    // Receipt: an identity_events row carrying the assertion id.
    expect(db.events).toHaveLength(1);
    const manifest = db.events[0].values[6] as { assertion_ids: string[] };
    expect(manifest.assertion_ids).toEqual([out.assertionId.toString()]);
  });

  it("a confirmed link survives a full re-derivation", async () => {
    const db = new FakeDb();
    await assertIdentity(db.deps(), {
      listingId: 55n,
      candidateKind: "ref_edition",
      candidateId: 11n,
      relation: "same",
      level: "edition",
      assertedBy: "merchant1",
    });
    const again = await rederiveListing(db.deps(), 55n, "sweep");
    expect(again.linkStatus).toBe("unchanged");
    expect(db.link?.work_ref_id).toBe(21n);
  });

  it("a 'not the same' assertion suppresses the same proposal afterwards", async () => {
    const db = new FakeDb();
    await resolveListingPathB(db.deps(), LISTING);
    expect(db.evidence.find((e) => e.candidate_edition_id === 11n)?.outcome).toBe(
      "proposed",
    );
    const out = await assertIdentity(db.deps(), {
      listingId: 55n,
      candidateKind: "ref_work",
      candidateId: 21n,
      relation: "not_same",
      level: "work",
      assertedBy: "owner",
    });
    expect(out.suppressedProposals).toBe(1);
    expect(db.evidence.find((e) => e.candidate_edition_id === 11n)?.outcome).toBe(
      "rejected",
    );
    // And a fresh resolution does not re-propose it.
    const { ranked } = await resolveListingPathB(db.deps(), LISTING);
    const again = ranked.find((r) => r.editionId === 11n);
    expect(again?.outcome).toBe("rejected");
    expect(again?.suppressedByAssertion).toBe(true);
    expect(
      db.evidence.filter(
        (e) => e.candidate_edition_id === 11n && e.outcome === "proposed",
      ),
    ).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// WP-H3 (§16.6 items 6, 7, 9)
// ---------------------------------------------------------------------------

describe("deriveListingInTx — only ref/local kinds choose the link (§16.6 item 6)", () => {
  it("a later listing-kind 'same' no longer shadows an earlier ref-work 'same'", async () => {
    const db = new FakeDb();
    db.assertions.push(
      { id: 1n, left_id: 55n, right_kind: "ref_work", right_id: 21n, relation: "same", level: "work" },
      { id: 2n, left_id: 55n, right_kind: "listing", right_id: 77n, relation: "same", level: "work" },
    );
    const out = await rederiveListing(db.deps(), 55n, "sweep");
    // Before H3 the listing-kind row became `chosen`, matched no branch,
    // and the listing stayed unlinked.
    expect(out.linkStatus).toBe("linked");
    expect(db.link?.work_ref_id).toBe(21n);
    expect(db.link?.local_work_id).toBeNull();
  });

  it("a listing-kind 'not_same' does not unlink a ref-work link", async () => {
    const db = new FakeDb();
    db.assertions.push(
      { id: 1n, left_id: 55n, right_kind: "ref_work", right_id: 21n, relation: "same", level: "work" },
    );
    await rederiveListing(db.deps(), 55n, "sweep");
    db.assertions.push(
      { id: 2n, left_id: 55n, right_kind: "listing", right_id: 77n, relation: "not_same", level: "work" },
    );
    const again = await rederiveListing(db.deps(), 55n, "sweep");
    expect(again.linkStatus).toBe("unchanged");
    expect(db.link?.work_ref_id).toBe(21n);
  });
});

describe("rankCandidates — ranked candidates feed the shortlist (§16.6 item 9)", () => {
  it("carries the edition facets, so the ranked list is a ShortlistEdition[]", async () => {
    const db = new FakeDb();
    const ranked = await rankCandidates(db.deps(), LISTING);
    const top = ranked.find((r) => r.editionId === 11n);
    expect(top).toMatchObject({
      publisher: "Addison-Wesley",
      publishYear: 2018,
      pageCount: 412,
      language: "eng",
      unifiedBookNumber: null,
    });
    // Type-level: assignable without a mapping step.
    const editions: ShortlistEdition[] = ranked;
    const plan = capShortlist(editions);
    expect(plan.kept).toHaveLength(2);
    // The two editions differ in year (2018 vs 2019), so a question exists.
    const q = pickDiscriminatingQuestion(ranked);
    expect(q).not.toBeNull();
  });
});

// A stateful fake for the residue routing: models listing_links,
// local_works and assertions for BOTH assertIdentity's SQL and
// residue.ts's readInputs, with real rollback (a snapshot restored when
// the transaction callback throws), so the routed path's fallback is
// observable.
interface RLink { edition: bigint | null; work: bigint | null; local: bigint | null; status: string }
interface RAssertion { id: bigint; lk: string; li: bigint; rk: string; ri: bigint; relation: string; level: string; reason: string | null }
interface RState {
  links: Map<bigint, RLink>;
  localWorks: Map<bigint, string>;
  assertions: RAssertion[];
  events: Record<string, unknown>[];
  /** Listing pairs whose proposed listing↔listing evidence a
   * 'not_same' rejected (item 38's suppression). */
  rejectedPairs: [bigint, bigint][];
  nextId: bigint;
  nextLocal: bigint;
}

function residueFake(init: {
  links: [bigint, RLink][];
  localWorks: [bigint, string][];
  /** Simulates a link that moved under mintResidueSingleton's guard. */
  failMintFor?: bigint;
}) {
  let state: RState = {
    links: new Map(init.links),
    localWorks: new Map(init.localWorks),
    assertions: [],
    events: [],
    rejectedPairs: [],
    nextId: 1n,
    nextLocal: 500n,
  };
  const isResidue = (l: RLink): boolean =>
    l.local !== null && l.edition === null && l.work === null &&
    (l.status === "automatic" || l.status === "confirmed") &&
    state.localWorks.get(l.local) === "residue";
  const run: QueryRunner = async (text, values) => {
    const rows = (v: unknown): QueryRow[] => v as QueryRow[];
    if (text.includes("FROM public.listing_links ll") && text.includes("ll.listing_id <> $2")) {
      const [local, except] = values as bigint[];
      const ids = [...state.links.entries()]
        .filter(([id, l]) => id !== except && l.local === local && isResidue(l))
        .map(([id]) => id)
        .sort((a, b) => (a < b ? -1 : 1));
      return rows(ids.length === 0 ? [] : [{ listing_id: ids[0] }]);
    }
    if (text.includes("FROM public.listing_links ll")) {
      return rows(
        [...state.links.entries()]
          .filter(([, l]) => isResidue(l))
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([id, l]) => ({ listing_id: id, local_work_id: l.local, title: `T${id}`, author: "X" })),
      );
    }
    if (text.includes("FROM public.listing_links WHERE listing_id")) {
      const l = state.links.get(values[0] as bigint);
      return rows(l ? [{ edition_ref_id: l.edition, work_ref_id: l.work, local_work_id: l.local, status: l.status }] : []);
    }
    if (text.includes("FROM public.books WHERE id")) {
      const id = values[0] as bigint;
      return rows([{ title: `T${id}`, author: "X" }]);
    }
    if (text.includes("INSERT INTO public.assertions")) {
      const id = state.nextId;
      state.nextId += 1n;
      state.assertions.push({
        id, lk: "listing", li: values[0] as bigint, rk: values[1] as string, ri: values[2] as bigint,
        relation: values[3] as string, level: values[4] as string, reason: values[6] as string | null,
      });
      return rows([{ id }]);
    }
    if (text.includes("left_kind = 'local_work' OR right_kind = 'local_work'")) {
      return rows(
        state.assertions
          .filter((a) => a.lk === "local_work" || a.rk === "local_work")
          .map((a) => ({ left_kind: a.lk, left_id: a.li, right_kind: a.rk, right_id: a.ri })),
      );
    }
    if (text.includes("left_kind = 'listing' AND right_kind = 'listing'")) {
      return rows(
        state.assertions
          .filter((a) => a.lk === "listing" && a.rk === "listing")
          .map((a) => ({ id: a.id, left_id: a.li, right_id: a.ri, relation: a.relation, level: a.level })),
      );
    }
    if (text.includes("SELECT id, right_kind, right_id, relation, level FROM public.assertions")) {
      return rows(
        state.assertions
          .filter((a) => a.lk === "listing" && a.li === values[0])
          .map((a) => ({ id: a.id, right_kind: a.rk, right_id: a.ri, relation: a.relation, level: a.level })),
      );
    }
    if (text.includes("UPDATE public.evidence SET outcome = 'rejected'")) {
      state.rejectedPairs.push([values[0] as bigint, values[1] as bigint]);
      return rows([]);
    }
    if (text.includes("FROM public.evidence")) return rows([]);
    if (text.includes("SELECT id FROM public.model_versions")) return rows([{ id: 5n }]);
    if (text.includes("INSERT INTO ai_runs")) return rows([{ id: 42 }]);
    if (text.includes("UPDATE ai_runs")) return rows([{ id: 42 }]);
    if (text.includes("SELECT created_from FROM public.local_works")) {
      const from = state.localWorks.get(values[0] as bigint);
      return rows(from === undefined ? [] : [{ created_from: from }]);
    }
    if (text.includes("INSERT INTO public.local_works")) {
      const id = state.nextLocal;
      state.nextLocal += 1n;
      state.localWorks.set(id, "residue");
      return rows([{ id }]);
    }
    if (text.includes("INSERT INTO public.works")) return rows([]);
    if (text.includes("UPDATE public.listing_links")) {
      const [host, , listing, from] = values as bigint[];
      const l = state.links.get(listing);
      if (!l || l.local !== from) return rows([]);
      l.local = host;
      return rows([{ listing_id: listing }]);
    }
    if (text.includes("INSERT INTO public.listing_links")) {
      if (init.failMintFor !== undefined && values[0] === init.failMintFor) return rows([]);
      state.links.set(values[0] as bigint, {
        edition: values[1] as bigint | null,
        work: values[2] as bigint | null,
        local: values[3] as bigint | null,
        status: text.includes("'automatic'") ? "automatic" : "confirmed",
      });
      return rows([{ listing_id: values[0] }]);
    }
    if (text.includes("INSERT INTO public.identity_events")) {
      state.events.push(identityEventRecord(text, values));
      return rows([]);
    }
    throw new Error(`unexpected SQL: ${text}`);
  };
  const snapshot = (s: RState): RState => ({
    links: new Map([...s.links].map(([k, v]) => [k, { ...v }])),
    localWorks: new Map(s.localWorks),
    assertions: s.assertions.map((a) => ({ ...a })),
    events: [...s.events],
    rejectedPairs: [...s.rejectedPairs],
    nextId: s.nextId,
    nextLocal: s.nextLocal,
  });
  const begin: TransactionRunner = async (fn) => {
    const saved = snapshot(state);
    try {
      return await fn(run);
    } catch (err) {
      state = saved;
      throw err;
    }
  };
  return {
    get state() {
      return state;
    },
    deps: { run, begin, enabled: true } as PathBDeps,
  };
}

const rlink = (local: bigint): RLink => ({ edition: null, work: null, local, status: "automatic" });
const groupOf = (s: RState, listing: bigint): bigint[] => {
  const local = s.links.get(listing)?.local;
  return [...s.links.entries()]
    .filter(([, l]) => l.local === local)
    .map(([id]) => id)
    .sort((a, b) => (a < b ? -1 : 1));
};
const sameLocal = (listingId: bigint, localWorkId: bigint) => ({
  listingId,
  candidateKind: "local_work" as const,
  candidateId: localWorkId,
  relation: "same" as const,
  level: "work" as const,
  assertedBy: "merchant1",
});
const notSameListing = (listingId: bigint, other: bigint) => ({
  listingId,
  candidateKind: "listing" as const,
  candidateId: other,
  relation: "not_same" as const,
  level: "work" as const,
  assertedBy: "merchant1",
});

describe("assertIdentity — residue 'same' on a local work goes through the group check (§16.6 item 7)", () => {
  // B on L11, A on L10, C on L12; ids chosen so the member picked for
  // C's assertion is B, not the vetoed A: the refusal must come from the
  // GROUP check, not a direct pair veto.
  const B = 1n;
  const A = 2n;
  const C = 3n;
  const fresh = () =>
    residueFake({
      links: [[B, rlink(11n)], [A, rlink(10n)], [C, rlink(12n)]],
      localWorks: [[10n, "residue"], [11n, "residue"], [12n, "residue"]],
    });

  it("A same L(B), C same L(B), A⊥C never puts A and C in one group", async () => {
    const f = fresh();
    await assertIdentity(f.deps, notSameListing(A, C));
    const first = await assertIdentity(f.deps, sameLocal(A, 11n));
    expect(first.routedVia).toEqual({ localWorkId: 11n, memberListingId: B });
    expect(groupOf(f.state, A)).toEqual([B, A]);

    // C names B's CURRENT local work (the {A,B} group's host).
    const hostOfB = f.state.links.get(B)?.local as bigint;
    const second = await assertIdentity(f.deps, sameLocal(C, hostOfB));
    expect(second.routedVia?.memberListingId).toBe(B);
    expect(second.linkStatus).toBe("unchanged");
    expect(second.residue?.refused).toHaveLength(1);
    expect(second.residue?.refused[0].blocking[0].pair).toEqual([A, C]);
    expect(groupOf(f.state, C)).toEqual([C]);
    expect(f.state.links.get(A)?.local).not.toBe(f.state.links.get(C)?.local);
    // No local_work-kind assertion was written, so nothing is pinned.
    expect(f.state.assertions.every((a) => a.rk === "listing")).toBe(true);
  });

  it("the same holds in the other order (C first, then A)", async () => {
    const f = fresh();
    await assertIdentity(f.deps, notSameListing(A, C));
    await assertIdentity(f.deps, sameLocal(C, 11n));
    expect(groupOf(f.state, C)).toEqual([B, C]);
    const hostOfB = f.state.links.get(B)?.local as bigint;
    const out = await assertIdentity(f.deps, sameLocal(A, hostOfB));
    expect(out.residue?.refused).toHaveLength(1);
    expect(f.state.links.get(A)?.local).not.toBe(f.state.links.get(C)?.local);
  });

  it("control: without the veto, A same L(B) and C same L(B) form one group with receipts", async () => {
    const f = fresh();
    await assertIdentity(f.deps, sameLocal(A, 11n));
    const hostOfB = f.state.links.get(B)?.local as bigint;
    const out = await assertIdentity(f.deps, sameLocal(C, hostOfB));
    expect(out.linkStatus).toBe("linked");
    expect(out.localWorkId).toBe(hostOfB);
    expect(groupOf(f.state, A)).toEqual([B, A, C]);
    expect(f.state.events.map((e) => e["event_type"])).toEqual(["group_merge", "group_merge"]);
    expect(f.state.events.every((e) => e["actor"] === "path-c-residue@2")).toBe(true);
  });

  it("records the named local work in the translated assertion's reason", async () => {
    const f = fresh();
    await assertIdentity(f.deps, { ...sameLocal(A, 11n), reason: "same cover" });
    expect(f.state.assertions[0]).toMatchObject({
      li: A,
      rk: "listing",
      ri: B,
      reason: "same cover [local_work 11 via listing 1]",
    });
  });

  it("falls back to the direct path when the local work has no other residue member", async () => {
    const f = fresh();
    const out = await assertIdentity(f.deps, sameLocal(A, 12n)); // L12 holds only C
    // L12 has C, so this one routes; L99 below is empty.
    expect(out.routedVia).not.toBeNull();
    const g = residueFake({
      links: [[A, rlink(10n)]],
      localWorks: [[10n, "residue"], [99n, "residue"]],
    });
    const direct = await assertIdentity(g.deps, sameLocal(A, 99n));
    expect(direct.routedVia).toBeNull();
    expect(g.state.assertions).toHaveLength(1);
    expect(g.state.assertions[0]).toMatchObject({ rk: "local_work", ri: 99n });
    expect(g.state.links.get(A)?.local).toBe(99n);
  });

  it("falls back (and rolls the routed write back) when the asserting listing is not residue", async () => {
    // A sits on a non-residue local work (demo.ts's): not in the residue
    // population, and neither unlinked nor ref-linked, so no mint.
    const f = residueFake({
      links: [[A, rlink(30n)], [B, rlink(11n)]],
      localWorks: [[11n, "residue"], [30n, "demo_split"]],
    });
    const out = await assertIdentity(f.deps, sameLocal(A, 11n));
    expect(out.routedVia).toBeNull();
    // Only the direct local_work assertion survives; the routed
    // listing↔listing row was rolled back.
    expect(f.state.assertions).toHaveLength(1);
    expect(f.state.assertions[0]).toMatchObject({ rk: "local_work", ri: 11n });
    expect(f.state.links.get(A)?.local).toBe(11n);
  });

  it("decision 40: an unlinked listing is minted a singleton and routed through the group check", async () => {
    const U = 4n;
    const f = fresh();
    await assertIdentity(f.deps, notSameListing(A, U));
    await assertIdentity(f.deps, sameLocal(A, 11n));
    const hostOfB = f.state.links.get(B)?.local as bigint;

    const out = await assertIdentity(f.deps, sameLocal(U, hostOfB));
    expect(out.routedVia).toEqual({ localWorkId: hostOfB, memberListingId: B });
    expect(out.mintedLocalWorkId).toBe(500n);
    expect(out.linkStatus).toBe("linked");
    expect(out.residue?.refused).toHaveLength(1);
    expect(out.residue?.refused[0].blocking[0].pair).toEqual([A, U]);
    expect(out.residue?.skippedPinnedListings).not.toContain(U);
    expect(groupOf(f.state, U)).toEqual([U]);
    expect(f.state.links.get(U)).toMatchObject({ local: 500n, status: "automatic" });
    expect(f.state.links.get(A)?.local).not.toBe(f.state.links.get(U)?.local);
    expect(f.state.assertions.every((a) => a.rk === "listing")).toBe(true);
    const mint = f.state.events.find((e) => e["event_type"] === "link");
    expect(mint?.["local_work_id"]).toBe(500n);
    expect(mint?.["manifest"]).toMatchObject({
      decision: "40",
      minted_local_work_id: "500",
      routing_outcome: "refused",
    });
  });

  it("decision 40 control: without a veto, the minted singleton merges into the named group", async () => {
    const U = 4n;
    const f = fresh();
    const out = await assertIdentity(f.deps, sameLocal(U, 11n));
    expect(out.routedVia).toEqual({ localWorkId: 11n, memberListingId: B });
    expect(out.mintedLocalWorkId).toBe(500n);
    expect(out.linkStatus).toBe("linked");
    expect(out.localWorkId).toBe(11n);
    expect(groupOf(f.state, U)).toEqual([B, U]);
    expect(f.state.links.get(U)?.status).toBe("automatic");
    expect(f.state.events.map((e) => e["event_type"])).toEqual(["group_merge", "link"]);
    const mint = f.state.events.find((e) => e["event_type"] === "link");
    expect(mint?.["manifest"]).toMatchObject({ routing_outcome: "applied" });
  });

  it("decision 40 falls back (mint rolled back) when the target group is pinned", async () => {
    const U = 3n;
    const f = residueFake({
      links: [
        [B, rlink(11n)],
        [A, { edition: null, work: null, local: 11n, status: "confirmed" }],
      ],
      localWorks: [[11n, "residue"]],
    });
    // A pre-H3 direct local_work assertion pins L11 (and A).
    f.state.assertions.push({
      id: 90n, lk: "listing", li: A, rk: "local_work", ri: 11n,
      relation: "same", level: "work", reason: null,
    });
    const out = await assertIdentity(f.deps, sameLocal(U, 11n));
    expect(out.routedVia).toBeNull();
    expect(out.mintedLocalWorkId).toBeNull();
    expect([...f.state.localWorks.keys()]).toEqual([11n]);
    expect(f.state.assertions).toHaveLength(2);
    expect(f.state.assertions.every((a) => a.rk === "local_work" && a.ri === 11n)).toBe(true);
    expect(f.state.links.get(U)?.local).toBe(11n);
    // No decision-40 receipt survives the fallback: the routed
    // transaction rolled back before its `link` receipt could be
    // appended, and the direct-path receipt carries none.
    expect(
      f.state.events.filter(
        (e) => (e["manifest"] as { decision?: string } | undefined)?.decision === "40",
      ),
    ).toHaveLength(0);
    expect(
      f.state.events.filter(
        (e) => e["event_type"] === "group_merge" || e["event_type"] === "group_split",
      ),
    ).toHaveLength(0);
  });

  // Decision 40, ref-linked half (owner's choice 2026-11-28: route
  // through the check; a refusal keeps the reference link).
  const R = 4n;
  const refLink = (): RLink => ({ edition: null, work: 21n, local: null, status: "confirmed" });
  const freshRef = () =>
    residueFake({
      links: [[B, rlink(11n)], [A, rlink(10n)], [C, rlink(12n)], [R, refLink()]],
      localWorks: [[10n, "residue"], [11n, "residue"], [12n, "residue"]],
    });
  const d40 = (s: RState) =>
    s.events.filter((e) => (e["manifest"] as { decision?: string } | undefined)?.decision === "40");

  it("decision 40 ref-linked: the listing leaves its reference link and merges into the named group", async () => {
    const f = freshRef();
    const out = await assertIdentity(f.deps, sameLocal(R, 11n));
    expect(out.routedVia).toEqual({ localWorkId: 11n, memberListingId: B });
    expect(out.mintedLocalWorkId).toBe(500n);
    expect(out.refLinkKept).toBeNull();
    expect(out.linkStatus).toBe("linked");
    expect(out.workRefId).toBeNull();
    expect(out.localWorkId).toBe(11n);
    expect(groupOf(f.state, R)).toEqual([B, R]);
    expect(f.state.links.get(R)).toMatchObject({ work: null, local: 11n, status: "automatic" });
    expect(f.state.events.map((e) => e["event_type"])).toEqual(["group_merge", "relink"]);
    const [receipt] = d40(f.state);
    expect(receipt["from_state"]).toMatchObject({ work_ref_id: "21", local_work_id: null });
    expect(receipt["manifest"]).toMatchObject({
      scope: "ref_linked",
      minted_local_work_id: "500",
      routing_outcome: "applied",
    });
    expect(f.state.assertions.every((a) => a.rk === "listing")).toBe(true);
  });

  it("decision 40 ref-linked: a refused merge rolls back and keeps the reference link", async () => {
    const f = freshRef();
    await assertIdentity(f.deps, notSameListing(A, R));
    await assertIdentity(f.deps, sameLocal(A, 11n));
    const hostOfB = f.state.links.get(B)?.local as bigint;
    const eventsBefore = f.state.events.length;

    const out = await assertIdentity(f.deps, sameLocal(R, hostOfB));
    expect(out.linkStatus).toBe("unchanged");
    expect(out.workRefId).toBe(21n);
    expect(out.localWorkId).toBeNull();
    expect(out.mintedLocalWorkId).toBeNull();
    expect(out.routedVia).toEqual({ localWorkId: hostOfB, memberListingId: B });
    expect(out.refLinkKept?.blocking[0].pair).toEqual([A, R]);
    expect(out.refLinkKept?.assertionIds).toContain(out.assertionId);
    expect(f.state.links.get(R)).toEqual(refLink());
    // The mint rolled back with the routed transaction.
    expect([...f.state.localWorks.keys()].sort()).toEqual([10n, 11n, 12n]);
    // The human judgement is still recorded, as the listing↔listing row.
    const last = f.state.assertions[f.state.assertions.length - 1];
    expect(last).toMatchObject({ id: out.assertionId, li: R, rk: "listing", ri: B, relation: "same" });
    expect(last.reason).toBe(`[local_work ${hostOfB} via listing 1]`);
    // The link did not change, so no receipt was written.
    expect(f.state.events.length).toBe(eventsBefore);
    expect(d40(f.state)).toHaveLength(0);
  });

  it("decision 40 ref-linked falls back to the direct path when the target group is pinned", async () => {
    const f = freshRef();
    f.state.assertions.push({
      id: 90n, lk: "listing", li: A, rk: "local_work", ri: 11n,
      relation: "same", level: "work", reason: null,
    });
    // A's pin covers L11 only through A's own link; put A on L11 too.
    (f.state.links.get(A) as RLink).local = 11n;
    const out = await assertIdentity(f.deps, sameLocal(R, 11n));
    expect(out.routedVia).toBeNull();
    expect(out.mintedLocalWorkId).toBeNull();
    expect([...f.state.localWorks.keys()].sort()).toEqual([10n, 11n, 12n]);
    expect(f.state.links.get(R)).toMatchObject({ work: null, local: 11n, status: "confirmed" });
    expect(d40(f.state)).toHaveLength(0);
  });

  it("decision 40 ref-linked: an older ref 'same' does not pull the routed listing back on re-derive", async () => {
    const f = freshRef();
    // R's reference link came from a human 'same' on ref work 21.
    f.state.assertions.push({
      id: 80n, lk: "listing", li: R, rk: "ref_work", ri: 21n,
      relation: "same", level: "work", reason: null,
    });
    f.state.nextId = 81n;
    await assertIdentity(f.deps, sameLocal(R, 11n));
    expect(groupOf(f.state, R)).toEqual([B, R]);
    const again = await rederiveListing(f.deps, R, "sweep");
    expect(again.linkStatus).toBe("unchanged");
    expect(f.state.links.get(R)).toMatchObject({ work: null, local: 11n });
  });

  it("item 38: a listing 'same' between two unlinked listings mints both and groups them", async () => {
    const X = 7n;
    const Y = 8n;
    const f = residueFake({ links: [], localWorks: [] });
    const out = await assertIdentity(f.deps, { ...notSameListing(X, Y), relation: "same" });
    expect(out.mintedLocalWorkId).toBe(500n);
    expect(f.state.links.get(X)?.local).toBe(f.state.links.get(Y)?.local);
    expect(groupOf(f.state, X)).toEqual([X, Y]);
    const mints = d40(f.state);
    expect(mints.map((e) => e["listing_id"])).toEqual([X, Y]);
    expect(mints.every((e) => (e["manifest"] as Record<string, unknown>)["via"] === "listing_same")).toBe(true);
  });

  it("item 38: with a ref-linked endpoint the pair is ignored, so the other side's mint rolls back", async () => {
    const X = 7n;
    const f = residueFake({ links: [[R, refLink()]], localWorks: [] });
    const out = await assertIdentity(f.deps, { ...notSameListing(X, R), relation: "same" });
    expect(f.state.links.get(R)).toEqual(refLink());
    expect(f.state.links.has(X)).toBe(false);
    expect(f.state.localWorks.size).toBe(0);
    expect(out.mintedLocalWorkId).toBeNull();
    expect(out.residue?.ignored.map((i) => i.reason)).toContain("endpoint_not_residue");
    expect(d40(f.state)).toHaveLength(0);
    // The human judgement is still recorded, once.
    expect(f.state.assertions).toHaveLength(1);
    expect(f.state.assertions[0]).toMatchObject({ li: X, rk: "listing", ri: R, relation: "same" });
  });

  it("item 38: if a link moves under the mint guard, the 'same' is recorded alone", async () => {
    const X = 7n;
    const Y = 8n;
    const f = residueFake({ links: [], localWorks: [], failMintFor: Y });
    const out = await assertIdentity(f.deps, { ...notSameListing(X, Y), relation: "same" });
    expect(out.mintedLocalWorkId).toBeNull();
    expect(f.state.localWorks.size).toBe(0);
    expect(f.state.links.size).toBe(0);
    expect(d40(f.state)).toHaveLength(0);
    expect(f.state.assertions).toHaveLength(1);
    expect(f.state.assertions[0]).toMatchObject({ li: X, rk: "listing", ri: Y, relation: "same" });
  });

  it("item 38: a listing 'not_same' mints nothing and rejects the pair's proposed evidence", async () => {
    const X = 7n;
    const Y = 8n;
    const f = residueFake({ links: [], localWorks: [] });
    await assertIdentity(f.deps, notSameListing(X, Y));
    expect(f.state.localWorks.size).toBe(0);
    expect(f.state.rejectedPairs).toEqual([[X, Y]]);
  });

  it("a 'listing' candidate cannot name the listing itself", async () => {
    const f = fresh();
    await expect(
      assertIdentity(f.deps, { ...notSameListing(A, A) }),
    ).rejects.toThrow("itself");
    expect(f.state.assertions).toHaveLength(0);
  });
});
