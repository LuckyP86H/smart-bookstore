// Born-identified creations (plan §3.8 / §8, PR 6 Step 7).
//
// A creation (shelf / bundle / reading list / derived entry) is born
// identified: CreateCreation records its derivation — the exact
// listing ids it was made from and, per listing, the edition / work
// ids that listing resolved to at birth, by whom, when — and that
// derivation IS its identity statement (creations.derivation, mirrored
// per member in creation_members). Membership changes ONLY by the
// explicit UpdateCreationMembers edit; the create and every edit
// append an identity_events receipt (creation_create / creation_edit)
// carrying the from/to member sets, so a bundle's lineage is auditable
// exactly like a merge's (§3.6).
//
// Creations never enter Path B: nothing here writes evidence, tasks
// or listing_links, and no derivation ever re-resolves a creation's
// membership — the snapshot stands until a person edits it.

import { create } from "@bufbuild/protobuf";

import {
  CreationMemberSchema,
  CreationSchema,
  type Creation,
} from "../gen/bookstore_pb";
import type { QueryRunner, TransactionRunner } from "./client";
import { appendIdentityEvent } from "./receipts";
import { MEMBER_STATUS_SQL } from "./works";

export interface CreationDeps {
  run: QueryRunner;
  begin: TransactionRunner;
}

export const CREATION_KINDS = [
  "shelf",
  "bundle",
  "reading_list",
  "derived_entry",
] as const;

function toBigIntOrNull(value: unknown): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(Math.trunc(value));
  return BigInt(String(value));
}

function toBigInt(value: unknown): bigint {
  return toBigIntOrNull(value) ?? 0n;
}

function toInt(value: unknown): number {
  if (value === null || value === undefined) return 0;
  const n = typeof value === "number" ? value : Number(String(value));
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function toTextOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

interface MemberSnapshot {
  listingId: bigint;
  editionRefId: bigint | null;
  workRefId: bigint | null;
  localWorkId: bigint | null;
}

/** A listing's current identity, through derived membership only. */
async function resolveListingSnapshot(
  run: QueryRunner,
  listingId: bigint,
): Promise<MemberSnapshot | null> {
  const rows = await run(
    `SELECT b.id AS listing_id, ll.edition_ref_id AS edition_ref_id,
            ll.work_ref_id AS work_ref_id, ll.local_work_id AS local_work_id
     FROM books b
     LEFT JOIN listing_links ll
       ON ll.listing_id = b.id AND ${MEMBER_STATUS_SQL}
     WHERE b.id = $1`,
    [listingId],
  );
  if (rows.length === 0) return null;
  return {
    listingId,
    editionRefId: toBigIntOrNull(rows[0]["edition_ref_id"]),
    workRefId: toBigIntOrNull(rows[0]["work_ref_id"]),
    localWorkId: toBigIntOrNull(rows[0]["local_work_id"]),
  };
}

function snapshotJson(s: MemberSnapshot): Record<string, unknown> {
  return {
    listing_id: s.listingId.toString(),
    edition_ref_id: s.editionRefId?.toString() ?? null,
    work_ref_id: s.workRefId?.toString() ?? null,
    local_work_id: s.localWorkId?.toString() ?? null,
  };
}

export interface CreateCreationInput {
  kind: string;
  title: string;
  createdByStoreId: bigint;
  createdBy: string;
  listingIds: bigint[];
}

/**
 * Creates a born-identified creation in one transaction: the creation
 * row (with its derivation statement), one creation_members snapshot
 * row per member, and the creation_create receipt.
 */
export async function createCreation(
  deps: CreationDeps,
  input: CreateCreationInput,
): Promise<Creation> {
  if (!(CREATION_KINDS as readonly string[]).includes(input.kind)) {
    throw new Error(`unknown creation kind: ${input.kind}`);
  }
  if (input.title.trim() === "") {
    throw new Error("creation title is required");
  }
  const listingIds = [...new Set(input.listingIds)];
  if (listingIds.length === 0) {
    throw new Error("a creation is born from at least one listing");
  }

  let creationId = 0n;
  await deps.begin(async (tx) => {
    const members: MemberSnapshot[] = [];
    for (const listingId of listingIds) {
      const snapshot = await resolveListingSnapshot(tx, listingId);
      if (snapshot === null) {
        throw new Error(`listing ${listingId} not found`);
      }
      members.push(snapshot);
    }
    const derivation: Record<string, unknown> = {
      kind: input.kind,
      title: input.title,
      created_by: input.createdBy,
      created_by_store_id: input.createdByStoreId.toString(),
      members: members.map(snapshotJson),
    };
    const rows = await tx(
      `INSERT INTO public.creations
         (kind, title, created_by_store_id, created_by, derivation)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       RETURNING id, created_at`,
      [
        input.kind,
        input.title,
        input.createdByStoreId,
        input.createdBy,
        derivation,
      ],
    );
    creationId = toBigInt(rows[0]["id"]);
    const createdAt = toTextOrNull(rows[0]["created_at"]) ?? "";
    // The derivation statement names WHEN it was born (§3.8): the
    // timestamp is the row's own created_at, folded back into the
    // statement inside the same transaction.
    derivation["created_at"] = createdAt;
    await tx(`UPDATE public.creations SET derivation = $1::jsonb WHERE id = $2`, [
      derivation,
      creationId,
    ]);
    for (const member of members) {
      await tx(
        `INSERT INTO public.creation_members
           (creation_id, listing_id, edition_ref_id, work_ref_id, local_work_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          creationId,
          member.listingId,
          member.editionRefId,
          member.workRefId,
          member.localWorkId,
        ],
      );
    }
    await appendIdentityEvent(tx, {
      creationId,
      eventType: "creation_create",
      actor: input.createdBy,
      fromState: { members: [] },
      toState: { members: members.map((m) => m.listingId.toString()) },
      manifest: { kind: input.kind, title: input.title },
    });
  });

  const created = await getCreation(deps.run, creationId);
  if (created === null) throw new Error("createCreation: row vanished");
  return created;
}

/** One creation with its current members, or null. */
export async function getCreation(
  run: QueryRunner,
  creationId: bigint,
): Promise<Creation | null> {
  const rows = await run(
    `SELECT c.id AS id, c.kind AS kind, c.title AS title,
            c.created_by AS created_by, c.created_at AS created_at,
            c.derivation AS derivation,
            (SELECT COUNT(*) FROM public.creation_members cm
             WHERE cm.creation_id = c.id) AS member_count
     FROM public.creations c WHERE c.id = $1`,
    [creationId],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  const memberRows = await run(
    `SELECT cm.listing_id AS listing_id, b.title AS listing_title,
            s.username AS store_name,
            ll.edition_ref_id AS edition_id, e.title AS edition_title,
            ll.work_ref_id AS work_ref_id, ll.local_work_id AS local_work_id
     FROM public.creation_members cm
     JOIN public.books b ON b.id = cm.listing_id
     JOIN public.stores s ON s.id = b.store_id
     LEFT JOIN public.listing_links ll
       ON ll.listing_id = cm.listing_id AND ${MEMBER_STATUS_SQL}
     LEFT JOIN public.ref_editions e ON e.id = ll.edition_ref_id
     WHERE cm.creation_id = $1
     ORDER BY cm.added_at ASC, cm.listing_id ASC`,
    [creationId],
  );
  const members = memberRows.map((m) =>
    create(CreationMemberSchema, {
      listingId: toBigInt(m["listing_id"]),
      listingTitle: toTextOrNull(m["listing_title"]) ?? "",
      storeName: toTextOrNull(m["store_name"]) ?? "",
      editionId: toBigInt(m["edition_id"]),
      editionTitle: toTextOrNull(m["edition_title"]) ?? "",
      workRefId: toBigInt(m["work_ref_id"]),
      localWorkId: toBigInt(m["local_work_id"]),
    }),
  );
  const derivation = row["derivation"];
  return create(CreationSchema, {
    id: toBigInt(row["id"]),
    kind: toTextOrNull(row["kind"]) ?? "",
    title: toTextOrNull(row["title"]) ?? "",
    createdBy: toTextOrNull(row["created_by"]) ?? "",
    createdAt: toTextOrNull(row["created_at"]) ?? "",
    derivationJson:
      derivation === null || derivation === undefined
        ? ""
        : JSON.stringify(derivation),
    members,
    memberCount: toInt(row["member_count"]),
  });
}

/** All creations, newest first, with member counts (members unfilled). */
export async function listCreations(run: QueryRunner): Promise<Creation[]> {
  const rows = await run(
    `SELECT c.id AS id FROM public.creations c
     ORDER BY c.created_at DESC, c.id DESC`,
    [],
  );
  const creations: Creation[] = [];
  for (const row of rows) {
    const creation = await getCreation(run, toBigInt(row["id"]));
    if (creation !== null) {
      // The list view carries the header facts + count, not the
      // member rows (GetCreation fills those).
      creations.push(
        create(CreationSchema, {
          id: creation.id,
          kind: creation.kind,
          title: creation.title,
          createdBy: creation.createdBy,
          createdAt: creation.createdAt,
          derivationJson: creation.derivationJson,
          members: [],
          memberCount: creation.memberCount,
        }),
      );
    }
  }
  return creations;
}

export interface UpdateMembersInput {
  creationId: bigint;
  addListingIds: bigint[];
  removeListingIds: bigint[];
  actor: string;
  /** The caller's store; only the creator's store may edit (§16.4 item 11). */
  actorStoreId: bigint;
}

/** Raised when someone other than the creator's store edits a creation. */
export class CreationPermissionError extends Error {}

/**
 * The ONLY way a creation's membership changes (§3.8): an explicit
 * edit naming the listings to add and to remove. The edit appends a
 * creation_edit receipt with the from/to member sets. A no-op edit
 * writes no receipt — a receipt asserts a change.
 */
export async function updateCreationMembers(
  deps: CreationDeps,
  input: UpdateMembersInput,
): Promise<Creation> {
  let changed = false;
  await deps.begin(async (tx) => {
    const exists = await tx(
      `SELECT id, created_by_store_id FROM public.creations
        WHERE id = $1 FOR UPDATE`,
      [input.creationId],
    );
    if (exists.length === 0) {
      throw new Error(`creation ${input.creationId} not found`);
    }
    if (toBigInt(exists[0]["created_by_store_id"]) !== input.actorStoreId) {
      throw new CreationPermissionError(
        `only the creator may edit creation ${input.creationId}`,
      );
    }
    const currentRows = await tx(
      `SELECT listing_id FROM public.creation_members WHERE creation_id = $1`,
      [input.creationId],
    );
    const current = currentRows.map((r) => toBigInt(r["listing_id"]));
    const currentSet = new Set(current.map((id) => id.toString()));
    const adds = [...new Set(input.addListingIds)].filter(
      (id) => !currentSet.has(id.toString()),
    );
    const removes = [...new Set(input.removeListingIds)].filter((id) =>
      currentSet.has(id.toString()),
    );
    if (adds.length === 0 && removes.length === 0) return;

    for (const listingId of adds) {
      const snapshot = await resolveListingSnapshot(tx, listingId);
      if (snapshot === null) {
        throw new Error(`listing ${listingId} not found`);
      }
      await tx(
        `INSERT INTO public.creation_members
           (creation_id, listing_id, edition_ref_id, work_ref_id, local_work_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          input.creationId,
          snapshot.listingId,
          snapshot.editionRefId,
          snapshot.workRefId,
          snapshot.localWorkId,
        ],
      );
    }
    for (const listingId of removes) {
      await tx(
        `DELETE FROM public.creation_members
         WHERE creation_id = $1 AND listing_id = $2`,
        [input.creationId, listingId],
      );
    }
    const after = [
      ...current.filter(
        (id) => !removes.some((r) => r.toString() === id.toString()),
      ),
      ...adds,
    ];
    await appendIdentityEvent(tx, {
      creationId: input.creationId,
      eventType: "creation_edit",
      actor: input.actor,
      fromState: { members: current.map((id) => id.toString()) },
      toState: { members: after.map((id) => id.toString()) },
      manifest: {
        added: adds.map((id) => id.toString()),
        removed: removes.map((id) => id.toString()),
      },
    });
    changed = true;
  });
  void changed;
  const updated = await getCreation(deps.run, input.creationId);
  if (updated === null) throw new Error("updateCreationMembers: row vanished");
  return updated;
}
