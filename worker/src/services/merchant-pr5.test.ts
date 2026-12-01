import { describe, expect, it } from "vitest";

import { createTestDoubleCredentialChecker } from "../auth/test-double";
import { serveConnectRequest } from "../connect-app";
import type { QueryRunner, QueryValue } from "../db/client";
import type { Env } from "../env";

// Router-level PR 5 coverage: Path B's feature flag (ships dark),
// the assisted-entry candidate round trip, and AssertIdentity's
// validation. The DB logic itself is covered in db/pathb.test.ts.

const ENV = { GOOGLE_BOOKS_API_KEY: undefined } as unknown as Env;
const MERCHANT = ["merchant1", "password1"] as const;

function rpc(method: string, body: unknown): Request {
  const headers = new Headers({ "content-type": "application/json" });
  headers.set(
    "authorization",
    `Basic ${btoa(`${MERCHANT[0]}:${MERCHANT[1]}`)}`,
  );
  return new Request(`https://worker.test/bookstore.v1.MerchantService/${method}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

const WEIGHTS = {
  identifier: { agree: 3, disjoint: -3, missing: 0 },
  title: { high: 10, mid: 5, low: 1, none: 0, missing: 0 },
  author: { agree: 5, alias: 4, partial: 2, conflict: 0, missing: 0 },
  year: { exact: 1, near: 0, far: 0, distant: 0, missing: 0 },
  publisher: { agree: 1, disagree: 0, missing: 0 },
  language: { same: 1, overlap: 0, disjoint: 0, missing: 0 },
  pages: { exact: 1, near: 0, far: 0, missing: 0 },
};

function makeRun(
  calls: { text: string; values: QueryValue[] }[],
  opts: { editionWorkRefId?: bigint | null; editions?: Record<string, unknown>[] } = {},
) {
  const run: QueryRunner = async (text, values) => {
    calls.push({ text, values });
    if (text.includes("FROM public.model_versions WHERE name")) {
      return [
        { id: 5n, weights: WEIGHTS, thresholds: { upper: null, lower: -1 } },
      ] as never;
    }
    if (text.includes("FROM public.ref_editions e")) {
      if (opts.editions) return opts.editions as never;
      return [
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
      ] as never;
    }
    if (text.includes("FROM public.pathb_bands")) {
      return [
        {
          identifier_band: "missing",
          title_band: "high",
          author_band: "agree",
          year_band: "exact",
          publisher_band: "agree",
          language_band: "same",
          pages_band: "missing",
          work_veto: [],
          edition_veto: [],
        },
      ] as never;
    }
    if (text.includes("SELECT work_ref_id FROM public.ref_editions WHERE id")) {
      // The double can now carry a NULL work id (F4, polish round):
      // ref_editions.work_ref_id is nullable, and a proposal /
      // candidate edition may legitimately have no work yet.
      return [
        {
          work_ref_id:
            "editionWorkRefId" in opts ? opts.editionWorkRefId : 21n,
        },
      ] as never;
    }
    if (text.includes("INSERT INTO ai_runs")) return [{ id: 42 }] as never;
    if (text.includes("UPDATE ai_runs")) return [{ id: 42 }] as never;
    if (text.includes("INSERT INTO public.evidence")) {
      return [{ id: 7n }] as never;
    }
    return [] as never;
  };
  return run;
}

const SUGGEST_BODY = {
  listingId: "0",
  title: "Effective Java",
  author: "Joshua Bloch",
  publisher: "Addison-Wesley",
  publicationYear: 2018,
  pageCount: 412,
  language: "en",
};

describe("Path B RPCs — feature flag ships dark", () => {
  it("Suggest answers enabled=false and no candidates when the flag is off", async () => {
    const calls: { text: string; values: QueryValue[] }[] = [];
    const response = await serveConnectRequest(
      rpc("SuggestIdentityCandidates", SUGGEST_BODY),
      ENV,
      makeRun(calls),
      { checker: createTestDoubleCredentialChecker() },
    );
    expect(response.status).toBe(200);
    const json = (await response.json()) as { [key: string]: any };
    expect(json.enabled ?? false).toBe(false);
    expect(json.candidates ?? []).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("AssertIdentity refuses to write while serving is dark", async () => {
    const calls: { text: string; values: QueryValue[] }[] = [];
    const response = await serveConnectRequest(
      rpc("AssertIdentity", {
        listingId: "55",
        candidateKind: "ref_edition",
        candidateId: "11",
        relation: "same",
        level: "edition",
      }),
      ENV,
      makeRun(calls),
      { checker: createTestDoubleCredentialChecker() },
    );
    expect(response.status).not.toBe(200);
    const json = (await response.json()) as { [key: string]: any };
    expect(json.code).toBe("failed_precondition");
  });
});

describe("Path B RPCs — enabled", () => {
  it("assisted entry preview returns ranked candidates in one round trip and writes nothing", async () => {
    const calls: { text: string; values: QueryValue[] }[] = [];
    const run = makeRun(calls);
    const response = await serveConnectRequest(
      rpc("SuggestIdentityCandidates", SUGGEST_BODY),
      ENV,
      run,
      {
        checker: createTestDoubleCredentialChecker(),
        begin: async (fn) => fn(run),
        pathbEnabled: true,
      },
    );
    expect(response.status).toBe(200);
    const json = (await response.json()) as { [key: string]: any };
    expect(json.enabled).toBe(true);
    expect(json.candidates).toHaveLength(1);
    expect(json.candidates[0]).toMatchObject({
      editionId: "11",
      workId: "21",
      outcome: "proposed",
      titleBand: "high",
      authorBand: "agree",
    });
    // Preview (listing_id 0) writes no evidence.
    expect(
      calls.some((c) => c.text.includes("INSERT INTO public.evidence")),
    ).toBe(false);
  });

  it("ListReviewBand clamps the limit into [1, 100] (a raw -1 would be LIMIT ALL)", async () => {
    for (const [given, expected] of [[-1, 1], [5000, 100], [7, 7]] as const) {
      const calls: { text: string; values: QueryValue[] }[] = [];
      const run = makeRun(calls);
      const response = await serveConnectRequest(
        rpc("ListReviewBand", { limit: given }),
        ENV,
        run,
        {
          checker: createTestDoubleCredentialChecker(),
          begin: async (fn) => fn(run),
          pathbEnabled: true,
        },
      );
      expect(response.status).toBe(200);
      const bandCall = calls.find((c) =>
        c.text.includes("FROM public.evidence ev"),
      );
      expect(bandCall?.values[0]).toBe(expected);
    }
  });

  it("ListReviewBand serialises a listing↔listing proposal's other listing (§16.6 item 38)", async () => {
    const base = makeRun([]);
    const run: QueryRunner = async (text, values) => {
      if (text.includes("FROM public.evidence ev")) {
        return [
          {
            evidence_id: 9n, listing_id: 55n,
            listing_title: "Effective Java", listing_author: "Joshua Bloch",
            edition_id: null, work_id: null, work_title: null,
            total_score: 12.5, bands: { title_band: "high", work_veto: [] },
            created_at: new Date("2026-11-28T00:00:00Z"),
            candidate_listing_id: 70n,
            candidate_listing_title: "Effective Java (3rd ed.)",
            candidate_listing_author: "J. Bloch",
          },
        ] as never;
      }
      return base(text, values);
    };
    const response = await serveConnectRequest(
      rpc("ListReviewBand", { limit: 10 }),
      ENV,
      run,
      {
        checker: createTestDoubleCredentialChecker(),
        begin: async (fn) => fn(run),
        pathbEnabled: true,
      },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { proposals: Record<string, unknown>[] };
    expect(body.proposals).toHaveLength(1);
    expect(body.proposals[0]).toMatchObject({
      evidenceId: "9",
      listingId: "55",
      candidateListingId: "70",
      candidateListingTitle: "Effective Java (3rd ed.)",
      candidateListingAuthor: "J. Bloch",
    });
    // A listing pair has no reference candidate: proto3 JSON omits the zeros.
    expect(body.proposals[0]["editionId"]).toBeUndefined();
    expect(body.proposals[0]["workId"]).toBeUndefined();
  });

  it("AssertIdentity rejects non-positive listing/candidate ids as invalid_argument", async () => {
    for (const body of [
      { listingId: "0", candidateKind: "ref_edition", candidateId: "11", relation: "same", level: "edition" },
      { listingId: "55", candidateKind: "ref_edition", candidateId: "0", relation: "same", level: "edition" },
      { listingId: "55", candidateKind: "ref_work", candidateId: "-3", relation: "same", level: "work" },
    ]) {
      const calls: { text: string; values: QueryValue[] }[] = [];
      const run = makeRun(calls);
      const response = await serveConnectRequest(
        rpc("AssertIdentity", body),
        ENV,
        run,
        {
          checker: createTestDoubleCredentialChecker(),
          begin: async (fn) => fn(run),
          pathbEnabled: true,
        },
      );
      expect(response.status).toBe(400);
      const json = (await response.json()) as { [key: string]: any };
      expect(json.code).toBe("invalid_argument");
      expect(
        calls.some((c) => c.text.includes("INSERT INTO public.assertions")),
      ).toBe(false);
    }
  });

  it("AssertIdentity rejects a candidate that does not exist, before writing", async () => {
    const calls: { text: string; values: QueryValue[] }[] = [];
    const run: QueryRunner = async (text, values) => {
      calls.push({ text, values });
      return [] as never; // every lookup misses
    };
    const response = await serveConnectRequest(
      rpc("AssertIdentity", {
        listingId: "55",
        candidateKind: "ref_work",
        candidateId: "999",
        relation: "same",
        level: "work",
      }),
      ENV,
      run,
      {
        checker: createTestDoubleCredentialChecker(),
        begin: async (fn) => fn(run),
        pathbEnabled: true,
      },
    );
    expect(response.status).toBe(400);
    const json = (await response.json()) as { [key: string]: any };
    expect(json.code).toBe("invalid_argument");
    expect(
      calls.some((c) => c.text.includes("INSERT INTO public.assertions")),
    ).toBe(false);
  });

  it("AssertIdentity refuses 'same' on an edition whose work is NULL, before any write (F4)", async () => {
    const calls: { text: string; values: QueryValue[] }[] = [];
    const run = makeRun(calls, { editionWorkRefId: null });
    const response = await serveConnectRequest(
      rpc("AssertIdentity", {
        listingId: "55",
        candidateKind: "ref_edition",
        candidateId: "11",
        relation: "same",
        level: "edition",
      }),
      ENV,
      run,
      {
        checker: createTestDoubleCredentialChecker(),
        begin: async (fn) => fn(run),
        pathbEnabled: true,
      },
    );
    expect(response.status).toBe(400);
    const json = (await response.json()) as { [key: string]: any };
    expect(json.code).toBe("invalid_argument");
    // No assertion or link writes occur on this refusal.
    expect(
      calls.some((c) => c.text.includes("INSERT INTO public.assertions")),
    ).toBe(false);
    expect(
      calls.some((c) => c.text.includes("INSERT INTO public.listing_links")),
    ).toBe(false);
    expect(
      calls.some((c) => c.text.includes("INSERT INTO public.identity_events")),
    ).toBe(false);
  });

  it("AssertIdentity validates its enums before touching the DB", async () => {
    const calls: { text: string; values: QueryValue[] }[] = [];
    const run = makeRun(calls);
    const response = await serveConnectRequest(
      rpc("AssertIdentity", {
        listingId: "55",
        candidateKind: "ref_edition",
        candidateId: "11",
        relation: "maybe",
        level: "edition",
      }),
      ENV,
      run,
      {
        checker: createTestDoubleCredentialChecker(),
        begin: async (fn) => fn(run),
        pathbEnabled: true,
      },
    );
    expect(response.status).toBe(400);
    const json = (await response.json()) as { [key: string]: any };
    expect(json.code).toBe("invalid_argument");
  });
});

// §16.6 item 7: the RPC accepts candidate_kind 'listing' (a
// listing↔listing assertion, the input residue grouping reads).
describe("AssertIdentity — candidate_kind 'listing' (WP-H3)", () => {
  const assertListing = async (
    run: QueryRunner,
    body: Record<string, string>,
  ): Promise<Response> =>
    serveConnectRequest(
      rpc("AssertIdentity", {
        listingId: "55",
        candidateKind: "listing",
        candidateId: "56",
        relation: "same",
        level: "work",
        ...body,
      }),
      ENV,
      run,
      {
        checker: createTestDoubleCredentialChecker(),
        begin: async (fn) => fn(run),
        pathbEnabled: true,
      },
    );

  it("writes a listing↔listing assertion and runs the residue derivation", async () => {
    const calls: { text: string; values: QueryValue[] }[] = [];
    const run: QueryRunner = async (text, values) => {
      calls.push({ text, values });
      if (text.includes("SELECT id FROM public.books WHERE id")) {
        return [{ id: values[0] }] as never;
      }
      if (text.includes("INSERT INTO public.assertions")) {
        return [{ id: 300n }] as never;
      }
      // Item 38: both listings are unlinked here (no listing_links
      // row), so each is minted a singleton residue local work first.
      if (text.includes("SELECT title, author FROM public.books WHERE id")) {
        return [{ title: `T${values[0]}`, author: "A" }] as never;
      }
      if (text.includes("INSERT INTO public.local_works")) {
        return [{ id: 900n + BigInt(calls.filter((c) => c.text.includes("INSERT INTO public.local_works")).length) }] as never;
      }
      if (text.includes("INSERT INTO public.listing_links")) {
        return [{ listing_id: values[0] }] as never;
      }
      return [] as never;
    };
    const response = await assertListing(run, {});
    expect(response.status).toBe(200);
    const mints = calls.filter((c) => c.text.includes("INSERT INTO public.listing_links"));
    expect(mints.map((c) => c.values[0])).toEqual([55n, 56n]);
    const json = (await response.json()) as { [key: string]: any };
    expect(json.assertionId).toBe("300");
    const insert = calls.find((c) => c.text.includes("INSERT INTO public.assertions"));
    expect(insert?.values.slice(0, 3)).toEqual([55n, "listing", 56n]);
    // The residue derivation read its listing↔listing input in the same call.
    expect(
      calls.some((c) =>
        c.text.includes("WHERE left_kind = 'listing' AND right_kind = 'listing'"),
      ),
    ).toBe(true);
  });

  it("refuses a self pair before any lookup or write", async () => {
    const calls: { text: string; values: QueryValue[] }[] = [];
    const run: QueryRunner = async (text, values) => {
      calls.push({ text, values });
      return [] as never;
    };
    const response = await assertListing(run, { candidateId: "55" });
    expect(response.status).toBe(400);
    const json = (await response.json()) as { [key: string]: any };
    expect(json.code).toBe("invalid_argument");
    expect(calls).toHaveLength(0);
  });

  it("refuses a candidate listing that does not exist", async () => {
    const calls: { text: string; values: QueryValue[] }[] = [];
    const run: QueryRunner = async (text, values) => {
      calls.push({ text, values });
      return [] as never;
    };
    const response = await assertListing(run, { candidateId: "999" });
    expect(response.status).toBe(400);
    expect(
      calls.some((c) => c.text.includes("INSERT INTO public.assertions")),
    ).toBe(false);
  });

  it("still refuses an unknown kind", async () => {
    const run: QueryRunner = async () => [] as never;
    const response = await assertListing(run, { candidateKind: "creation" });
    expect(response.status).toBe(400);
    const json = (await response.json()) as { [key: string]: any };
    expect(json.message).toContain("local_work or listing");
  });
});


// Flow (b) in assisted entry (§16.4 item 6): three editions of one work
// that differ by publisher and year, and the merchant typed neither.
const THREE = [
  [11n, "Penguin", 2010],
  [12n, "Vintage", 2015],
  [13n, "Penguin", 2018],
].map(([id, publisher, year]) => ({
  edition_id: id,
  work_id: 21n,
  edition_title: "Effective Java",
  work_title: "Effective Java",
  author_display: "Joshua Bloch",
  isbn13: null,
  publisher,
  publish_year: year,
  language: "eng",
  page_count: null,
  title_trgm: 0.95,
}));

async function suggest(body: Record<string, unknown>) {
  const calls: { text: string; values: QueryValue[] }[] = [];
  const run = makeRun(calls, { editions: THREE });
  const response = await serveConnectRequest(rpc("SuggestIdentityCandidates", body), ENV, run, {
    checker: createTestDoubleCredentialChecker(),
    begin: async (fn) => fn(run),
    pathbEnabled: true,
  });
  expect(response.status).toBe(200);
  return { json: (await response.json()) as { [key: string]: any }, calls };
}

const BARE = { listingId: "0", title: "Effective Java", author: "Joshua Bloch", language: "en" };

describe("Suggest — flow (b) question in assisted entry", () => {
  it("asks the field that best splits the proposed editions (year: E = 1)", async () => {
    const { json, calls } = await suggest(BARE);
    expect(json.candidates).toHaveLength(3);
    expect(json.question).toMatchObject({ field: "publish_year", candidateCount: 3 });
    expect(json.question.options.map((o: any) => o.valueKey)).toEqual(["2010", "2015", "2018"]);
    expect(json.question.questionZh).toContain("出版年份");
    expect(calls.some((c) => c.text.includes("INSERT INTO public.evidence"))).toBe(false);
  });

  it("never asks a facet the merchant already typed", async () => {
    const { json } = await suggest({ ...BARE, publicationYear: 2018 });
    expect(json.question.field).toBe("publisher");
  });

  it("an answer narrows the candidates; one left means no question", async () => {
    const { json } = await suggest({
      ...BARE,
      answers: [{ field: "publish_year", valueKey: "2015" }],
    });
    expect(json.candidates.map((c: any) => c.editionId)).toEqual(["12"]);
    expect(json.question).toBeUndefined();
  });

  it("\"can't tell\" narrows nothing and moves to the next field", async () => {
    const { json } = await suggest({ ...BARE, answers: [{ field: "publish_year", valueKey: "" }] });
    expect(json.candidates).toHaveLength(3);
    expect(json.question.field).toBe("publisher");
  });

  it("ignores answers naming no copyright field", async () => {
    const { json } = await suggest({ ...BARE, answers: [{ field: "price", valueKey: "9" }] });
    expect(json.candidates).toHaveLength(3);
    expect(json.question.field).toBe("publish_year");
  });

  it("a resolve with a listing id asks nothing (the question is for the form only)", async () => {
    const { json } = await suggest({ ...BARE, listingId: "55" });
    expect(json.question).toBeUndefined();
  });
});
