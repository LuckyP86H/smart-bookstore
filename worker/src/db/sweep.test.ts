import { describe, expect, it } from "vitest";

import type { QueryRow, QueryRunner, QueryValue, TransactionRunner } from "./client";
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

  run: QueryRunner = async (text, values) => {
    this.calls.push({ text, values });
    const rows = (v: unknown): QueryRow[] => v as QueryRow[];
    // Sweep reconcile queries: nothing new to enqueue in this fixture.
    if (text.includes("SELECT DISTINCT a.left_id")) return rows([]);
    if (text.includes("b.isbn IS NULL")) return rows([]);
    // Claim loop: the orphaned task is reclaimable.
    if (text.includes("WITH picked AS")) {
      this.taskClaimedBy = values[0] as string;
      this.taskStatus = "claimed";
      return rows([
        {
          id: 7n,
          kind: "rederive",
          listing_id: 55n,
          payload: {},
          priority: 5,
          attempts: 2,
        },
      ]);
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
});
