// MerchantService implementation (reads: Route B P1; writes: P3).
// Port of backend/services/merchant_service.go.

import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";

import { requireIdentity } from "../auth/basic";
import type { QueryRunner, TransactionRunner } from "../db/client";
import { linkListingPathA, lookupLocalPrefill } from "../db/identity";
import {
  assertIdentity,
  listReviewBand,
  rankCandidates,
  rescoreResiduePairs,
  resolveListingPathB,
} from "../db/pathb";
import { enqueueTask } from "../db/tasks";
import {
  createBook,
  deleteBook,
  DuplicateIsbnError,
  getLowStockBooks,
  getMerchantBooks,
  getSoldBooks,
  updateBookDetails,
  updateStock,
} from "../db/queries";
import {
  BookNotFoundError,
  lookupBookByISBN,
} from "../external/google-books";
import { InvalidISBNError, normalizeISBN } from "../external/isbn";
import {
  lookupOlBookInfo,
  type OlBookInfo,
  type OlEditionInfo,
} from "../external/open-library";
import { canonicalISBN13 } from "../identity/isbn13";
import {
  type CopyrightAnswer,
  type CopyrightField,
  isCopyrightField,
  narrowByAnswers,
  pickDiscriminatingQuestion,
} from "../identity/shortlist";
import {
  AddBookResponseSchema,
  AssertIdentityResponseSchema,
  Genre,
  GetLowStockBooksResponseSchema,
  GetMerchantBooksResponseSchema,
  GetSoldBooksResponseSchema,
  IdentityCandidateSchema,
  ListReviewBandResponseSchema,
  LookupBookByISBNResponseSchema,
  MerchantService,
  RemoveBookResponseSchema,
  ReviewProposalSchema,
  SuggestIdentityCandidatesResponseSchema,
  CopyrightOptionSchema,
  CopyrightQuestionSchema,
  UpdateBookResponseSchema,
  UpdateStockResponseSchema,
} from "../gen/bookstore_pb";

/** Enum value → proto name ("FICTION"), as Go's Enum.String() produces. */
function enumName(table: Record<number, string>, value: number): string {
  return table[value] ?? "";
}

/** Mirrors Go's db-error mapping in the merchant service: CodeInternal. */
function internal(err: unknown): ConnectError {
  return new ConnectError(
    err instanceof Error ? err.message : String(err),
    Code.Internal,
  );
}

const RFC3339_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Parses an RFC 3339 timestamp filter, mirroring Go's parseOptionalTime.
 * Proto3 has no null for strings, so an empty value means the bound is
 * unset (returns null). The parsed instant is returned as an ISO string
 * for the query layer's ::timestamp parameters.
 */
export function parseOptionalTime(field: string, value: string): string | null {
  if (value === "") {
    return null;
  }
  const match = RFC3339_PATTERN.exec(value);
  const instant = match ? new Date(value) : new Date(Number.NaN);
  // Reject the strings Date would silently normalise (e.g. Feb 30) by
  // round-tripping the calendar fields for UTC ("Z") inputs.
  const fieldsValid =
    match !== null &&
    (match[8] !== "Z" ||
      (instant.getUTCFullYear() === Number(match[1]) &&
        instant.getUTCMonth() + 1 === Number(match[2]) &&
        instant.getUTCDate() === Number(match[3]) &&
        instant.getUTCHours() === Number(match[4]) &&
        instant.getUTCMinutes() === Number(match[5]) &&
        instant.getUTCSeconds() === Number(match[6])));
  if (match === null || Number.isNaN(instant.getTime()) || !fieldsValid) {
    throw new ConnectError(
      `invalid ${field}: expected RFC 3339, e.g. 2026-01-02T15:04:05Z`,
      Code.InvalidArgument,
    );
  }
  return instant.toISOString();
}

/**
 * Optional P4 wiring. When `identity` is present, AddBook runs one
 * Path A pass over the new listing after the (P3-parity) upsert. When
 * it is absent (unit tests, tooling), AddBook behaves exactly as it
 * did at P3. `fetchFn` injects the HTTP implementation for the
 * prefill lookups, as in the external clients' own options.
 */
export interface MerchantServiceDeps {
  identity?: {
    begin: TransactionRunner;
    lookupEdition?: (isbn13: string) => Promise<OlEditionInfo | null>;
  };
  /**
   * The throttled + memoised Open Library prefill lookup
   * (createOpenLibraryBookInfoLookup: ≤3 req/s, 10-minute cache,
   * negatives included). Production wiring (connect-app.ts) always
   * supplies the shared per-isolate instance — LookupBookByISBN is a
   * PUBLIC endpoint, and calling the raw lookupOlBookInfo from it
   * would let a burst get the Worker's egress IP rate-limited by OL
   * and break the Path A fallback too (PR #67 fix round item 2). When
   * absent (unit seams), the raw lookup is used with `fetchFn`.
   */
  lookupBookInfo?: (isbn13: string) => Promise<OlBookInfo | null>;
  fetchFn?: typeof fetch;
  /**
   * PR 5 Path B online wiring. `enabled` is the PATHB_ONLINE_ENABLED
   * feature flag (ships dark). When absent, Path B is disabled:
   * Suggest/ListReviewBand answer enabled=false and AssertIdentity
   * fails with FailedPrecondition rather than writing assertions
   * into a system whose serving is dark.
   */
  pathb?: {
    begin: TransactionRunner;
    enabled: boolean;
  };
}

export function createMerchantService(
  run: QueryRunner,
  googleBooksApiKey: string | undefined,
  deps: MerchantServiceDeps = {},
): Partial<ServiceImpl<typeof MerchantService>> {
  /**
   * Resolution after a listing write (AddBook, and UpdateBook when an
   * identity field changed): one Path A pass (§3.1), then a Path B task
   * for an ISBN-less listing (§3.5) that the cron sweep resolves. Linking
   * is derived data: a failure is logged and never fails the write the
   * merchant already succeeded at.
   */
  async function resolveAfterWrite(listing: {
    id: bigint;
    isbn: string;
    title: string;
    author: string;
  }): Promise<void> {
    if (deps.identity !== undefined) {
      try {
        await linkListingPathA(
          {
            run,
            begin: deps.identity.begin,
            lookupEdition: deps.identity.lookupEdition,
          },
          listing,
        );
      } catch (err) {
        console.log(`Path A linking failed for listing ${listing.id}:`, err);
      }
    }
    if (
      deps.pathb !== undefined &&
      deps.pathb.enabled &&
      listing.isbn.trim() === ""
    ) {
      try {
        await enqueueTask(run, {
          kind: "pathb_resolve",
          listingId: listing.id,
          priority: 0,
        });
      } catch (err) {
        console.log(
          `Path B task enqueue failed for listing ${listing.id}:`,
          err,
        );
      }
    }
  }

function validateListingFields(req: {price:number;publicationYear:number;pageCount:number;genre:Genre;stockQuantity?:number}) {
  if (!Number.isFinite(req.price) || req.price < 0 || req.publicationYear < 0 || req.pageCount < 0 || (req.stockQuantity !== undefined && req.stockQuantity < 0) || Genre[req.genre] === undefined) {
    throw new ConnectError("price, publication year, page count and stock quantity must not be negative, and genre must be a known value", Code.InvalidArgument);
  }
}

  return {
    async addBook(req, ctx) {
      const identity = requireIdentity(ctx);
      validateListingFields(req);
      try {
        const book = await createBook(run, identity.storeId, {
          isbn: req.isbn,
          title: req.title,
          author: req.author,
          genre: enumName(Genre, req.genre),
          publisher: req.publisher,
          publicationYear: req.publicationYear,
          pageCount: req.pageCount,
          language: req.language,
          coverImageUrl: req.coverImageUrl,
          description: req.description,
          price: req.price,
          stockQuantity: req.stockQuantity,
        });
        if (book !== undefined) {
          await resolveAfterWrite({
            id: book.id,
            isbn: req.isbn,
            title: req.title,
            author: req.author,
          });
        }
        return create(AddBookResponseSchema, { book });
      } catch (err) {
        throw internal(err);
      }
    },

    async removeBook(req, ctx) {
      const identity = requireIdentity(ctx);
      try {
        await deleteBook(run, req.bookId, identity.storeId);
        return create(RemoveBookResponseSchema, {
          message: "Book successfully removed",
        });
      } catch (err) {
        throw internal(err);
      }
    },

    async updateStock(req, ctx) {
      const identity = requireIdentity(ctx);
      try {
        const book = await updateStock(
          run,
          req.bookId,
          identity.storeId,
          req.quantityToAdd,
        );
        return create(UpdateStockResponseSchema, { book });
      } catch (err) {
        throw internal(err);
      }
    },

    // Listing edit (plan §16.6 item 43): the owning store edits its
    // listing in place. When an identity field changed, the listing is
    // re-resolved exactly as at AddBook, and every listing↔listing pair
    // it is part of is re-scored, so a corrected title or author can
    // lift (or add) a veto without waiting for a reference refresh.
    async updateBook(req, ctx) {
      const identity = requireIdentity(ctx);
      if (req.title.trim() === "" || req.author.trim() === "") {
        throw new ConnectError(
          "title and author are required",
          Code.InvalidArgument,
        );
      }
      // 0 means "unknown" for year/pages (proto3, as at AddBook); a
      // negative value is never a real book and would poison the
      // identity fields Path A/B read. Price must be a real amount.
      validateListingFields(req);
      let result: Awaited<ReturnType<typeof updateBookDetails>>;
      try {
        result = await updateBookDetails(run, req.bookId, identity.storeId, {
          isbn: req.isbn.trim(),
          title: req.title.trim(),
          author: req.author.trim(),
          genre: enumName(Genre, req.genre),
          publisher: req.publisher.trim(),
          publicationYear: req.publicationYear,
          pageCount: req.pageCount,
          language: req.language.trim(),
          coverImageUrl: req.coverImageUrl,
          description: req.description,
          price: req.price,
        });
      } catch (err) {
        if (err instanceof DuplicateIsbnError) {
          throw new ConnectError(err.message, Code.AlreadyExists);
        }
        if (err instanceof Error && err.message === "book not found or unauthorized") {
          throw new ConnectError(err.message, Code.NotFound);
        }
        throw internal(err);
      }
      const { book, identityChanged } = result;
      if (identityChanged) {
        await resolveAfterWrite({
          id: book.id,
          isbn: book.isbn,
          title: book.title,
          author: book.author,
        });
        if (deps.pathb !== undefined && deps.pathb.enabled) {
          try {
            await rescoreResiduePairs(
              { run, begin: deps.pathb.begin, enabled: true },
              { listingId: book.id },
            );
          } catch (err) {
            console.log(`Pair re-score failed for listing ${book.id}:`, err);
          }
        }
      }
      return create(UpdateBookResponseSchema, {
        book,
        reresolved: identityChanged,
      });
    },

    async getMerchantBooks(req, ctx) {
      const identity = requireIdentity(ctx);
      try {
        const books = await getMerchantBooks(run, identity.storeId, req.includeSoldOut);
        return create(GetMerchantBooksResponseSchema, { books });
      } catch (err) {
        throw internal(err);
      }
    },

    async getSoldBooks(req, ctx) {
      const identity = requireIdentity(ctx);
      const startDate = parseOptionalTime("start_date", req.startDate);
      const endDate = parseOptionalTime("end_date", req.endDate);
      if (startDate !== null && endDate !== null && startDate > endDate) {
        throw new ConnectError(
          "start_date must not be after end_date",
          Code.InvalidArgument,
        );
      }
      try {
        const sales = await getSoldBooks(run, identity.storeId, startDate, endDate);
        return create(GetSoldBooksResponseSchema, { sales });
      } catch (err) {
        throw internal(err);
      }
    },

    async getLowStockBooks(req, ctx) {
      const identity = requireIdentity(ctx);
      const threshold = req.threshold === 0 ? 5 : req.threshold;
      try {
        const books = await getLowStockBooks(run, identity.storeId, threshold);
        return create(GetLowStockBooksResponseSchema, { books });
      } catch (err) {
        throw internal(err);
      }
    },

    // Public endpoint (see auth/basic.ts PUBLIC_PROCEDURES): validate
    // strictly, since the ISBN is embedded in an upstream search query,
    // and never echo upstream errors to unauthenticated callers.
    // The §4.6 prefill, in the data rule's order (§4.1): the local
    // ISBN index first, then one Open Library lookup, then live Google
    // Books. Google is a transient display source only — its
    // description and cover are flagged *_transient so the form shows
    // them with attribution but never submits them (its Terms §5(e)
    // forbids persisting them), and it is never an identity source.
    // The endpoint stays public, exactly as at P1.
    async lookupBookByISBN(req) {
      let isbn: string;
      try {
        isbn = normalizeISBN(req.isbn);
      } catch (err) {
        if (err instanceof InvalidISBNError) {
          throw new ConnectError(err.message, Code.InvalidArgument);
        }
        throw err;
      }
      const isbn13 = canonicalISBN13(isbn) ?? isbn;

      // 1. Local ISBN index — the seeded catalogue already knows it.
      try {
        const local = await lookupLocalPrefill(run, isbn13);
        if (local !== null) {
          return create(LookupBookByISBNResponseSchema, {
            title: local.title,
            author: local.author,
            publisher: local.publisher,
            publicationYear: local.publicationYear,
            pageCount: local.pageCount,
            description: "",
            // §4.5: OL covers are linked, never stored or proxied.
            coverImageUrl: `https://covers.openlibrary.org/b/isbn/${isbn13}-L.jpg`,
            categories: local.categories,
            source: "local_index",
            attribution: "",
            descriptionTransient: false,
            coverTransient: false,
          });
        }
      } catch (err) {
        console.log(`Local ISBN prefill for ${isbn13} failed:`, err);
      }

      // 2. Open Library — open data, attributed, submittable. Routed
      // through the shared throttled + memoised lookup when wired
      // (production always wires it; see MerchantServiceDeps).
      try {
        const ol =
          deps.lookupBookInfo !== undefined
            ? await deps.lookupBookInfo(isbn13)
            : await lookupOlBookInfo(isbn13, { fetchFn: deps.fetchFn });
        if (ol !== null) {
          return create(LookupBookByISBNResponseSchema, {
            title: ol.title,
            author: ol.author,
            publisher: ol.publisher,
            publicationYear: ol.publicationYear,
            pageCount: ol.pageCount,
            description: ol.description,
            coverImageUrl: ol.coverImageUrl,
            categories: ol.categories,
            source: "open_library",
            attribution: "Open Library",
            descriptionTransient: false,
            coverTransient: false,
          });
        }
      } catch (err) {
        console.log(`Open Library prefill for ${isbn13} failed:`, err);
      }

      // 3. Google Books — transient display only (see header comment).
      try {
        const info = await lookupBookByISBN(isbn, {
          apiKey: googleBooksApiKey,
          fetchFn: deps.fetchFn,
        });
        return create(LookupBookByISBNResponseSchema, {
          title: info.title,
          author: info.author,
          publisher: info.publisher,
          publicationYear: info.publicationYear,
          pageCount: info.pageCount,
          description: info.description,
          coverImageUrl: info.coverImageUrl,
          categories: info.categories,
          source: "google_books",
          attribution:
            "Data from Google Books — for reference only; the description and cover are not saved with the book.",
          descriptionTransient: true,
          coverTransient: true,
        });
      } catch (err) {
        if (err instanceof BookNotFoundError) {
          throw new ConnectError(err.message, Code.NotFound);
        }
        console.log(`ISBN lookup for ${isbn} failed:`, err);
        throw new ConnectError(
          "book lookup service unavailable",
          Code.Unavailable,
        );
      }
    },

    // Path B assisted entry (§3.5): ranked candidates in ONE round
    // trip. With a listing_id, the pass also writes its evidence rows
    // (the review band's proposals); with listing_id 0 (the form,
    // before AddBook) it is a preview and writes nothing. Propose-
    // only: candidates are proposals for the merchant to confirm —
    // the merchant's pick goes through AssertIdentity, the same write
    // path the review screen uses.
    async suggestIdentityCandidates(req, ctx) {
      requireIdentity(ctx);
      const pathb = deps.pathb;
      if (pathb === undefined || !pathb.enabled) {
        return create(SuggestIdentityCandidatesResponseSchema, {
          enabled: false,
          candidates: [],
        });
      }
      try {
        const listing = {
          id: req.listingId,
          title: req.title,
          author: req.author,
          publisher: req.publisher === "" ? null : req.publisher,
          publicationYear: req.publicationYear === 0 ? null : req.publicationYear,
          pageCount: req.pageCount === 0 ? null : req.pageCount,
          language: req.language === "" ? null : req.language,
          isbn13: req.isbn13 === "" ? null : req.isbn13,
        };
        const depsB = { run, begin: pathb.begin, enabled: true };
        const preview = req.listingId === 0n;
        const all = preview
          ? await rankCandidates(depsB, listing)
          : (await resolveListingPathB(depsB, listing)).ranked;
        // Flow (b) in assisted entry (§16.4 item 6): narrow the preview by
        // the merchant's copyright-page answers, then ask the one question
        // that best splits what is left. Fields already answered, the ISBN
        // (the form offers candidates only without one) and the facets the
        // merchant typed are never asked.
        const answers: CopyrightAnswer[] = preview
          ? req.answers
              .filter((a) => isCopyrightField(a.field))
              .map((a) => ({ field: a.field as CopyrightField, valueKey: a.valueKey }))
          : [];
        const ranked = narrowByAnswers(all, answers);
        const known: CopyrightField[] = ["isbn", ...answers.map((a) => a.field)];
        if (listing.publisher !== null) known.push("publisher");
        if (listing.publicationYear !== null) known.push("publish_year");
        if (listing.pageCount !== null) known.push("pages");
        const question = preview
          ? pickDiscriminatingQuestion(
              ranked.filter((c) => c.outcome === "proposed"),
              { exclude: known },
            )
          : null;
        return create(SuggestIdentityCandidatesResponseSchema, {
          enabled: true,
          question:
            question === null
              ? undefined
              : create(CopyrightQuestionSchema, {
                  field: question.field,
                  questionEn: question.question.en,
                  questionZh: question.question.zh,
                  candidateCount: question.candidateCount,
                  expectedRemaining: question.expectedRemaining,
                  options: question.options.map((o) =>
                    create(CopyrightOptionSchema, {
                      valueKey: o.value,
                      en: o.en,
                      zh: o.zh,
                      editionIds: o.editionIds,
                    }),
                  ),
                }),
          candidates: ranked.map((c) =>
            create(IdentityCandidateSchema, {
              editionId: c.editionId,
              workId: c.workId,
              editionTitle: c.editionTitle ?? "",
              workTitle: c.workTitle ?? "",
              authorDisplay: c.authorDisplay ?? "",
              isbn13: c.isbn13 ?? "",
              score: c.score,
              outcome: c.outcome,
              rejectReason: c.rejectReason ?? "",
              identifierBand: c.bands.identifier_band,
              titleBand: c.bands.title_band,
              authorBand: c.bands.author_band,
              yearBand: c.bands.year_band,
              publisherBand: c.bands.publisher_band,
              languageBand: c.bands.language_band,
              pagesBand: c.bands.pages_band,
              workVeto: c.bands.work_veto,
              editionVeto: c.bands.edition_veto,
              suppressedByAssertion: c.suppressedByAssertion,
            }),
          ),
        });
      } catch (err) {
        throw internal(err);
      }
    },

    // The review band (§3.5/Step 6): proposed evidence, best first,
    // with the bands a reviewer reads before asserting anything.
    async listReviewBand(req, ctx) {
      requireIdentity(ctx);
      const pathb = deps.pathb;
      if (pathb === undefined || !pathb.enabled) {
        return create(ListReviewBandResponseSchema, {
          enabled: false,
          proposals: [],
        });
      }
      try {
        // Clamp the caller's limit to [1, 100]: passed through raw,
        // -1 would reach Postgres as LIMIT ALL and a huge value is a
        // self-inflicted scan. 0 keeps its proto3 meaning: default.
        const limit =
          req.limit === 0 ? 50 : Math.min(100, Math.max(1, req.limit));
        const proposals = await listReviewBand(run, limit);
        return create(ListReviewBandResponseSchema, {
          enabled: true,
          proposals: proposals.map((p) =>
            create(ReviewProposalSchema, {
              evidenceId: p.evidenceId,
              listingId: p.listingId,
              listingTitle: p.listingTitle,
              listingAuthor: p.listingAuthor,
              editionId: p.editionId ?? 0n,
              workId: p.workId ?? 0n,
              workTitle: p.workTitle ?? "",
              score: p.score ?? 0,
              bandsJson: p.bands === null ? "" : JSON.stringify(p.bands),
              candidateListingId: p.candidateListingId ?? 0n,
              candidateListingTitle: p.candidateListingTitle ?? "",
              candidateListingAuthor: p.candidateListingAuthor ?? "",
            }),
          ),
        });
      } catch (err) {
        throw internal(err);
      }
    },

    // THE assertions write path — shared by assisted entry and the
    // review screen (one implementation, db/pathb.assertIdentity).
    async assertIdentity(req, ctx) {
      const identity = requireIdentity(ctx);
      const pathb = deps.pathb;
      if (pathb === undefined || !pathb.enabled) {
        throw new ConnectError(
          "Path B online serving is disabled (PATHB_ONLINE_ENABLED)",
          Code.FailedPrecondition,
        );
      }
      if (
        req.candidateKind !== "ref_work" &&
        req.candidateKind !== "ref_edition" &&
        req.candidateKind !== "local_work" &&
        req.candidateKind !== "listing"
      ) {
        throw new ConnectError(
          "candidate_kind must be ref_work, ref_edition, local_work or listing",
          Code.InvalidArgument,
        );
      }
      if (req.relation !== "same" && req.relation !== "not_same") {
        throw new ConnectError(
          "relation must be same or not_same",
          Code.InvalidArgument,
        );
      }
      if (req.level !== "work" && req.level !== "edition") {
        throw new ConnectError(
          "level must be work or edition",
          Code.InvalidArgument,
        );
      }
      if (req.listingId <= 0n) {
        throw new ConnectError(
          "listing_id must be a positive id",
          Code.InvalidArgument,
        );
      }
      if (req.candidateId <= 0n) {
        throw new ConnectError(
          "candidate_id must be a positive id",
          Code.InvalidArgument,
        );
      }
      try {
        // Candidate existence, checked before any write: without it a
        // mistyped candidate id writes an assertion that links
        // nothing, silently. An edition candidate whose work is NULL
        // (ref_editions.work_ref_id is nullable) can never derive a
        // link either — asserting 'same' on it would surface later as
        // an FK violation or a silent no-op, so it is refused here
        // with a clean InvalidArgument.
        if (req.candidateKind === "ref_edition") {
          const rows = await run(
            `SELECT work_ref_id FROM public.ref_editions WHERE id = $1`,
            [req.candidateId],
          );
          if (rows.length === 0) {
            throw new ConnectError(
              `candidate edition ${req.candidateId} does not exist`,
              Code.InvalidArgument,
            );
          }
          const workRef = rows[0]["work_ref_id"];
          if (
            req.relation === "same" &&
            (workRef === null || workRef === undefined || BigInt(String(workRef)) === 0n)
          ) {
            throw new ConnectError(
              `candidate edition ${req.candidateId} has no work to link to`,
              Code.InvalidArgument,
            );
          }
        } else if (req.candidateKind === "ref_work") {
          const rows = await run(
            `SELECT id FROM public.ref_works WHERE id = $1`,
            [req.candidateId],
          );
          if (rows.length === 0) {
            throw new ConnectError(
              `candidate work ${req.candidateId} does not exist`,
              Code.InvalidArgument,
            );
          }
        } else if (req.candidateKind === "listing") {
          // A listing↔listing assertion (§16.6 item 7): residue.ts
          // groups from these. The schema forbids a self pair.
          if (req.candidateId === req.listingId) {
            throw new ConnectError(
              "candidate listing must differ from listing_id",
              Code.InvalidArgument,
            );
          }
          const rows = await run(
            `SELECT id FROM public.books WHERE id = $1`,
            [req.candidateId],
          );
          if (rows.length === 0) {
            throw new ConnectError(
              `candidate listing ${req.candidateId} does not exist`,
              Code.InvalidArgument,
            );
          }
        } else {
          const rows = await run(
            `SELECT id FROM public.local_works WHERE id = $1`,
            [req.candidateId],
          );
          if (rows.length === 0) {
            throw new ConnectError(
              `candidate local work ${req.candidateId} does not exist`,
              Code.InvalidArgument,
            );
          }
        }
        const out = await assertIdentity(
          { run, begin: pathb.begin, enabled: true },
          {
            listingId: req.listingId,
            candidateKind: req.candidateKind,
            candidateId: req.candidateId,
            relation: req.relation,
            level: req.level,
            assertedBy: identity.username,
            reason: req.reason === "" ? null : req.reason,
          },
        );
        return create(AssertIdentityResponseSchema, {
          assertionId: out.assertionId,
          linkStatus: out.linkStatus,
          workRefId: out.workRefId ?? 0n,
          editionRefId: out.editionRefId ?? 0n,
          localWorkId: out.localWorkId ?? 0n,
          suppressedProposals: out.suppressedProposals,
          recoveredIsbn13: out.recoveredIsbn13 ?? "",
        });
      } catch (err) {
        // Validation ConnectErrors keep their code; only genuine
        // DB-layer failures map to Internal (the Go-parity rule).
        if (err instanceof ConnectError) throw err;
        throw internal(err);
      }
    },
  };
}
