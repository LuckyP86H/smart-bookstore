// Path A — ISBN identity resolution (plan §3.1, Step 4).
//
// A listing arrives with marketplace-shaped data and (sometimes) an
// ISBN. Path A derives the canonical ISBN-13, joins the slice-scoped
// isbn_index to the edition that ISBN names, checks the listing's own
// title/author against that edition (the lying-ISBN guard), and only
// then writes the listing_links row — with its full lineage: an
// ai_runs pair, an evidence row, a listing_facets row, and an
// identity_events row, per the PR 2 schema's semantics.
//
// Properties the plan demands and this module keeps:
//   * Join-only. The listing's stored ISBN and the books upsert are
//     untouched (P3 parity); linking runs after the upsert.
//   * An invalid ISBN is not an error — it is no evidence. No attempt.
//   * Guard disagreement NEVER auto-links: the candidate is recorded
//     as rejected evidence (negative lineage, the §12 item-1 pattern),
//     and a pre-existing auto-link that stops agreeing is removed.
//   * Multiple guard-passing candidates NEVER auto-link either: each
//     is recorded as proposed evidence for the review band (Step 6).
//   * A person's decision outranks the ISBN (plan §3.6: assertions are
//     constraints the derivation must respect). Path A leaves a
//     confirmed link alone, does not pull a listing out of a residue
//     group a person put it in, and never links to an edition or work a
//     person rejected for this listing (readDecisions).
//   * An automatic link never outlives the ISBN it was derived from.
//     When the merchant clears or changes the ISBN and the new value
//     gives no single edition, the old link is removed with a receipt
//     (removeStaleLink). A person's confirmed link is never removed
//     this way, and neither is a link whose ISBN is unchanged: there a
//     miss only means the fallback lookup was unavailable.
//   * Google Books is never consulted here. The only fallback for an
//     index miss is ONE Open Library ISBN lookup (injected, rate-
//     limited + memoised by the caller); its result only counts when
//     the edition it names is already in the reference tables — the
//     API response itself is never persisted (§4.1).
//
// A listing gets one Path A pass when it is added, and another when an
// edit changes an identity field (UpdateBook). A reference refresh
// re-runs it over every ISBN'd listing (scripts/refresh). AddBook
// never retries silently.

import { finishRun, startRun } from "../ai/runs";
import {
  agreementBands,
  bandsPass,
  bandsScore,
  normalizeForAgreement,
  type AgreementBands,
} from "../identity/agreement";
import { canonicalISBN13 } from "../identity/isbn13";
import type { OlEditionInfo } from "../external/open-library";
import type { Db, QueryRunner, TransactionRunner } from "./client";
import { appendIdentityEvent } from "./receipts";

export interface PathADeps {
  run: QueryRunner;
  begin: TransactionRunner;
  /** Single-lookup fallback for index misses (Open Library). */
  lookupEdition?: (isbn13: string) => Promise<OlEditionInfo | null>;
}

export interface ListingForLinking {
  id: bigint;
  isbn: string;
  title: string;
  author: string;
}

/** `staleLinkRemoved`: the pass found no single edition and removed the
 * automatic link an earlier ISBN had produced. */
export type LinkOutcome =
  | { status: "no_isbn"; staleLinkRemoved: boolean }
  | { status: "invalid_isbn"; staleLinkRemoved: boolean }
  | { status: "no_candidate"; isbn13: string; staleLinkRemoved: boolean }
  | {
      status: "ambiguous";
      isbn13: string;
      candidateCount: number;
      staleLinkRemoved: boolean;
    }
  | { status: "demoted"; isbn13: string; bands: AgreementBands }
  /** A person already decided: `confirmed` keeps their link as it is,
   * `rejected` means every edition this ISBN names was refused. */
  | {
      status: "asserted";
      isbn13: string;
      decision: "confirmed" | "rejected";
      staleLinkRemoved: boolean;
    }
  | {
      status: "linked" | "already_linked";
      isbn13: string;
      editionId: bigint;
      workRefId: bigint;
      source: "isbn_index" | "open_library";
      bands: AgreementBands;
    };

interface Candidate {
  editionId: bigint;
  editionTitle: string | null;
  workRefId: bigint | null;
  workTitle: string | null;
  authorDisplay: string | null;
}

interface ExistingLink {
  editionRefId: bigint | null;
  workRefId: bigint | null;
  localWorkId: bigint | null;
  status: string | null;
  /** The ISBN-13 the link was derived from (listing_facets, written by
   * writeLink in the link's own transaction). */
  derivedIsbn13: string | null;
}

function toBigIntOrNull(value: unknown): bigint | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "number") {
    return BigInt(Math.trunc(value));
  }
  return BigInt(String(value));
}

function toTextOrNull(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return String(value);
}

const CANDIDATE_COLUMNS = `
  e.id AS edition_id, e.title AS edition_title,
  e.work_ref_id AS work_ref_id, w.title AS work_title,
  wk.author_display AS author_display`;

function candidateFromRow(row: Record<string, unknown>): Candidate {
  return {
    editionId: toBigIntOrNull(row["edition_id"]) ?? 0n,
    editionTitle: toTextOrNull(row["edition_title"]),
    workRefId: toBigIntOrNull(row["work_ref_id"]),
    workTitle: toTextOrNull(row["work_title"]),
    authorDisplay: toTextOrNull(row["author_display"]),
  };
}

async function candidatesByIsbn(
  run: QueryRunner,
  isbn13: string,
): Promise<Candidate[]> {
  const rows = await run(
    `SELECT ${CANDIDATE_COLUMNS}
     FROM isbn_index i
     JOIN ref_editions e ON e.id = i.edition_ref_id
     LEFT JOIN ref_works w ON w.id = e.work_ref_id
     LEFT JOIN works wk ON wk.work_ref_id = e.work_ref_id
     WHERE i.isbn13 = $1
     ORDER BY e.id`,
    [isbn13],
  );
  return rows.map(candidateFromRow);
}

async function candidateByEditionKey(
  run: QueryRunner,
  editionKey: string,
): Promise<Candidate | null> {
  const rows = await run(
    `SELECT ${CANDIDATE_COLUMNS}
     FROM ref_editions e
     LEFT JOIN ref_works w ON w.id = e.work_ref_id
     LEFT JOIN works wk ON wk.work_ref_id = e.work_ref_id
     WHERE e.source = 'openlibrary' AND e.source_key = $1
     ORDER BY e.snapshot_id
     LIMIT 1`,
    [editionKey],
  );
  return rows.length === 0 ? null : candidateFromRow(rows[0]);
}

async function getExistingLink(
  run: QueryRunner,
  listingId: bigint,
): Promise<ExistingLink | null> {
  const rows = await run(
    `SELECT edition_ref_id, work_ref_id, local_work_id, status,
            (SELECT f.isbn13 FROM listing_facets f
             WHERE f.listing_id = $1) AS derived_isbn13
     FROM listing_links WHERE listing_id = $1`,
    [listingId],
  );
  if (rows.length === 0) {
    return null;
  }
  return {
    editionRefId: toBigIntOrNull(rows[0]["edition_ref_id"]),
    workRefId: toBigIntOrNull(rows[0]["work_ref_id"]),
    localWorkId: toBigIntOrNull(rows[0]["local_work_id"]),
    status: toTextOrNull(rows[0]["status"]),
    derivedIsbn13: toTextOrNull(rows[0]["derived_isbn13"]),
  };
}

interface Decisions {
  rejectedEditions: Set<bigint>;
  rejectedWorks: Set<bigint>;
  /** A standing listing↔listing 'same' names this listing (either side). */
  groupedByPerson: boolean;
}

/**
 * The standing human decisions about a listing: the latest assertion per
 * pair wins (§16.6 item 41), as in pathb.ts deriveListingInTx, and as
 * there the assertion's level is not consulted. A listing↔listing pair
 * is unordered.
 */
async function readDecisions(
  run: QueryRunner,
  listingId: bigint,
): Promise<Decisions> {
  const rows = await run(
    `SELECT CASE WHEN left_id = $1 THEN right_kind ELSE left_kind END AS kind,
            CASE WHEN left_id = $1 THEN right_id ELSE left_id END AS target_id,
            relation
     FROM public.assertions
     WHERE (left_kind = 'listing' AND left_id = $1)
        OR (left_kind = 'listing' AND right_kind = 'listing' AND right_id = $1)
     ORDER BY id ASC`,
    [listingId],
  );
  const latest = new Map<string, { kind: string; id: bigint; relation: string }>();
  for (const row of rows) {
    const kind = String(row["kind"] ?? "");
    const id = toBigIntOrNull(row["target_id"]) ?? 0n;
    latest.set(`${kind}|${id}`, { kind, id, relation: String(row["relation"] ?? "") });
  }
  const decisions: Decisions = {
    rejectedEditions: new Set(),
    rejectedWorks: new Set(),
    groupedByPerson: false,
  };
  for (const { kind, id, relation } of latest.values()) {
    if (relation === "same") {
      if (kind === "listing") decisions.groupedByPerson = true;
    } else if (kind === "ref_edition") {
      decisions.rejectedEditions.add(id);
    } else if (kind === "ref_work") {
      decisions.rejectedWorks.add(id);
    }
  }
  return decisions;
}

async function insertEvidence(
  runner: QueryRunner,
  listingId: bigint,
  candidate: Candidate,
  bands: AgreementBands,
  outcome: "auto_linked" | "proposed" | "rejected",
  opts: { unlessUnchanged?: boolean } = {},
): Promise<bigint> {
  // The schema's exactly-one-candidate CHECK: an evidence row names
  // ONE candidate. For Path A that is the edition the ISBN resolved
  // to (the work is reached through the edition, never named twice).
  // `unlessUnchanged`: Path A re-runs on edits and refreshes, so a
  // proposal or rejection identical to its newest Path A row (no model
  // version) is not written again (§3.6: a rejected pair is never
  // re-proposed unchanged). Returns 0 when nothing was written.
  const rows = await runner(
    `INSERT INTO evidence
       (listing_id, candidate_edition_id, candidate_work_id,
        candidate_local_work_id, model_version_id, total_score, weights,
        bands, outcome)
     SELECT $1::bigint, $2::bigint, NULL, NULL, NULL, $3::numeric,
            $4::jsonb, $5::jsonb, $6::text
     WHERE NOT ($7::boolean AND EXISTS (
       SELECT 1 FROM (
         SELECT bands, outcome FROM evidence
         WHERE listing_id = $1::bigint AND candidate_edition_id = $2::bigint
           AND model_version_id IS NULL
         ORDER BY id DESC LIMIT 1
       ) newest
       WHERE newest.bands = $5::jsonb AND newest.outcome = $6::text))
     RETURNING id`,
    [
      listingId,
      candidate.editionId,
      bandsScore(bands),
      { isbn: 1 },
      bands,
      outcome,
      opts.unlessUnchanged === true,
    ],
  );
  return toBigIntOrNull(rows[0]?.["id"]) ?? 0n;
}

function linkStateJson(link: ExistingLink | null): Record<string, unknown> {
  if (link === null) {
    return { link: null };
  }
  return {
    edition_ref_id: link.editionRefId?.toString() ?? null,
    work_ref_id: link.workRefId?.toString() ?? null,
    local_work_id: link.localWorkId?.toString() ?? null,
  };
}

async function writeLink(
  deps: PathADeps,
  listing: ListingForLinking,
  isbn13: string,
  source: "isbn_index" | "open_library",
  candidate: Candidate & { workRefId: bigint },
  bands: AgreementBands,
  existing: ExistingLink | null,
): Promise<void> {
  // F3 option C (LAYOUT-DECISION §3, user-decided 2026-11-15): the
  // success path below is exactly the original shape — startRun /
  // finishRun inside the link transaction, so a committed 'ok' run
  // always corresponds to a committed link. Only the failure path is
  // new: when the transaction rolls back, its ai_runs row vanishes
  // with it, so the catch block writes ONE compensating run on the
  // non-transactional handle (see writeCompensatingErrorRun).
  const runInput = { path: "a", isbn13, source };
  try {
    await deps.begin(async (tx) => {
      // ai/runs.ts works against the Db shape; inside the transaction
      // the run's writes must go through the tx runner.
      const txDb: Db = { run: tx, begin: deps.begin, close: async () => {} };
      const runId = await startRun(txDb, {
        kind: "derive_listing_links",
        provider: "worker",
        listingId: listing.id,
        input: runInput,
      });
      const evidenceId = await insertEvidence(
        tx,
        listing.id,
        candidate,
        bands,
        "auto_linked",
      );
      // PR 6 follow-up (folded in): ensure the works projection row
      // exists for the linked work — the same ON CONFLICT DO NOTHING
      // insert PR 5's re-derivation runs. Without it, a Path A link
      // to a work outside the seeded slice left GetWork with a link
      // but no projection row to resolve (the known gap works.ts
      // recorded at PR 3). author_display stays NULL for the same
      // reason as in pathb.ts: the reference schema stores no
      // work→author linkage to copy, and the listing's merchant-typed
      // author would be a fabrication.
      await tx(
        `INSERT INTO works (work_ref_id, local_work_id, title, author_display)
         SELECT w.id, NULL, w.title, NULL FROM ref_works w WHERE w.id = $1
         ON CONFLICT (work_ref_id) DO NOTHING`,
        [candidate.workRefId],
      );
      await tx(
        `INSERT INTO listing_links
         (listing_id, edition_ref_id, work_ref_id, local_work_id,
          status, derivation_run_id)
       VALUES ($1, $2, $3, NULL, 'automatic', $4)
       ON CONFLICT (listing_id) DO UPDATE SET
         edition_ref_id = EXCLUDED.edition_ref_id,
         work_ref_id = EXCLUDED.work_ref_id,
         local_work_id = NULL,
         status = 'automatic',
         derivation_run_id = EXCLUDED.derivation_run_id,
         updated_at = now()`,
        [listing.id, candidate.editionId, candidate.workRefId, runId],
      );
      // Minimal facets (the §3.2 facet PARSER is PR 4's Path B work;
      // Path A records the join inputs it actually used).
      await tx(
        `INSERT INTO listing_facets
         (listing_id, isbn13, title_key, author_keys, language)
       VALUES ($1, $2, $3, $4, NULL)
       ON CONFLICT (listing_id) DO UPDATE SET
         isbn13 = EXCLUDED.isbn13,
         title_key = EXCLUDED.title_key,
         author_keys = EXCLUDED.author_keys,
         updated_at = now()`,
        [
          listing.id,
          isbn13,
          normalizeForAgreement(listing.title) || null,
          [normalizeForAgreement(listing.author)].filter((a) => a !== ""),
        ],
      );
      await appendIdentityEvent(tx, {
        listingId: listing.id,
        eventType: existing === null ? "link" : "relink",
        actor: "path-a",
        fromState: linkStateJson(existing),
        toState: {
          edition_ref_id: candidate.editionId.toString(),
          work_ref_id: candidate.workRefId.toString(),
        },
        evidenceIds: [evidenceId],
        manifest: { path: "a", isbn13, source, bands },
      });
      await finishRun(txDb, runId, {
        output: {
          edition_ref_id: candidate.editionId.toString(),
          work_ref_id: candidate.workRefId.toString(),
          bands,
        },
      });
    });
  } catch (err) {
    // The link transaction has rolled back by the time control reaches
    // here (deps.begin rejects only after rollback), so the attempt's
    // in-transaction ai_runs row is gone. Record the failure on the
    // outer handle, then rethrow the ORIGINAL error: callers keep the
    // exact failure they would have seen without the ledger write
    // (AddBook's caller logs it; link_seed aborts on it).
    await writeCompensatingErrorRun(deps, listing, runInput, candidate, bands, err);
    throw err;
  }
}

/**
 * F3 option C's compensating record: ONE ai_runs row for a rolled-back
 * link attempt, written start+finish on the non-transactional handle
 * so it is born in its terminal 'error' state — in the normal case
 * this path can never leave an orphaned 'running' row. (Qualified in
 * the PR #67 fix round: the compensating write swallows ALL its own
 * errors by design, so if finishRun itself were to throw after
 * startRun succeeded, that one row would stay 'running' — the swallow
 * is correct, because the ledger must never mask the real link
 * failure, but the guarantee is a normal-case one, not absolute.) It
 * carries the attempt's inputs
 * (the same payload the in-transaction startRun used) and the caught
 * error; it cannot carry the rolled-back run's id, which never
 * committed — the inputs are the linkage. A failure of the
 * compensating write itself is swallowed: the ledger must never mask
 * or replace the real link failure the caller is about to receive.
 */
async function writeCompensatingErrorRun(
  deps: PathADeps,
  listing: ListingForLinking,
  runInput: { path: string; isbn13: string; source: "isbn_index" | "open_library" },
  candidate: Candidate & { workRefId: bigint },
  bands: AgreementBands,
  err: unknown,
): Promise<void> {
  const outerDb: Db = { run: deps.run, begin: deps.begin, close: async () => {} };
  try {
    const runId = await startRun(outerDb, {
      kind: "derive_listing_links",
      provider: "worker",
      listingId: listing.id,
      input: runInput,
    });
    await finishRun(outerDb, runId, {
      status: "error",
      error: err instanceof Error ? err.message : String(err),
      output: {
        edition_ref_id: candidate.editionId.toString(),
        work_ref_id: candidate.workRefId.toString(),
        bands,
        compensated: true,
      },
    });
  } catch {
    // Deliberately empty — see the doc comment above.
  }
}

async function writeDemotion(
  deps: PathADeps,
  listing: ListingForLinking,
  isbn13: string,
  named: { candidate: Candidate; bands: AgreementBands },
  existing: ExistingLink | null,
): Promise<void> {
  if (existing === null) {
    await insertEvidence(
      deps.run,
      listing.id,
      named.candidate,
      named.bands,
      "rejected",
      { unlessUnchanged: true },
    );
    return;
  }
  // A link existed and the listing no longer agrees with it: remove it
  // and leave the full trail (rejected evidence + unlink event).
  await deps.begin(async (tx) => {
    const evidenceId = await insertEvidence(
      tx,
      listing.id,
      named.candidate,
      named.bands,
      "rejected",
    );
    await tx(`DELETE FROM listing_links WHERE listing_id = $1`, [listing.id]);
    // The facet tracks the listing's current ISBN, as in removeStaleLink:
    // left at the old value it would keep witnessing for the edition
    // just unlinked when the ISBN itself was the edit.
    await tx(
      `UPDATE listing_facets SET isbn13 = $2, updated_at = now()
       WHERE listing_id = $1`,
      [listing.id, isbn13],
    );
    await appendIdentityEvent(tx, {
      listingId: listing.id,
      eventType: "unlink",
      actor: "path-a",
      fromState: linkStateJson(existing),
      toState: { link: null },
      evidenceIds: [evidenceId],
      manifest: {
        path: "a",
        isbn13,
        reason: "guard_disagreement",
        bands: named.bands,
      },
    });
  });
}

/**
 * Removes the automatic edition link an EARLIER ISBN produced, when the
 * listing's current ISBN no longer yields a single edition. Returns
 * whether a link was removed.
 *
 * `isbn13` is the current canonical ISBN, or null when it is blank or
 * invalid. The ISBN facet moves with the link: Path B reads it as an
 * identifier witness, so a leftover value would keep proposing the
 * edition the merchant just corrected away.
 */
async function removeStaleLink(
  deps: PathADeps,
  listing: ListingForLinking,
  isbn13: string | null,
  reason: "no_isbn" | "invalid_isbn" | "no_candidate" | "ambiguous" | "rejected",
): Promise<boolean> {
  const existing = await getExistingLink(deps.run, listing.id);
  if (
    existing === null ||
    existing.status !== "automatic" ||
    existing.editionRefId === null ||
    (isbn13 !== null && existing.derivedIsbn13 === isbn13)
  ) {
    return false;
  }
  let removed = false;
  await deps.begin(async (tx) => {
    // Re-checked in the statement: a person may have confirmed the link
    // since it was read.
    const rows = await tx(
      `DELETE FROM listing_links WHERE listing_id = $1
         AND status = 'automatic' AND edition_ref_id = $2
       RETURNING listing_id`,
      [listing.id, existing.editionRefId],
    );
    if (rows.length === 0) return;
    await tx(
      `UPDATE listing_facets SET isbn13 = $2, updated_at = now()
       WHERE listing_id = $1`,
      [listing.id, isbn13],
    );
    await appendIdentityEvent(tx, {
      listingId: listing.id,
      eventType: "unlink",
      actor: "path-a",
      fromState: linkStateJson(existing),
      toState: { link: null },
      evidenceIds: [],
      manifest: {
        path: "a",
        isbn13,
        previous_isbn13: existing.derivedIsbn13,
        reason: `stale_isbn:${reason}`,
      },
    });
    removed = true;
  });
  return removed;
}

/**
 * One Path A pass over one listing. See the module header for the
 * rules; the outcome is returned (never thrown) for every data-shaped
 * situation — only infrastructure failures (DB down) propagate.
 */
export async function linkListingPathA(
  deps: PathADeps,
  listing: ListingForLinking,
): Promise<LinkOutcome> {
  if (listing.isbn.trim() === "") {
    return {
      status: "no_isbn",
      staleLinkRemoved: await removeStaleLink(deps, listing, null, "no_isbn"),
    };
  }
  const isbn13 = canonicalISBN13(listing.isbn);
  if (isbn13 === null) {
    return {
      status: "invalid_isbn",
      staleLinkRemoved: await removeStaleLink(deps, listing, null, "invalid_isbn"),
    };
  }

  const existing = await getExistingLink(deps.run, listing.id);
  const decisions = await readDecisions(deps.run, listing.id);
  if (
    existing !== null &&
    (existing.status === "confirmed" ||
      (existing.localWorkId !== null && decisions.groupedByPerson))
  ) {
    return {
      status: "asserted",
      isbn13,
      decision: "confirmed",
      staleLinkRemoved: false,
    };
  }

  let source: "isbn_index" | "open_library" = "isbn_index";
  let candidates = await candidatesByIsbn(deps.run, isbn13);
  if (candidates.length === 0 && deps.lookupEdition !== undefined) {
    let ol: OlEditionInfo | null = null;
    try {
      ol = await deps.lookupEdition(isbn13);
    } catch {
      ol = null; // an unavailable fallback is a miss, not a failure
    }
    if (ol !== null && ol.editionKey !== "") {
      const found = await candidateByEditionKey(deps.run, ol.editionKey);
      if (found !== null) {
        candidates = [found];
        source = "open_library";
      }
    }
  }

  // An edition with no work cannot be a listing_links target (the
  // schema requires edition+work together), so it is not a candidate.
  const named = candidates.filter(
    (c): c is Candidate & { workRefId: bigint } => c.workRefId !== null,
  );
  const linkable = named.filter(
    (c) =>
      !decisions.rejectedEditions.has(c.editionId) &&
      !decisions.rejectedWorks.has(c.workRefId),
  );
  if (named.length > 0 && linkable.length === 0) {
    return {
      status: "asserted",
      isbn13,
      decision: "rejected",
      staleLinkRemoved: await removeStaleLink(deps, listing, isbn13, "rejected"),
    };
  }
  if (linkable.length === 0) {
    return {
      status: "no_candidate",
      isbn13,
      staleLinkRemoved: await removeStaleLink(deps, listing, isbn13, "no_candidate"),
    };
  }

  const scored = linkable.map((candidate) => ({
    candidate,
    bands: agreementBands(listing, candidate),
  }));
  const passing = scored.filter((s) => bandsPass(s.bands));

  if (passing.length === 1) {
    const { candidate, bands } = passing[0];
    if (
      existing !== null &&
      existing.editionRefId === candidate.editionId &&
      existing.workRefId === candidate.workRefId &&
      existing.localWorkId === null
    ) {
      // The same edition can be reached by a different ISBN (an edit, or
      // a refresh that reassigns it). The link is unchanged, but the
      // facet Path B reads as a witness must name the current ISBN.
      if (existing.derivedIsbn13 !== isbn13) {
        await deps.run(
          `INSERT INTO listing_facets (listing_id, isbn13)
           VALUES ($1, $2)
           ON CONFLICT (listing_id) DO UPDATE SET
             isbn13 = EXCLUDED.isbn13, updated_at = now()`,
          [listing.id, isbn13],
        );
      }
      return {
        status: "already_linked",
        isbn13,
        editionId: candidate.editionId,
        workRefId: candidate.workRefId,
        source,
        bands,
      };
    }
    await writeLink(deps, listing, isbn13, source, candidate, bands, existing);
    return {
      status: "linked",
      isbn13,
      editionId: candidate.editionId,
      workRefId: candidate.workRefId,
      source,
      bands,
    };
  }

  if (passing.length > 1) {
    // Genuine ambiguity between editions of (usually) the same work:
    // precision first — propose all, link none (Step 6's review band).
    // The proposed evidence rows are written in ONE transaction on the
    // tx handle (fix round 2026-11-16, evaluating the review's nit):
    // previously each insert ran on the non-transactional handle, so a
    // mid-loop failure left a partial evidence set. The wrap is small
    // and fits the existing handle structure (writeLink/writeDemotion
    // already transact their multi-row writes the same way), so it is
    // done here rather than parked.
    await deps.begin(async (tx) => {
      for (const { candidate, bands } of passing) {
        await insertEvidence(tx, listing.id, candidate, bands, "proposed", {
          unlessUnchanged: true,
        });
      }
    });
    return {
      status: "ambiguous",
      isbn13,
      candidateCount: passing.length,
      staleLinkRemoved: await removeStaleLink(deps, listing, isbn13, "ambiguous"),
    };
  }

  // Candidates exist but none agree: the lying-ISBN demotion. The
  // candidate recorded is the least-disagreeing one, for the evidence row.
  const closest = [...scored].sort(
    (a, b) => bandsScore(b.bands) - bandsScore(a.bands),
  )[0];
  await writeDemotion(deps, listing, isbn13, closest, existing);
  return { status: "demoted", isbn13, bands: closest.bands };
}

export interface LocalPrefill {
  title: string;
  author: string;
  publisher: string;
  publicationYear: number;
  pageCount: number;
  categories: string[];
}

/**
 * The LookupBookByISBN local-index step (§4.6 order step 1): the ISBN
 * is already in the seeded catalogue, so the prefill comes from the
 * reference tables — no API call at all. When several editions share
 * the ISBN (printings), the earliest-loaded edition wins; the form is
 * a prefill, and the merchant confirms the details.
 */
export async function lookupLocalPrefill(
  run: QueryRunner,
  isbn13: string,
): Promise<LocalPrefill | null> {
  const rows = await run(
    `SELECT e.title AS title, e.publisher AS publisher,
            e.publish_year AS publish_year, e.page_count AS page_count,
            wk.author_display AS author_display,
            wk.categories AS categories
     FROM isbn_index i
     JOIN ref_editions e ON e.id = i.edition_ref_id
     LEFT JOIN works wk ON wk.work_ref_id = e.work_ref_id
     WHERE i.isbn13 = $1
     ORDER BY e.id
     LIMIT 1`,
    [isbn13],
  );
  if (rows.length === 0) {
    return null;
  }
  const row = rows[0];
  const categories = row["categories"];
  return {
    title: toTextOrNull(row["title"]) ?? "",
    author: toTextOrNull(row["author_display"]) ?? "",
    publisher: toTextOrNull(row["publisher"]) ?? "",
    publicationYear:
      toBigIntOrNull(row["publish_year"]) === null
        ? 0
        : Number(toBigIntOrNull(row["publish_year"])),
    pageCount:
      toBigIntOrNull(row["page_count"]) === null
        ? 0
        : Number(toBigIntOrNull(row["page_count"])),
    categories: Array.isArray(categories)
      ? categories.map((c) => String(c))
      : [],
  };
}
