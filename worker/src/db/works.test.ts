import { describe, expect, it } from "vitest";

import type { QueryRow, QueryRunner } from "./client";
import { getWork } from "./works";

// The Step 7 gate fixture (plan §9): a MULTI-STORE work — Effective
// Java listed by three stores (one of them synthetic) across two
// editions, with three reviews (one per listing) whose sales-ledger
// verification MIXED: reviews 93 and 91 have a recorded sale behind
// them, review 92 does not (it models a row that arrived outside
// AddReview, which would have refused it). Every aggregate below is
// asserted EXACTLY, denominators included:
//   all reviews:      count 3, mean (4+3+5)/3 = 4.0
//   verified subset:  count 2, mean (4+5)/2   = 4.5
//   price spread:     39.50 .. 54.99 over 3 offers
// Reviews are stubbed in SQL order (created_at DESC, id DESC): the
// merged set's ORDER is part of the gate.
const PROJECTION = {
  id: 7n,
  work_ref_id: 21n,
  local_work_id: null,
  title: "Effective Java",
  author_display: "Joshua Bloch",
  categories: ["Computers"],
  summary_en: "The classic Java best-practices book.",
  summary_zh: "Java 最佳实践经典。",
};

const OFFERS = [
  {
    listing_id: 55n,
    store_id: 1n,
    store_name: "merchant1",
    isbn: "9780134685991",
    price: "54.99",
    stock_quantity: 3,
    average_rating: "5.00",
    total_sold: 4,
    is_synthetic: false,
    categories: ["Programming"],
    edition_ref_id: 11n,
    review_count: 1,
  },
  {
    listing_id: 56n,
    store_id: 2n,
    store_name: "seed-merchant-b",
    isbn: "9780134685991",
    price: "39.50",
    stock_quantity: 7,
    average_rating: "3.00",
    total_sold: 0,
    is_synthetic: true,
    categories: [],
    edition_ref_id: 11n,
    review_count: 1,
  },
  {
    listing_id: 57n,
    store_id: 3n,
    store_name: "merchant2",
    isbn: "9780321356680",
    price: "47.00",
    stock_quantity: 5,
    average_rating: "4.00",
    total_sold: 2,
    is_synthetic: false,
    categories: [],
    edition_ref_id: 12n,
    review_count: 1,
  },
];

const EDITIONS = [
  {
    id: 11n,
    title: "Effective Java",
    publisher: "Addison-Wesley",
    publish_year: 2018,
    language: "eng",
    page_count: 412,
    isbn13: "9780134685991",
  },
  {
    id: 12n,
    title: "Effective Java",
    publisher: "Addison-Wesley",
    publish_year: 2008,
    language: "eng",
    page_count: 346,
    isbn13: "9780321356680",
  },
];

// SQL order: created_at DESC, id DESC → 93 (Nov 3), 92 (Nov 2), 91 (Nov 1).
const REVIEWS = [
  {
    id: 93n,
    book_id: 57n,
    customer_id: 4n,
    customer_name: "customer2",
    rating: 4,
    review_text: "Second edition still holds up.",
    created_at: new Date("2026-11-03T00:00:00Z"),
    listing_id: 57n,
    store_name: "merchant2",
    is_synthetic: false,
    edition_ref_id: 12n,
    verified_purchase: true,
    edition_title: "Effective Java",
    edition_publisher: "Addison-Wesley",
    edition_year: 2008,
    edition_isbn13: "9780321356680",
  },
  {
    id: 92n,
    book_id: 56n,
    customer_id: 3n,
    customer_name: "customer",
    rating: 3,
    review_text: "Demo copy was fine.",
    created_at: new Date("2026-11-02T00:00:00Z"),
    listing_id: 56n,
    store_name: "seed-merchant-b",
    is_synthetic: true,
    edition_ref_id: 11n,
    verified_purchase: false,
    edition_title: "Effective Java",
    edition_publisher: "Addison-Wesley",
    edition_year: 2018,
    edition_isbn13: "9780134685991",
  },
  {
    id: 91n,
    book_id: 55n,
    customer_id: 3n,
    customer_name: "customer",
    rating: 5,
    review_text: "Essential.",
    created_at: new Date("2026-11-01T00:00:00Z"),
    listing_id: 55n,
    store_name: "merchant1",
    is_synthetic: false,
    edition_ref_id: 11n,
    verified_purchase: true,
    edition_title: "Effective Java",
    edition_publisher: "Addison-Wesley",
    edition_year: 2018,
    edition_isbn13: "9780134685991",
  },
];

function fixtureRun(overrides: Partial<Record<string, QueryRow[]>> = {}) {
  const run: QueryRunner = async (text) => {
    if (text.includes("IS NOT DISTINCT FROM ll.work_ref_id")) {
      return overrides["projection"] ?? [PROJECTION];
    }
    if (text.includes("FROM works wk WHERE")) {
      return overrides["projection"] ?? [PROJECTION];
    }
    if (text.includes("verified_purchase")) {
      return overrides["reviews"] ?? REVIEWS;
    }
    if (text.includes("AS review_count")) {
      return overrides["offers"] ?? OFFERS;
    }
    if (text.includes("FROM ref_editions")) {
      return overrides["editions"] ?? EDITIONS;
    }
    return [];
  };
  return run;
}

describe("getWork", () => {
  it("merges a multi-store work: offers, editions, reviews, aggregates", async () => {
    const work = await getWork(fixtureRun(), { bookId: 55n });
    expect(work).not.toBeNull();
    if (work === null) return;
    expect(work.workId).toBe(7n);
    expect(work.workRefId).toBe(21n);
    expect(work.title).toBe("Effective Java");
    expect(work.authorDisplay).toBe("Joshua Bloch");
    expect(work.summaryZh).toBe("Java 最佳实践经典。");

    expect(work.offers).toHaveLength(3);
    expect(work.offers[0].storeName).toBe("merchant1");
    expect(work.offers[1].isSynthetic).toBe(true);
    expect(work.offers[2].storeName).toBe("merchant2");
    expect(work.hasSyntheticListings).toBe(true);

    expect(work.editions).toHaveLength(2);
    expect(work.editions[1].publishYear).toBe(2008);

    // Reviews roll up across listings, keeping store attribution.
    expect(work.reviews).toHaveLength(3);
    expect(work.reviews[2].storeName).toBe("merchant1");
    expect(work.reviews[2].review?.rating).toBe(5);
    expect(work.reviews[1].listingId).toBe(56n);
    // §4.4 at review granularity: the synthetic listing's review is
    // flagged, the real ones are not (fix round item 12).
    expect(work.reviews[2].isSynthetic).toBe(false);
    expect(work.reviews[1].isSynthetic).toBe(true);

    // Aggregates with exact denominators.
    expect(work.reviewCount).toBe(3);
    expect(work.meanRating).toBe(4);
    expect(work.minPrice).toBe(39.5);
    expect(work.maxPrice).toBe(54.99);

    // §4.5 read-time union: spine categories + listing categories.
    expect(work.categories).toEqual(["Computers", "Programming"]);
  });

  it("Step 7 fixture: merged reviews are ordered and every denominator is exact", async () => {
    const work = await getWork(fixtureRun(), { workId: 7n });
    expect(work).not.toBeNull();
    if (work === null) return;

    // Merged reviews ordered (created_at DESC, id DESC), across all
    // three member listings.
    expect(work.reviews.map((r) => r.review?.id)).toEqual([93n, 92n, 91n]);
    expect(work.reviews.map((r) => r.storeName)).toEqual([
      "merchant2",
      "seed-merchant-b",
      "merchant1",
    ]);

    // Work axis: all-reviews aggregate AND the verified subset, each
    // with its own exact denominator.
    expect(work.reviewCount).toBe(3);
    expect(work.meanRating).toBe(4);
    expect(work.verifiedReviewCount).toBe(2);
    expect(work.verifiedMeanRating).toBe(4.5);
    expect(work.reviews.map((r) => r.verifiedPurchase)).toEqual([
      true,
      false,
      true,
    ]);

    // Seller axis: each offer carries ITS OWN rating denominator —
    // never blended into the work aggregate (§8 two-axis trust).
    expect(work.offers.map((o) => o.reviewCount)).toEqual([1, 1, 1]);
    expect(work.offers.map((o) => o.averageRating)).toEqual([5, 3, 4]);

    // Edition receipts: each review names the edition it was written
    // about, via its listing's link at read time.
    expect(work.reviews[0].editionYear).toBe(2008);
    expect(work.reviews[0].editionIsbn13).toBe("9780321356680");
    expect(work.reviews[2].editionYear).toBe(2018);
    expect(work.reviews[2].editionPublisher).toBe("Addison-Wesley");
  });

  it("membership is derived membership only: every listing_links query filters status", async () => {
    const seen: string[] = [];
    const base = fixtureRun();
    const run: QueryRunner = async (text, values) => {
      seen.push(text);
      return base(text, values);
    };
    await getWork(run, { bookId: 55n });
    const linkQueries = seen.filter((t) => t.includes("listing_links"));
    expect(linkQueries.length).toBeGreaterThanOrEqual(3);
    for (const q of linkQueries) {
      // 'proposed' is an evidence outcome, never membership (PR 6).
      expect(q).toContain("status IN ('automatic', 'confirmed')");
    }
  });

  it("demo_enabled is reported from the serving option, default off", async () => {
    const off = await getWork(fixtureRun(), { workId: 7n });
    expect(off?.demoEnabled).toBe(false);
    const on = await getWork(fixtureRun(), { workId: 7n }, { demoEnabled: true });
    expect(on?.demoEnabled).toBe(true);
  });

  it("resolves by projection work id as well as by listing id", async () => {
    const work = await getWork(fixtureRun(), { workId: 7n });
    expect(work?.title).toBe("Effective Java");
  });

  it("work_id wins when both selectors are set (fix round item 3)", async () => {
    // The proto comment and resolveProjection agree: workId is checked
    // first. The two selectors name DIFFERENT projections here, so the
    // winner is observable.
    const run: QueryRunner = async (text) => {
      if (text.includes("FROM works wk WHERE")) {
        return [{ ...PROJECTION, id: 7n, title: "Resolved By Work Id" }];
      }
      if (text.includes("IS NOT DISTINCT FROM ll.work_ref_id")) {
        return [{ ...PROJECTION, id: 8n, title: "Resolved By Book Id" }];
      }
      return [];
    };
    const work = await getWork(run, { bookId: 55n, workId: 7n });
    expect(work?.title).toBe("Resolved By Work Id");
    expect(work?.workId).toBe(7n);
  });

  it("returns null for an unlinked listing / unknown work", async () => {
    const run = fixtureRun({ projection: [] });
    expect(await getWork(run, { bookId: 999n })).toBeNull();
    expect(await getWork(run, { workId: 999n })).toBeNull();
    expect(await getWork(run, {})).toBeNull();
  });

  it("handles a local work (no ref editions, no summaries)", async () => {
    const run = fixtureRun({
      projection: [
        {
          ...PROJECTION,
          work_ref_id: null,
          local_work_id: 5n,
          title: "红楼梦",
          author_display: "曹雪芹",
          summary_en: null,
          summary_zh: null,
        },
      ],
      editions: [],
    });
    const work = await getWork(run, { bookId: 55n });
    expect(work?.localWorkId).toBe(5n);
    expect(work?.editions).toHaveLength(0);
    expect(work?.summaryEn).toBe("");
  });
});
