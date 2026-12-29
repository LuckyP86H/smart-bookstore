import { describe, expect, it } from "vitest";

import type { QueryRow, QueryRunner, QueryValue, TransactionRunner } from "./client";
import { LISTING_BANDS_RECIPE, RESCORE_BATCH } from "./pathb";
import { runSweep } from "./sweep";

// Exit-gate item: the sweep re-derives a deliberately orphaned task.
// Fixture story: listing 55 was confirmed to work 21 by an assertion,
// then its link was deleted (orphaned) and a 'rederive' task was left
// claimed with an expired lock. One sweep tick must reclaim the task
// (claim loop) and re-derive the link from the assertion, finishing
// the task 'done' under the F5 guard.
class FakeDb {
  calls: { text: string; values: QueryValue[] }[] = [];
  link: Record<string, unknown> | null = null;
  taskStatus = "claimed";
  taskClaimedBy: string | null = "dead-worker";
  // Configurable reconcile + claim fixtures (nit 11: the reconcile
  // branches and the pathb_resolve execution/fail paths were
  // previously uncovered — only happy-path rederive was tested).
  assertedRows: QueryRow[] = [];
  orphanRows: QueryRow[] = [];
  claimRows: QueryRow[] | null = null;
  listingGone = false;
  claimAttempts = 0;
  evidenceInserts = 0;
  regroupDue = false;
  rescoreDue = false;
  // WP-H5: when set, the 1a reconcile answer is computed from these
  // assertion rows instead of assertedRows. The fake honours the
  // listing↔listing exclusion only if the SQL it is sent carries it,
  // so these tests fail if the filter is dropped from sweep.ts. (The
  // SQL's real semantics are checked against Postgres; see
  // docs/WP-H5-BUILD-LOG.md.)
  assertionFixture: { leftId: bigint; rightKind: string }[] | null = null;

  run: QueryRunner = async (text, values) => {
    this.calls.push({ text, values });
    const rows = (v: unknown): QueryRow[] => v as QueryRow[];
    // Sweep reconcile queries.
    if (text.includes("SELECT DISTINCT a.left_id")) {
      if (this.assertionFixture === null) return rows(this.assertedRows);
      const excludesListing = text.includes("a.right_kind <> 'listing'");
      const ids = new Set<bigint>();
      for (const a of this.assertionFixture) {
        if (excludesListing && a.rightKind === "listing") continue;
        ids.add(a.leftId);
      }
      return rows([...ids].map((id) => ({ listing_id: id })));
    }
    if (text.includes("b.isbn IS NULL")) return rows(this.orphanRows);
    if (text.includes("SELECT 1 AS due") && text.includes("residue_rescore")) {
      return rows(this.rescoreDue ? [{ due: 1 }] : []);
    }
    if (text.includes("SELECT 1 AS due")) return rows(this.regroupDue ? [{ due: 1 }] : []);
    // Claim loop: the orphaned task is reclaimable.
    if (text.includes("WITH picked AS")) {
      this.taskClaimedBy = values[0] as string;
      this.taskStatus = "claimed";
      const picked =
        this.claimRows ??
        [
          {
            id: 7n,
            kind: "rederive",
            listing_id: 55n,
            payload: {},
            priority: 5,
            attempts: 2,
          },
        ];
      const first = picked[0] as { attempts?: number } | undefined;
      this.claimAttempts = first?.attempts ?? 0;
      return rows(picked);
    }
    // F5-guarded fail: status decided by attempts vs the cap, as SQL.
    if (text.includes("UPDATE public.tasks") && text.includes("CASE WHEN attempts")) {
      if (this.taskStatus === "claimed" && this.taskClaimedBy === values[1]) {
        return rows([{ status: this.claimAttempts >= 3 ? "failed" : "pending" }]);
      }
      return rows([]);
    }
    // loadListing for pathb_resolve execution.
    if (text.includes("FROM public.books b") && text.includes("listing_facets")) {
      if (this.listingGone) return rows([]);
      return rows([
        {
          id: 77n,
          title: "Effective Java",
          author: "Joshua Bloch",
          publisher: "Addison-Wesley",
          publication_year: 2018,
          page_count: 412,
          language: "en",
          isbn13: null,
        },
      ]);
    }
    // Path B resolution machinery (minimal: one proposed candidate).
    if (text.includes("FROM public.model_versions WHERE name")) {
      return rows([
        {
          id: 5n,
          weights: {
            identifier: { missing: 0 },
            title: { high: 10 },
            author: { agree: 5 },
            year: { exact: 1 },
            publisher: { agree: 1 },
            language: { same: 1 },
            pages: { missing: 0 },
          },
          thresholds: { upper: null, lower: -1 },
        },
      ]);
    }
    if (text.includes("FROM public.ref_editions e")) {
      return rows([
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
      ]);
    }
    if (text.includes("FROM public.ref_author_aliases")) return rows([]);
    if (text.includes("FROM public.pathb_bands")) {
      return rows([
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
      ]);
    }
    if (text.includes("SELECT right_kind, right_id, relation FROM public.assertions")) {
      return rows([]);
    }
    if (text.includes("SELECT candidate_edition_id, bands FROM public.evidence")) {
      return rows([]);
    }
    if (text.includes("INSERT INTO public.evidence")) {
      this.evidenceInserts += 1;
      return rows([{ id: 9n }]);
    }
    // F5-guarded finish: matches only for the current claimer.
    if (text.includes("UPDATE public.tasks") && text.includes("status = 'done'")) {
      if (this.taskStatus === "claimed" && this.taskClaimedBy === values[1]) {
        this.taskStatus = "done";
        return rows([{ id: 7n }]);
      }
      return rows([]);
    }
    if (text.includes("INSERT INTO public.tasks")) return rows([{ id: 8n }]);
    // Derivation machinery (see pathb.test.ts for the full fake).
    if (text.includes("SELECT id, right_kind, right_id, relation, level FROM public.assertions")) {
      return rows([
        {
          id: 3n,
          right_kind: "ref_edition",
          right_id: 11n,
          relation: "same",
          level: "edition",
        },
      ]);
    }
    if (text.includes("FROM public.listing_links WHERE")) {
      return rows(this.link ? [this.link] : []);
    }
    if (text.includes("SELECT work_ref_id, isbn13 FROM public.ref_editions WHERE id")) {
      return rows([{ work_ref_id: 21n, isbn13: "9780134685991" }]);
    }
    if (text.includes("SELECT id FROM public.evidence WHERE listing_id")) {
      return rows([]);
    }
    if (text.includes("SELECT id FROM public.model_versions")) {
      return rows([{ id: 5n }]);
    }
    if (text.includes("INSERT INTO public.listing_links")) {
      this.link = {
        edition_ref_id: values[1],
        work_ref_id: values[2],
        local_work_id: values[3],
        status: "confirmed",
      };
      return rows([]);
    }
    if (text.includes("INSERT INTO ai_runs")) return rows([{ id: 42 }]);
    if (text.includes("UPDATE ai_runs")) return rows([{ id: 42 }]);
    return rows([]);
  };

  begin: TransactionRunner = async (fn) => fn(this.run);
}

describe("runSweep", () => {
  it("re-derives a deliberately orphaned task and finishes it under F5", async () => {
    const db = new FakeDb();
    const result = await runSweep({
      run: db.run,
      begin: db.begin,
      workerId: "sweep",
      pathbEnabled: true,
    });
    expect(result.claimed).toBe(1);
    expect(result.done).toBe(1);
    expect(result.failed).toBe(0);
    expect(db.taskStatus).toBe("done");
    // The link is re-derived from the assertion, with a receipt.
    expect(db.link?.["work_ref_id"]).toBe(21n);
    expect(
      db.calls.filter((c) => c.text.includes("INSERT INTO public.identity_events")),
    ).toHaveLength(1);
  });

  it("reconcile 1a: an asserted listing with no receipt enqueues a rederive task", async () => {
    const db = new FakeDb();
    db.assertedRows = [{ listing_id: 55n }] as QueryRow[];
    db.claimRows = [];
    const result = await runSweep({
      run: db.run,
      begin: db.begin,
      workerId: "sweep",
      pathbEnabled: true,
    });
    expect(result.enqueuedRederive).toBe(1);
    const enqueues = db.calls.filter((c) =>
      c.text.includes("INSERT INTO public.tasks"),
    );
    expect(enqueues).toHaveLength(1);
    expect(enqueues[0].values[0]).toBe("rederive");
    expect(enqueues[0].values[1]).toBe(55n);
  });

  it("reconcile 1b: an unresolved ISBN-less listing enqueues a pathb_resolve task at sales-velocity priority", async () => {
    const db = new FakeDb();
    db.orphanRows = [{ listing_id: 77n, total_sold: 4 }] as QueryRow[];
    db.claimRows = [];
    const result = await runSweep({
      run: db.run,
      begin: db.begin,
      workerId: "sweep",
      pathbEnabled: true,
    });
    expect(result.enqueuedResolve).toBe(1);
    const enqueues = db.calls.filter((c) =>
      c.text.includes("INSERT INTO public.tasks"),
    );
    expect(enqueues).toHaveLength(1);
    expect(enqueues[0].values[0]).toBe("pathb_resolve");
    expect(enqueues[0].values[3]).toBe(4);
  });

  it("reconcile 1b stays dark when Path B is disabled", async () => {
    const db = new FakeDb();
    db.orphanRows = [{ listing_id: 77n, total_sold: 4 }] as QueryRow[];
    db.claimRows = [];
    const result = await runSweep({
      run: db.run,
      begin: db.begin,
      workerId: "sweep",
      pathbEnabled: false,
    });
    expect(result.enqueuedResolve).toBe(0);
    expect(
      db.calls.filter((c) => c.text.includes("INSERT INTO public.tasks")),
    ).toHaveLength(0);
  });

  it("executes a claimed pathb_resolve task: evidence written, task done", async () => {
    const db = new FakeDb();
    db.claimRows = [
      {
        id: 21n,
        kind: "pathb_resolve",
        listing_id: 77n,
        payload: {},
        priority: 4,
        attempts: 1,
      },
    ] as QueryRow[];
    const result = await runSweep({
      run: db.run,
      begin: db.begin,
      workerId: "sweep",
      pathbEnabled: true,
    });
    expect(result.claimed).toBe(1);
    expect(result.done).toBe(1);
    expect(result.failed).toBe(0);
    expect(db.evidenceInserts).toBe(1);
    expect(db.taskStatus).toBe("done");
  });

  it("fail path: a pathb_resolve task for a gone listing fails terminally at the attempt cap", async () => {
    const db = new FakeDb();
    db.listingGone = true;
    db.claimRows = [
      {
        id: 22n,
        kind: "pathb_resolve",
        listing_id: 99n,
        payload: {},
        priority: 0,
        attempts: 3,
      },
    ] as QueryRow[];
    const result = await runSweep({
      run: db.run,
      begin: db.begin,
      workerId: "sweep",
      pathbEnabled: true,
    });
    expect(result.claimed).toBe(1);
    expect(result.done).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.retried).toBe(0);
  });

  it("fail path: below the attempt cap the task is retried, not failed", async () => {
    const db = new FakeDb();
    db.listingGone = true;
    db.claimRows = [
      {
        id: 23n,
        kind: "pathb_resolve",
        listing_id: 99n,
        payload: {},
        priority: 0,
        attempts: 1,
      },
    ] as QueryRow[];
    const result = await runSweep({
      run: db.run,
      begin: db.begin,
      workerId: "sweep",
      pathbEnabled: true,
    });
    expect(result.failed).toBe(0);
    expect(result.retried).toBe(1);
  });
});

describe("runSweep — residue_regroup (WP-H3, §16.6 item 7)", () => {
  it("1c: enqueues one whole-residue task when listing↔listing input is newer than the last regroup", async () => {
    const db = new FakeDb();
    db.regroupDue = true;
    db.claimRows = [];
    const result = await runSweep({
      run: db.run,
      begin: db.begin,
      workerId: "sweep",
      pathbEnabled: false,
    });
    expect(result.enqueuedRegroup).toBe(1);
    const due = db.calls.find(
      (c) => c.text.includes("SELECT 1 AS due") && c.text.includes("residue_regroup"),
    );
    // Settled by the newest residue receipt (actor = engine) or the
    // newest completed regroup's claim, and never while one is open.
    expect(due?.values).toEqual(["path-c-residue@2"]);
    expect(due?.text).toContain("t.status IN ('pending', 'claimed')");
    expect(due?.text).toContain("td.claimed_at");
    expect(due?.text).toContain("e.candidate_listing_id IS NOT NULL");
    const enqueues = db.calls.filter((c) => c.text.includes("INSERT INTO public.tasks"));
    expect(enqueues).toHaveLength(1);
    expect(enqueues[0].values[0]).toBe("residue_regroup");
    expect(enqueues[0].values[1]).toBeNull();
  });

  it("1c: enqueues nothing when the residue is settled", async () => {
    const db = new FakeDb();
    db.claimRows = [];
    const result = await runSweep({
      run: db.run,
      begin: db.begin,
      workerId: "sweep",
      pathbEnabled: true,
    });
    expect(result.enqueuedRegroup).toBe(0);
    expect(db.calls.filter((c) => c.text.includes("INSERT INTO public.tasks"))).toHaveLength(0);
  });

  it("claims residue_regroup and runs deriveResidueGroups, with no listing_id needed", async () => {
    const db = new FakeDb();
    db.claimRows = [
      { id: 7n, kind: "residue_regroup", listing_id: null, payload: {}, priority: 5, attempts: 0 },
    ] as QueryRow[];
    const result = await runSweep({
      run: db.run,
      begin: db.begin,
      workerId: "sweep",
      pathbEnabled: true,
    });
    const claim = db.calls.find((c) => c.text.includes("WITH picked AS"));
    expect(JSON.stringify(claim?.values)).toContain("residue_regroup");
    expect(result.done).toBe(1);
    expect(result.failed + result.retried).toBe(0);
    expect(db.taskStatus).toBe("done");
    // The residue derivation read its population (empty here: writes nothing).
    expect(
      db.calls.some((c) => c.text.includes("lw.created_from = 'residue'")),
    ).toBe(true);
    expect(db.calls.filter((c) => c.text.includes("INSERT INTO public.identity_events"))).toHaveLength(0);
  });
});

describe("runSweep — 1a skips listing↔listing assertions (WP-H5, §16.6 item 39)", () => {
  const sweep = (db: FakeDb) =>
    runSweep({ run: db.run, begin: db.begin, workerId: "sweep", pathbEnabled: true });
  const enqueued = (db: FakeDb, kind: string) =>
    db.calls.filter(
      (c) => c.text.includes("INSERT INTO public.tasks") && c.values[0] === kind,
    );

  it("a listing↔listing assertion no longer enqueues a rederive", async () => {
    const db = new FakeDb();
    db.assertionFixture = [{ leftId: 61n, rightKind: "listing" }];
    db.claimRows = [];
    const result = await sweep(db);
    expect(result.enqueuedRederive).toBe(0);
    expect(enqueued(db, "rederive")).toHaveLength(0);
  });

  it("ref/local assertions still enqueue a rederive for their left listing", async () => {
    const db = new FakeDb();
    db.assertionFixture = [
      { leftId: 55n, rightKind: "ref_edition" },
      { leftId: 56n, rightKind: "ref_work" },
      { leftId: 57n, rightKind: "local_work" },
      // 58 has a ref assertion too, so it is still re-derived once.
      { leftId: 58n, rightKind: "listing" },
      { leftId: 58n, rightKind: "ref_work" },
      { leftId: 61n, rightKind: "listing" },
    ];
    db.claimRows = [];
    const result = await sweep(db);
    expect(result.enqueuedRederive).toBe(4);
    expect(enqueued(db, "rederive").map((c) => c.values[1])).toEqual([55n, 56n, 57n, 58n]);
  });

  it("1a excludes listing↔listing rows from the row source and both newest-assertion subqueries", async () => {
    const db = new FakeDb();
    db.claimRows = [];
    await sweep(db);
    const q = db.calls.find((c) => c.text.includes("SELECT DISTINCT a.left_id"));
    expect(q?.text).toContain("a.left_kind = 'listing' AND a.right_kind <> 'listing'");
    // The receipt comparison and the done-task settle marker both look
    // at the newest ref/local assertion only, so a later listing↔listing
    // assertion cannot make a settled listing look unsettled.
    expect(q?.text).toContain("AND a2.right_kind <> 'listing')");
    expect(q?.text).toContain("AND a3.right_kind <> 'listing'");
    expect(q?.text.match(/right_kind <> 'listing'/g)).toHaveLength(3);
  });

  it("step 1c's regroup is unaffected: a listing↔listing assertion still enqueues residue_regroup", async () => {
    const db = new FakeDb();
    db.assertionFixture = [{ leftId: 61n, rightKind: "listing" }];
    db.regroupDue = true;
    db.claimRows = [];
    const result = await sweep(db);
    expect(result.enqueuedRederive).toBe(0);
    expect(result.enqueuedRegroup).toBe(1);
    expect(enqueued(db, "residue_regroup")).toHaveLength(1);
    const due = db.calls.find((c) => c.text.includes("SELECT 1 AS due"));
    // 1c still reads exactly the listing↔listing rows 1a now skips.
    expect(due?.text).toContain("a.left_kind = 'listing' AND a.right_kind = 'listing'");
    expect(due?.text).not.toContain("<> 'listing'");
  });
});

describe("runSweep — residue_rescore (§16.6 item 42)", () => {
  it("1d: enqueues one whole-residue re-score when a pair's newest row has a stale recipe", async () => {
    const db = new FakeDb();
    db.rescoreDue = true;
    db.claimRows = [];
    const result = await runSweep({ run: db.run, begin: db.begin, workerId: "sweep", pathbEnabled: true });
    expect(result.enqueuedRescore).toBe(1);
    const due = db.calls.find((c) => c.text.includes("SELECT 1 AS due") && c.text.includes("residue_rescore"));
    expect(due?.values).toEqual([LISTING_BANDS_RECIPE]);
    expect(due?.text).toContain("DISTINCT ON (least(listing_id, candidate_listing_id)");
    expect(due?.text).toContain("bands_recipe");
    expect(due?.text).toContain("t.status IN ('pending', 'claimed')");
    const enqueues = db.calls.filter((c) => c.text.includes("INSERT INTO public.tasks"));
    expect(enqueues.map((c) => c.values[0])).toEqual(["residue_rescore"]);
    expect(enqueues[0].values[1]).toBeNull();
  });

  it("1d stays dark when Path B is disabled", async () => {
    const db = new FakeDb();
    db.rescoreDue = true;
    db.claimRows = [];
    const result = await runSweep({ run: db.run, begin: db.begin, workerId: "sweep", pathbEnabled: false });
    expect(result.enqueuedRescore).toBe(0);
    expect(db.calls.some((c) => c.text.includes("residue_rescore") && c.text.includes("SELECT 1 AS due"))).toBe(false);
  });

  it("claims residue_rescore and runs rescoreResiduePairs, with no listing_id needed", async () => {
    const db = new FakeDb();
    db.claimRows = [
      { id: 7n, kind: "residue_rescore", listing_id: null, payload: {}, priority: 6, attempts: 0 },
    ] as QueryRow[];
    const result = await runSweep({ run: db.run, begin: db.begin, workerId: "sweep", pathbEnabled: true });
    const claim = db.calls.find((c) => c.text.includes("WITH picked AS"));
    expect(JSON.stringify(claim?.values)).toContain("residue_rescore");
    expect(result.done).toBe(1);
    expect(result.failed + result.retried).toBe(0);
    // The re-score read the stale pairs (none here: writes nothing).
    const read = db.calls.find((c) => c.text.includes("coalesce(n.bands->>'bands_recipe', '') <> $2"));
    expect(read?.values).toEqual([false, LISTING_BANDS_RECIPE, RESCORE_BATCH, null]);
  });
});
