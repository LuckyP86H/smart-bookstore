// Task table + claim loop (plan §5, PR 5 Step 6).
//
// Postgres is the backlog: a task row is written in the same
// transaction as the listing it concerns, workers claim rows with
// FOR UPDATE SKIP LOCKED, locked_until is the visibility timeout,
// attempts + backoff are retries, and terminal 'failed' + last_error
// is the dead-letter list. There is NO Cloudflare Queue in Act 1
// (decision D2, revised): the cron sweep in db/sweep.ts is the only
// consumer driver, and it claims through this module.
//
// F5 (carry-in, audit C-b): a claimed task whose lock expires can be
// re-claimed by another worker; finishing must therefore be guarded
// exactly the way ai_runs.finishRun guards its UPDATE — complete
// only WHERE the row is still claimed BY ME. A stale finisher gets a
// loud error, never a silent overwrite of the new owner's work.

import type { QueryRunner } from "./client";

export interface TaskRow {
  id: bigint;
  kind: string;
  listingId: bigint | null;
  payload: Record<string, unknown>;
  priority: number;
  attempts: number;
}

export interface ClaimOptions {
  /** Worker identity written to claimed_by (e.g. "sweep", "pathb-1"). */
  workerId: string;
  /** Visibility timeout in seconds (locked_until = now + this). */
  lockSeconds?: number;
  /** Only claim these kinds; absent = any kind. */
  kinds?: string[];
  limit?: number;
}

function toBigIntOrNull(value: unknown): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(Math.trunc(value));
  return BigInt(String(value));
}

function toInt(value: unknown): number {
  if (typeof value === "number") return Math.trunc(value);
  const n = Number(String(value));
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

/**
 * Claims up to `limit` pending (or lock-expired) tasks, highest
 * priority first — the F6 index (status, priority desc, run_after)
 * exists for exactly this ORDER BY. Claiming stamps claimed_by /
 * claimed_at / locked_until and moves the row to 'claimed'.
 */
export async function claimTasks(
  run: QueryRunner,
  options: ClaimOptions,
): Promise<TaskRow[]> {
  const lockSeconds = options.lockSeconds ?? 300;
  const limit = options.limit ?? 10;
  const kinds = options.kinds ?? [];
  const rows = await run(
    `WITH picked AS (
       SELECT id FROM public.tasks
       WHERE (status = 'pending'
          OR (status = 'claimed' AND locked_until < now()))
       AND run_after <= now()
       AND ($3::text[] = '{}'::text[] OR kind = ANY($3::text[]))
       ORDER BY priority DESC, run_after ASC, id ASC
       FOR UPDATE SKIP LOCKED
       LIMIT $4
     )
     UPDATE public.tasks t
     SET status = 'claimed', claimed_by = $1, claimed_at = now(),
         locked_until = now() + ($2::int * interval '1 second'),
         attempts = t.attempts + 1
     FROM picked
     WHERE t.id = picked.id
     RETURNING t.id, t.kind, t.listing_id, t.payload, t.priority, t.attempts`,
    [options.workerId, lockSeconds, kinds, limit],
  );
  return rows.map((row) => ({
    id: toBigIntOrNull(row["id"]) ?? 0n,
    kind: String(row["kind"] ?? ""),
    listingId: toBigIntOrNull(row["listing_id"]),
    payload:
      row["payload"] !== null && typeof row["payload"] === "object"
        ? (row["payload"] as Record<string, unknown>)
        : {},
    priority: toInt(row["priority"]),
    attempts: toInt(row["attempts"]),
  }));
}

/**
 * F5: finishes a task ONLY if it is still claimed by `workerId`
 * (finishRun's guard shape: the UPDATE matches on the ownership
 * predicate and a zero-row result is a loud error). A worker whose
 * lock expired and whose task was re-claimed cannot complete the new
 * owner's task.
 */
export async function finishTask(
  run: QueryRunner,
  workerId: string,
  taskId: bigint,
): Promise<void> {
  const rows = await run(
    `UPDATE public.tasks
     SET status = 'done', locked_until = NULL, last_error = NULL
     WHERE id = $1 AND status = 'claimed' AND claimed_by = $2
     RETURNING id`,
    [taskId, workerId],
  );
  if (rows.length === 0) {
    throw new Error(
      `finishTask: task ${taskId} is not claimed by ${workerId} ` +
        `(it does not exist, was never claimed, or was re-claimed after its lock expired)`,
    );
  }
}

/**
 * Fails a task under the same F5 ownership guard. Below maxAttempts
 * the task returns to 'pending' with exponential backoff
 * (run_after = now + 30s * 2^attempts); at the cap it lands in the
 * terminal 'failed' state with last_error — the dead-letter list.
 */
export async function failTask(
  run: QueryRunner,
  workerId: string,
  taskId: bigint,
  error: string,
  maxAttempts = 3,
): Promise<"retry" | "failed"> {
  const rows = await run(
    `UPDATE public.tasks
     SET status = CASE WHEN attempts >= $4 THEN 'failed' ELSE 'pending' END,
         locked_until = NULL,
         run_after = CASE WHEN attempts >= $4 THEN run_after
                      ELSE now() + (30 * power(2, attempts))::int * interval '1 second' END,
         last_error = $3
     WHERE id = $1 AND status = 'claimed' AND claimed_by = $2
     RETURNING status`,
    [taskId, workerId, error, maxAttempts],
  );
  if (rows.length === 0) {
    throw new Error(
      `failTask: task ${taskId} is not claimed by ${workerId} ` +
        `(it does not exist, was never claimed, or was re-claimed after its lock expired)`,
    );
  }
  return String(rows[0]["status"]) === "failed" ? "failed" : "retry";
}

/** Writes a task row; call inside the listing's transaction (§5). */
export async function enqueueTask(
  run: QueryRunner,
  init: {
    kind: string;
    listingId?: bigint | null;
    payload?: Record<string, unknown>;
    priority?: number;
  },
): Promise<bigint> {
  const rows = await run(
    `INSERT INTO public.tasks (kind, listing_id, payload, priority)
     VALUES ($1, $2, $3::jsonb, $4)
     RETURNING id`,
    [
      init.kind,
      init.listingId ?? null,
      init.payload ?? {},
      init.priority ?? 0,
    ],
  );
  return toBigIntOrNull(rows[0]?.["id"]) ?? 0n;
}
