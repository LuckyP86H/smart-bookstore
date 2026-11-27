import { describe, expect, it } from "vitest";

import type { QueryRow, QueryRunner, TransactionRunner } from "./client";
import { rejoinWorkForDemo, splitWorkForDemo } from "./demo";
import { identityEventRecord } from "./receipts";

// A stateful fake for the reversibility demo: one synthetic fixture
// work ("Refactoring", projection 9 / ref work 31) with two member
// listings (61, 62) and one verified review each — ratings 5 and 2,
// so the merged aggregate is count 2 / mean 3.5, and splitting
// listing 62 off must un-merge it to count 1 / mean 5 on the original
// work and count 1 / mean 2 on the new local work. The fake applies
// the demo's listing_links updates to its own link state, so the
// before/after GetWork reads run the REAL getWork over the mutated
// state — the same rollup the Postgres gate proves at SQL level.
interface LinkState {
  edition: bigint | null;
  work: bigint | null;
  local: bigint | null;
  status: string;
}

interface FakeState {
  links: Map<bigint, LinkState>;
  projections: Map<
    bigint,
    { workRef: bigint | null; local: bigint | null; title: string }
  >;
  synthetic: Map<bigint, boolean>;
  assertions: number;
  rightAssertions: number;
  events: { text: string; values: unknown[] }[];
  calls: string[];
}

const REVIEWS = [
  { id: 201n, listing: 61n, rating: 5 },
  { id: 202n, listing: 62n, rating: 2 },
];

function makeFake(): { state: FakeState; run: QueryRunner; begin: TransactionRunner } {
  const state: FakeState = {
    links: new Map([
      [61n, { edition: 41n, work: 31n, local: null, status: "automatic" }],
      [62n, { edition: 41n, work: 31n, local: null, status: "automatic" }],
    ]),
    projections: new Map([[9n, { workRef: 31n, local: null, title: "Refactoring" }]]),
    synthetic: new Map([
      [61n, true],
      [62n, true],
    ]),
    assertions: 0,
    rightAssertions: 0,
    events: [],
    calls: [],
  };

  const membersOf = (workRef: unknown, local: unknown): bigint[] =>
    [...state.links.entries()]
      .filter(
        ([, l]) =>
          l.work === (workRef as bigint | null) &&
          l.local === (local as bigint | null),
      )
      .map(([id]) => id);

  const run: QueryRunner = async (text, values) => {
    state.calls.push(text);
    // --- demo.ts reads/writes ---
    if (text.includes("FROM public.works WHERE id = $1")) {
      const p = state.projections.get(values[0] as bigint);
      if (!p) return [];
      return [
        {
          id: values[0],
          work_ref_id: p.workRef,
          local_work_id: p.local,
          title: p.title,
          author_display: "Martin Fowler",
          categories: ["Computers"],
        },
      ] as QueryRow[];
    }
    if (text.includes("FROM public.listing_links ll")) {
      return membersOf(values[0], values[1]).map((id) => {
        const l = state.links.get(id);
        return {
          listing_id: id,
          edition_ref_id: l?.edition ?? null,
          work_ref_id: l?.work ?? null,
          local_work_id: l?.local ?? null,
          status: l?.status ?? null,
          is_synthetic: state.synthetic.get(id) ?? false,
        };
      }) as QueryRow[];
    }
    if (text.includes("FROM public.assertions")) {
      // The real fence counts a listing named on EITHER side of an
      // assertion; the fake mirrors that when the query does too.
      const n = text.includes("right_kind")
        ? state.assertions + state.rightAssertions
        : state.assertions;
      return [{ n }] as QueryRow[];
    }
    if (text.includes("INSERT INTO public.local_works")) {
      return [{ id: 71n }] as QueryRow[];
    }
    if (text.includes("INSERT INTO public.works")) {
      state.projections.set(10n, {
        workRef: null,
        local: 71n,
        title: "Refactoring",
      });
      return [{ id: 10n }] as QueryRow[];
    }
    if (text.includes("UPDATE public.listing_links") && text.includes("SET edition_ref_id = NULL")) {
      const listing = values[1] as bigint;
      const l = state.links.get(listing);
      if (l) {
        l.edition = null;
        l.work = null;
        l.local = values[0] as bigint;
      }
      return [];
    }
    if (text.includes("SELECT is_synthetic FROM public.books")) {
      return [
        { is_synthetic: state.synthetic.get(values[0] as bigint) ?? false },
      ] as QueryRow[];
    }
    if (text.includes("FROM public.identity_events") && text.includes("group_split")) {
      const listing = values[0] as bigint;
      const ev = [...state.events]
        .map((e) => identityEventRecord(e.text, e.values))
        .reverse()
        .find(
          (e) =>
            e["event_type"] === "group_split" &&
            (e["listing_id"] as bigint) === listing,
        );
      if (!ev) return [];
      return [
        { from_state: ev["from_state"], manifest: ev["manifest"] },
      ] as QueryRow[];
    }
    if (text.includes("SELECT edition_ref_id, work_ref_id, local_work_id, status")) {
      const l = state.links.get(values[0] as bigint);
      if (!l) return [];
      return [
        {
          edition_ref_id: l.edition,
          work_ref_id: l.work,
          local_work_id: l.local,
          status: l.status,
        },
      ] as QueryRow[];
    }
    if (text.includes("UPDATE public.listing_links") && text.includes("SET edition_ref_id = $1")) {
      const l = state.links.get(values[3] as bigint);
      if (l) {
        l.edition = values[0] as bigint | null;
        l.work = values[1] as bigint | null;
        l.local = values[2] as bigint | null;
      }
      return [];
    }
    if (text.includes("COUNT(*) AS n FROM public.listing_links WHERE local_work_id")) {
      const n = [...state.links.values()].filter(
        (l) => l.local === (values[0] as bigint),
      ).length;
      return [{ n }] as QueryRow[];
    }
    if (text.includes("DELETE FROM public.works")) {
      for (const [id, p] of state.projections) {
        if (p.local === (values[0] as bigint)) state.projections.delete(id);
      }
      return [];
    }
    if (text.includes("DELETE FROM public.local_works")) {
      return [];
    }
    if (text.includes("INSERT INTO public.identity_events")) {
      state.events.push({ text, values: values as unknown[] });
      return [];
    }
    // --- getWork reads (real module, stubbed rows) ---
    if (text.includes("FROM works wk WHERE")) {
      const p = state.projections.get(values[0] as bigint);
      if (!p) return [];
      return [
        {
          id: values[0],
          work_ref_id: p.workRef,
          local_work_id: p.local,
          title: p.title,
          author_display: "Martin Fowler",
          categories: ["Computers"],
          summary_en: null,
          summary_zh: null,
        },
      ] as QueryRow[];
    }
    if (text.includes("AS review_count")) {
      return membersOf(values[0], values[1]).map((id) => ({
        listing_id: id,
        store_id: 1n,
        store_name: id === 61n ? "demo-store-a" : "demo-store-b",
        isbn: "9780134757599",
        price: id === 61n ? "30.00" : "25.00",
        stock_quantity: 2,
        average_rating: id === 61n ? "5.00" : "2.00",
        total_sold: 1,
        is_synthetic: true,
        categories: [],
        edition_ref_id: state.links.get(id)?.edition ?? null,
        review_count: REVIEWS.filter((r) => r.listing === id).length,
      })) as QueryRow[];
    }
    if (text.includes("verified_purchase")) {
      const members = new Set(membersOf(values[0], values[1]));
      return REVIEWS.filter((r) => members.has(r.listing)).map((r) => {
        const edition = state.links.get(r.listing)?.edition ?? null;
        return {
          id: r.id,
          book_id: r.listing,
          customer_id: 3n,
          customer_name: "customer",
          rating: r.rating,
          review_text: "fixture review",
          created_at: new Date("2026-11-01T00:00:00Z"),
          listing_id: r.listing,
          store_name: r.listing === 61n ? "demo-store-a" : "demo-store-b",
          is_synthetic: true,
          edition_ref_id: edition,
          verified_purchase: true,
          edition_title: edition === null ? null : "Refactoring",
          edition_publisher: edition === null ? null : "Addison-Wesley",
          edition_year: edition === null ? null : 2018,
          edition_isbn13: edition === null ? null : "9780134757599",
        };
      }) as QueryRow[];
    }
    if (text.includes("FROM ref_editions")) {
      if (values[0] === 31n) {
        return [
          {
            id: 41n,
            title: "Refactoring",
            publisher: "Addison-Wesley",
            publish_year: 2018,
            language: "eng",
            page_count: 448,
            isbn13: "9780134757599",
          },
        ] as QueryRow[];
      }
      return [];
    }
    return [];
  };
  const begin: TransactionRunner = async (fn) => fn(run);
  return { state, run, begin };
}

describe("reversibility demo (Step 7 gate)", () => {
  it("splits a fixture work: the merged review set un-merges with exact denominators", async () => {
    const { state, run, begin } = makeFake();
    const result = await splitWorkForDemo(
      { run, begin, enabled: true },
      9n,
      [62n],
    );
    // Before: merged — 2 reviews, mean 3.5.
    expect(result.before.reviewCount).toBe(2);
    expect(result.before.meanRating).toBe(3.5);
    // After: the original work keeps listing 61's review only.
    expect(result.after.reviewCount).toBe(1);
    expect(result.after.meanRating).toBe(5);
    // The split-off work carries listing 62's review, exactly.
    expect(result.splitWork.reviewCount).toBe(1);
    expect(result.splitWork.meanRating).toBe(2);
    expect(result.splitWork.workId).toBe(10n);
    expect(result.assertionsCount).toBe(0);
    // One group_split receipt; no assertion was written, ever.
    expect(
      state.events.filter(
        (e) => identityEventRecord(e.text, e.values)["event_type"] === "group_split",
      ),
    ).toHaveLength(1);
    // Same columns as the pre-H3 inline INSERT.
    expect(Object.keys(identityEventRecord(state.events[0].text, state.events[0].values))).toEqual([
      "listing_id", "local_work_id", "event_type", "actor", "from_state", "to_state", "manifest",
    ]);
    for (const text of state.calls) {
      expect(text).not.toContain("INSERT INTO public.assertions");
      expect(text).not.toContain("UPDATE public.assertions");
      expect(text).not.toContain("DELETE FROM public.assertions");
      expect(text).not.toContain("INSERT INTO public.reviews");
      expect(text).not.toContain("DELETE FROM public.reviews");
    }
  });

  it("rejoin restores the merged set and the exact prior edition link", async () => {
    const { state, run, begin } = makeFake();
    await splitWorkForDemo({ run, begin, enabled: true }, 9n, [62n]);
    const result = await rejoinWorkForDemo(
      { run, begin, enabled: true },
      9n,
      [62n],
    );
    expect(result.before.reviewCount).toBe(1);
    expect(result.after.reviewCount).toBe(2);
    expect(result.after.meanRating).toBe(3.5);
    // The link is byte-for-byte the pre-split one, edition included.
    expect(state.links.get(62n)).toEqual({
      edition: 41n,
      work: 31n,
      local: null,
      status: "automatic",
    });
    // The emptied demo local work was cleaned up.
    expect(state.projections.has(10n)).toBe(false);
    expect(
      state.events.filter(
        (e) => identityEventRecord(e.text, e.values)["event_type"] === "group_merge",
      ),
    ).toHaveLength(1);
  });

  it("refuses when an assertion names the moving listing on its right side", async () => {
    const fake = makeFake();
    // Left side names no moving listing; only the right side does.
    // The pre-fix left-only fence counted 0 here and let the split
    // proceed — the both-sides fence must refuse.
    fake.state.assertions = 0;
    fake.state.rightAssertions = 1;
    await expect(
      splitWorkForDemo(
        { run: fake.run, begin: fake.begin, enabled: true },
        9n,
        [62n],
      ),
    ).rejects.toThrow(/assertion/);
    // Nothing was split off.
    expect(fake.state.links.get(62n)?.local).toBeNull();
    expect(fake.state.events).toHaveLength(0);
  });

  it("refuses when disabled, on non-synthetic members, with assertions, and on a full move", async () => {
    const disabled = makeFake();
    await expect(
      splitWorkForDemo(
        { run: disabled.run, begin: disabled.begin, enabled: false },
        9n,
        [62n],
      ),
    ).rejects.toThrow(/disabled/);

    const real = makeFake();
    real.state.synthetic.set(62n, false);
    await expect(
      splitWorkForDemo({ run: real.run, begin: real.begin, enabled: true }, 9n, [62n]),
    ).rejects.toThrow(/non-synthetic/);

    const asserted = makeFake();
    asserted.state.assertions = 1;
    await expect(
      splitWorkForDemo(
        { run: asserted.run, begin: asserted.begin, enabled: true },
        9n,
        [62n],
      ),
    ).rejects.toThrow(/assertion/);

    const all = makeFake();
    await expect(
      splitWorkForDemo(
        { run: all.run, begin: all.begin, enabled: true },
        9n,
        [61n, 62n],
      ),
    ).rejects.toThrow(/splitting every member/);
  });
});
