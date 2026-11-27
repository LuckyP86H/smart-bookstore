// identity_events receipts: the ONE writer (plan §3.6; §16.6 item 8).
//
// Every identity change appends exactly one receipt row. Before WP-H3
// five modules (identity, pathb, demo, creations, residue) each
// inlined their own INSERT; this helper is now the only one.
//
// BEHAVIOUR-IDENTICAL by construction: a column is written only when
// the caller's input names it (the key is present, even with a null
// value). A column the caller leaves out is left to its schema
// default, exactly as the old inline INSERTs did by omitting it
// (evidence_ids defaults to '{}', the rest to NULL). jsonb columns
// take objects, never pre-stringified JSON (see client.ts QueryValue).
// Values that were SQL literals in the old statements ('path-a',
// 'unlink', 'creation_create', NULL) are now bound parameters with
// the same value.

import type { QueryRunner, QueryValue } from "./client";

export type IdentityEventType =
  | "link"
  | "unlink"
  | "relink"
  | "group_merge"
  | "group_split"
  | "creation_create"
  | "creation_edit";

export interface IdentityEventInput {
  listingId?: bigint | null;
  localWorkId?: bigint | null;
  creationId?: bigint | null;
  eventType: IdentityEventType;
  actor: string;
  fromState?: Record<string, unknown>;
  toState?: Record<string, unknown>;
  evidenceIds?: bigint[];
  manifest?: Record<string, unknown>;
  modelVersionId?: bigint | null;
}

// Column order of the statement; jsonb columns get an explicit cast.
const COLUMNS: {
  key: keyof IdentityEventInput;
  column: string;
  jsonb: boolean;
}[] = [
  { key: "listingId", column: "listing_id", jsonb: false },
  { key: "localWorkId", column: "local_work_id", jsonb: false },
  { key: "creationId", column: "creation_id", jsonb: false },
  { key: "eventType", column: "event_type", jsonb: false },
  { key: "actor", column: "actor", jsonb: false },
  { key: "fromState", column: "from_state", jsonb: true },
  { key: "toState", column: "to_state", jsonb: true },
  { key: "evidenceIds", column: "evidence_ids", jsonb: false },
  { key: "manifest", column: "manifest", jsonb: true },
  { key: "modelVersionId", column: "model_version_id", jsonb: false },
];

/** Builds the statement without running it (exported for tests). */
export function identityEventStatement(input: IdentityEventInput): {
  text: string;
  values: QueryValue[];
} {
  const columns: string[] = [];
  const placeholders: string[] = [];
  const values: QueryValue[] = [];
  for (const c of COLUMNS) {
    if (!(c.key in input) || input[c.key] === undefined) continue;
    columns.push(c.column);
    values.push(input[c.key] as QueryValue);
    placeholders.push(`$${values.length}${c.jsonb ? "::jsonb" : ""}`);
  }
  return {
    text: `INSERT INTO public.identity_events
       (${columns.join(", ")})
     VALUES (${placeholders.join(", ")})`,
    values,
  };
}

/** Appends one identity_events receipt inside the caller's tx. */
export async function appendIdentityEvent(
  tx: QueryRunner,
  input: IdentityEventInput,
): Promise<void> {
  const { text, values } = identityEventStatement(input);
  await tx(text, values);
}

/**
 * Reads a captured receipt statement back into a column -> value
 * record. For stubbed-DB tests: they assert on named columns instead
 * of placeholder positions or SQL text, so the helper's statement
 * shape can change without rewriting every module's tests.
 */
export function identityEventRecord(
  text: string,
  values: readonly unknown[],
): Record<string, unknown> {
  const match = /identity_events\s*\(([^)]*)\)/.exec(text);
  if (match === null) throw new Error("not an identity_events INSERT");
  const columns = match[1].split(",").map((c) => c.trim());
  const record: Record<string, unknown> = {};
  columns.forEach((c, i) => {
    record[c] = values[i];
  });
  return record;
}
