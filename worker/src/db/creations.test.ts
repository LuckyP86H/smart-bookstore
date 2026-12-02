import { describe, expect, it } from "vitest";

import type { QueryRow, QueryRunner, TransactionRunner } from "./client";
import {
  createCreation,
  getCreation,
  CreationPermissionError,
  updateCreationMembers,
} from "./creations";
import { identityEventRecord } from "./receipts";

// Stub seam for the creations module: records every statement and
// answers the reads from a tiny fixed world — listings 55/56 resolve
// to edition 11 / work 21; listing 57 to edition 12 / work 21; any
// other listing does not exist.
interface Recorder {
  run: QueryRunner;
  begin: TransactionRunner;
  calls: { text: string; values: unknown[] }[];
}

function makeRecorder(currentMembers: bigint[] = [55n, 56n]): Recorder {
  const calls: Recorder["calls"] = [];
  const run: QueryRunner = async (text, values) => {
    calls.push({ text, values: values as unknown[] });
    if (text.includes("FROM books b") && text.includes("LEFT JOIN listing_links")) {
      const id = values[0] as bigint;
      if (id === 55n || id === 56n) {
        return [
          {
            listing_id: id,
            edition_ref_id: 11n,
            work_ref_id: 21n,
            local_work_id: null,
          },
        ] as QueryRow[];
      }
      if (id === 57n) {
        return [
          {
            listing_id: id,
            edition_ref_id: 12n,
            work_ref_id: 21n,
            local_work_id: null,
          },
        ] as QueryRow[];
      }
      return [];
    }
    if (text.includes("INSERT INTO public.creations")) {
      return [
        { id: 41n, created_at: new Date("2026-11-24T06:00:00Z") },
      ] as QueryRow[];
    }
    if (text.includes("FROM public.creations c WHERE")) {
      return [
        {
          id: 41n,
          kind: "shelf",
          title: "Java shelf",
          created_by: "customer",
          created_at: new Date("2026-11-24T06:00:00Z"),
          derivation: {
            kind: "shelf",
            title: "Java shelf",
            created_by: "customer",
            created_by_store_id: "3",
            created_at: "2026-11-24T06:00:00.000Z",
            members: [
              { listing_id: "55", edition_ref_id: "11", work_ref_id: "21", local_work_id: null },
              { listing_id: "56", edition_ref_id: "11", work_ref_id: "21", local_work_id: null },
            ],
          },
          member_count: currentMembers.length,
        },
      ] as QueryRow[];
    }
    if (text.includes("FROM public.creation_members cm")) {
      return currentMembers.map((id) => ({
        listing_id: id,
        listing_title: "Effective Java",
        store_name: "merchant1",
        edition_id: 11n,
        edition_title: "Effective Java",
        work_ref_id: 21n,
        local_work_id: null,
      })) as QueryRow[];
    }
    if (text.includes("SELECT id, created_by_store_id FROM public.creations")) {
      return [{ id: 41n, created_by_store_id: 3n }] as QueryRow[];
    }
    if (text.includes("SELECT listing_id FROM public.creation_members")) {
      return currentMembers.map((id) => ({ listing_id: id })) as QueryRow[];
    }
    return [];
  };
  const begin: TransactionRunner = async (fn) => fn(run);
  return { run, begin, calls };
}

const baseInput = {
  kind: "shelf",
  title: "Java shelf",
  createdByStoreId: 3n,
  createdBy: "customer",
  listingIds: [55n, 56n],
};

describe("createCreation (§3.8 born-identified)", () => {
  it("records the derivation at birth and appends the creation_create receipt", async () => {
    const rec = makeRecorder();
    const creation = await createCreation(
      { run: rec.run, begin: rec.begin },
      baseInput,
    );
    expect(creation.id).toBe(41n);
    expect(creation.memberCount).toBe(2);
    // The derivation statement names the exact listings, their
    // edition/work at birth, the creator and the birth timestamp.
    const derivation = JSON.parse(creation.derivationJson) as {
      created_by: string;
      created_at: string;
      members: { listing_id: string; edition_ref_id: string }[];
    };
    expect(derivation.created_by).toBe("customer");
    expect(derivation.created_at).toContain("2026-11-24");
    expect(derivation.members.map((m) => m.listing_id)).toEqual(["55", "56"]);
    expect(derivation.members[0].edition_ref_id).toBe("11");

    const memberInserts = rec.calls.filter((c) =>
      c.text.includes("INSERT INTO public.creation_members"),
    );
    expect(memberInserts).toHaveLength(2);
    const events = rec.calls.filter((c) =>
      c.text.includes("INSERT INTO public.identity_events"),
    );
    expect(events).toHaveLength(1);
    expect(identityEventRecord(events[0].text, events[0].values)).toMatchObject({
      creation_id: 41n,
      event_type: "creation_create",
    });
    // Same columns as the pre-H3 inline INSERT.
    expect(Object.keys(identityEventRecord(events[0].text, events[0].values))).toEqual([
      "creation_id", "event_type", "actor", "from_state", "to_state", "manifest",
    ]);
  });

  it("never enters Path B: no evidence, tasks or listing_links writes", async () => {
    const rec = makeRecorder();
    await createCreation({ run: rec.run, begin: rec.begin }, baseInput);
    await updateCreationMembers(
      { run: rec.run, begin: rec.begin },
      { creationId: 41n, addListingIds: [57n], removeListingIds: [], actor: "customer", actorStoreId: 3n },
    );
    for (const call of rec.calls) {
      expect(call.text).not.toContain("INSERT INTO public.evidence");
      expect(call.text).not.toContain("INSERT INTO public.tasks");
      expect(call.text).not.toContain("INSERT INTO public.listing_links");
      expect(call.text).not.toContain("UPDATE public.listing_links");
    }
  });

  it("refuses an unknown kind, an empty member set and a missing listing", async () => {
    const rec = makeRecorder();
    await expect(
      createCreation({ run: rec.run, begin: rec.begin }, { ...baseInput, kind: "wishlist" }),
    ).rejects.toThrow(/unknown creation kind/);
    await expect(
      createCreation({ run: rec.run, begin: rec.begin }, { ...baseInput, listingIds: [] }),
    ).rejects.toThrow(/at least one listing/);
    await expect(
      createCreation({ run: rec.run, begin: rec.begin }, { ...baseInput, listingIds: [999n] }),
    ).rejects.toThrow(/listing 999 not found/);
  });
});

describe("getCreation", () => {
  it("returns members with their current edition resolution", async () => {
    const rec = makeRecorder();
    const creation = await getCreation(rec.run, 41n);
    expect(creation?.members).toHaveLength(2);
    expect(creation?.members[0].editionTitle).toBe("Effective Java");
    expect(creation?.members[0].workRefId).toBe(21n);
  });
});

describe("updateCreationMembers (§3.8 explicit edit)", () => {
  it("appends a creation_edit receipt with the from/to member sets", async () => {
    const rec = makeRecorder([55n, 56n]);
    await updateCreationMembers(
      { run: rec.run, begin: rec.begin },
      { creationId: 41n, addListingIds: [57n], removeListingIds: [55n], actor: "customer", actorStoreId: 3n },
    );
    const events = rec.calls
      .filter((c) => c.text.includes("INSERT INTO public.identity_events"))
      .map((c) => identityEventRecord(c.text, c.values));
    expect(events).toHaveLength(1);
    expect(events[0]["event_type"]).toBe("creation_edit");
    const fromState = events[0]["from_state"] as { members: string[] };
    const toState = events[0]["to_state"] as { members: string[] };
    expect(fromState.members).toEqual(["55", "56"]);
    expect(toState.members).toEqual(["56", "57"]);
  });

  it("a no-op edit writes no receipt", async () => {
    const rec = makeRecorder([55n, 56n]);
    await updateCreationMembers(
      { run: rec.run, begin: rec.begin },
      { creationId: 41n, addListingIds: [55n], removeListingIds: [999n], actor: "customer", actorStoreId: 3n },
    );
    const events = rec.calls.filter((c) =>
      c.text.includes("INSERT INTO public.identity_events"),
    );
    expect(events).toHaveLength(0);
  });

  it("refuses an edit from any store but the creator's, before any write", async () => {
    const rec = makeRecorder([55n, 56n]);
    await expect(
      updateCreationMembers(
        { run: rec.run, begin: rec.begin },
        { creationId: 41n, addListingIds: [57n], removeListingIds: [55n], actor: "merchant1", actorStoreId: 1n },
      ),
    ).rejects.toBeInstanceOf(CreationPermissionError);
    for (const call of rec.calls) {
      expect(call.text).not.toMatch(/^\s*(INSERT|UPDATE|DELETE)\b/);
    }
  });
});
