import { describe, expect, it } from "vitest";

import type { QueryRunner } from "./client";
import { claimTasks, enqueueTask, failTask, finishTask } from "./tasks";

// Recording stub in the identity.test.ts style. The stub models the
// F5 ownership guard the way Postgres would: finish/fail UPDATEs only
// "match" when the canned row is claimed by the caller.
interface StubTask {
  status: string;
  claimed_by: string | null;
}

function makeStub(task: StubTask | null) {
  const calls: { text: string; values: unknown[] }[] = [];
  const run: QueryRunner = async (text, values) => {
    calls.push({ text, values: values as unknown[] });
    if (text.includes("INSERT INTO public.tasks")) {
      return [{ id: 99n }];
    }
    if (text.includes("WITH picked AS")) {
      return [
        {
          id: 7n,
          kind: "pathb_resolve",
          listing_id: 55n,
          payload: { source: "test" },
          priority: 3,
          attempts: 1,
        },
      ];
    }
    if (text.includes("UPDATE public.tasks")) {
      const worker = values[1];
      if (
        task !== null &&
        task.status === "claimed" &&
        task.claimed_by === worker
      ) {
        if (text.includes("'failed'")) {
          return [{ status: "pending" }];
        }
        return [{ id: 7n }];
      }
      return [];
    }
    return [];
  };
  return { run, calls };
}

describe("claimTasks", () => {
  it("claims with SKIP LOCKED, priority order, and a visibility lock", async () => {
    const stub = makeStub(null);
    const tasks = await claimTasks(stub.run, {
      workerId: "sweep",
      kinds: ["pathb_resolve"],
      limit: 5,
    });
    expect(tasks).toHaveLength(1);
    expect(tasks[0].kind).toBe("pathb_resolve");
    expect(tasks[0].listingId).toBe(55n);
    const sql = stub.calls[0].text;
    expect(sql).toContain("FOR UPDATE SKIP LOCKED");
    expect(sql).toContain("ORDER BY priority DESC");
    expect(sql).toContain("locked_until");
    // Lock-expired claimed rows are reclaimable (the F5 precondition).
    expect(sql).toContain("locked_until < now()");
  });

  it("enqueues a task row and returns its id", async () => {
    const stub = makeStub(null);
    const id = await enqueueTask(stub.run, {
      kind: "pathb_resolve",
      listingId: 55n,
      priority: 2,
    });
    expect(id).toBe(99n);
  });
});

describe("finishTask — F5 finish-only-if-still-mine", () => {
  it("finishes a task still claimed by the caller", async () => {
    const stub = makeStub({ status: "claimed", claimed_by: "worker-a" });
    await expect(finishTask(stub.run, "worker-a", 7n)).resolves.toBeUndefined();
    const sql = stub.calls[0].text;
    expect(sql).toContain("status = 'claimed' AND claimed_by = $2");
  });

  it("two-claimer: the stale finisher fails after re-claim", async () => {
    // Worker A claimed the task; its lock expired; worker B re-claimed
    // it. The row now belongs to B, so A's finish must throw (F5).
    const stub = makeStub({ status: "claimed", claimed_by: "worker-b" });
    await expect(finishTask(stub.run, "worker-a", 7n)).rejects.toThrow(
      "not claimed by worker-a",
    );
    // And B, the current owner, can finish it.
    await expect(finishTask(stub.run, "worker-b", 7n)).resolves.toBeUndefined();
  });

  it("failTask is guarded the same way and reports retry vs failed", async () => {
    const stub = makeStub({ status: "claimed", claimed_by: "worker-a" });
    await expect(
      failTask(stub.run, "worker-b", 7n, "boom"),
    ).rejects.toThrow("not claimed by worker-b");
    await expect(
      failTask(stub.run, "worker-a", 7n, "boom"),
    ).resolves.toBe("retry");
  });
});
