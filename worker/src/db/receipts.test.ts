import { describe, expect, it } from "vitest";

import type { QueryRunner, QueryValue } from "./client";
import {
  appendIdentityEvent,
  identityEventRecord,
  identityEventStatement,
} from "./receipts";

describe("appendIdentityEvent (§16.6 item 8: the one receipt writer)", () => {
  it("writes only the columns the input names, in a fixed order", () => {
    const { text, values } = identityEventStatement({
      listingId: 7n,
      eventType: "relink",
      actor: "merchant1",
      fromState: { link: null },
      toState: { work_ref_id: "21" },
      evidenceIds: [3n, 4n],
      manifest: { path: "b" },
      modelVersionId: 9n,
    });
    expect(text).toContain("INSERT INTO public.identity_events");
    expect(text).toContain(
      "(listing_id, event_type, actor, from_state, to_state, evidence_ids, manifest, model_version_id)",
    );
    expect(text).toContain("VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7::jsonb, $8)");
    expect(values).toEqual([
      7n,
      "relink",
      "merchant1",
      { link: null },
      { work_ref_id: "21" },
      [3n, 4n],
      { path: "b" },
      9n,
    ]);
  });

  it("an explicit null is written; an omitted key is left to the schema default", () => {
    const withNull = identityEventStatement({
      listingId: null,
      localWorkId: 10n,
      eventType: "group_merge",
      actor: "path-c-residue@1",
      modelVersionId: null,
    });
    expect(Object.keys(identityEventRecord(withNull.text, withNull.values))).toEqual([
      "listing_id",
      "local_work_id",
      "event_type",
      "actor",
      "model_version_id",
    ]);
    expect(withNull.values).toEqual([null, 10n, "group_merge", "path-c-residue@1", null]);

    const omitted = identityEventStatement({
      creationId: 41n,
      eventType: "creation_create",
      actor: "customer",
    });
    // evidence_ids keeps its '{}' default because it is not named.
    expect(omitted.text).not.toContain("evidence_ids");
    expect(omitted.text).not.toContain("listing_id");
  });

  it("an undefined value counts as omitted", () => {
    const { text } = identityEventStatement({
      listingId: undefined,
      eventType: "link",
      actor: "path-a",
    });
    expect(text).not.toContain("listing_id");
  });

  it("runs exactly one statement on the caller's runner", async () => {
    const calls: { text: string; values: QueryValue[] }[] = [];
    const tx: QueryRunner = async (text, values) => {
      calls.push({ text, values });
      return [];
    };
    await appendIdentityEvent(tx, {
      listingId: 1n,
      eventType: "unlink",
      actor: "path-a",
      evidenceIds: [5n],
    });
    expect(calls).toHaveLength(1);
    expect(identityEventRecord(calls[0].text, calls[0].values)).toEqual({
      listing_id: 1n,
      event_type: "unlink",
      actor: "path-a",
      evidence_ids: [5n],
    });
  });
});
