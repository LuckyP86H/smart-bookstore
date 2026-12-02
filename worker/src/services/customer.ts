// CustomerService implementation (reads: Route B P1; writes: P3).
// Port of backend/services/customer_service.go.

import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";

import { requireIdentity, requireMerchant } from "../auth/basic";
import type { QueryRunner, TransactionRunner } from "../db/client";
import {
  addReview,
  checkoutCart,
  getAvailableBooks,
  getBookById,
  getBookReviews,
  getPurchaseHistory,
  purchaseBook,
} from "../db/queries";
import {
  createCreation,
  getCreation,
  listCreations,
  updateCreationMembers,
  CreationPermissionError,
} from "../db/creations";
import { rejoinWorkForDemo, splitWorkForDemo } from "../db/demo";
import { getWork } from "../db/works";
import {
  AddReviewResponseSchema,
  CheckoutCartResponseSchema,
  CreateCreationResponseSchema,
  CustomerService,
  DemoRejoinWorkResponseSchema,
  DemoSplitWorkResponseSchema,
  Genre,
  GetAvailableBooksResponseSchema,
  GetBookDetailsResponseSchema,
  GetBookReviewsResponseSchema,
  GetCreationResponseSchema,
  GetPurchaseHistoryResponseSchema,
  ListCreationsResponseSchema,
  PurchaseBookResponseSchema,
  SortOrder,
  UpdateCreationMembersResponseSchema,
} from "../gen/bookstore_pb";

/** Mirrors Go's db-error mapping in the customer service: CodeInternal. */
function internal(err: unknown): ConnectError {
  return new ConnectError(
    err instanceof Error ? err.message : String(err),
    Code.Internal,
  );
}

/** Enum value → proto name ("FICTION"), as Go's Enum.String() produces. */
function enumName(table: Record<number, string>, value: number): string {
  return table[value] ?? "";
}

export interface CustomerServiceOptions {
  /**
   * PR 6 reversibility demo gate (env WORK_DEMO_ENABLED). Defaults
   * off when absent; connect-app.ts passes the env value (production
   * config currently enables it). When off, GetWork reports
   * demo_enabled=false and the demo RPCs answer enabled=false having
   * written nothing.
   */
  demoEnabled?: boolean;
}

export function createCustomerService(
  run: QueryRunner,
  begin: TransactionRunner,
  options: CustomerServiceOptions = {},
): Partial<ServiceImpl<typeof CustomerService>> {
  const demoEnabled = options.demoEnabled ?? false;
  return {
    async purchaseBook(req, ctx) {
      const identity = requireIdentity(ctx);
      // Go normalises a non-positive quantity to 1 rather than erroring.
      const quantity = req.quantity <= 0 ? 1 : req.quantity;
      try {
        const sale = await purchaseBook(
          run,
          begin,
          req.bookId,
          identity.storeId,
          quantity,
        );
        return create(PurchaseBookResponseSchema, {
          message: `Successfully purchased ${quantity} copy(ies)`,
          sale,
        });
      } catch (err) {
        throw internal(err);
      }
    },

    async checkoutCart(req, ctx) {
      const identity = requireIdentity(ctx);
      if (req.items.length === 0) {
        throw new ConnectError("cart is empty", Code.InvalidArgument);
      }
      // Same per-item quantity normalisation as PurchaseBook (Go).
      const items = req.items.map((item) => ({
        bookId: item.bookId,
        quantity: item.quantity <= 0 ? 1 : item.quantity,
      }));
      try {
        const sales = await checkoutCart(begin, identity.storeId, items);
        return create(CheckoutCartResponseSchema, {
          message: `Successfully checked out ${sales.length} item(s)`,
          sales,
        });
      } catch (err) {
        throw internal(err);
      }
    },

    async addReview(req, ctx) {
      const identity = requireIdentity(ctx);
      // Go validates the rating before touching the database.
      if (req.rating < 1 || req.rating > 5) {
        throw new ConnectError(
          "rating must be between 1 and 5",
          Code.InvalidArgument,
        );
      }
      try {
        const review = await addReview(
          run,
          req.bookId,
          identity.storeId,
          req.rating,
          req.reviewText,
        );
        return create(AddReviewResponseSchema, { review });
      } catch (err) {
        throw internal(err);
      }
    },

    async getAvailableBooks(req) {
      // The Go service lowercases the free-text filters before the query
      // layer wraps them in %…% and matches them against LOWER() columns.
      const filter = {
        searchQuery: req.searchQuery.toLowerCase(),
        genreFilter: enumName(Genre, req.genreFilter),
        authorFilter: req.authorFilter.toLowerCase(),
        minPrice: req.minPrice,
        maxPrice: req.maxPrice,
        sortOrder: enumName(SortOrder, req.sortOrder),
        page: req.page,
        pageSize: req.pageSize,
      };
      try {
        const { books, totalCount } = await getAvailableBooks(run, filter);
        return create(GetAvailableBooksResponseSchema, {
          books,
          totalCount,
          // Go echoes the request's raw page/page_size, even when the
          // query layer applied its defaults (page 1 / size 20) — a quirk
          // preserved deliberately for parity.
          page: req.page,
          pageSize: req.pageSize,
        });
      } catch (err) {
        throw internal(err);
      }
    },

    async getBookDetails(req) {
      // The Go service maps every failure of this lookup — missing book or
      // database error alike — to CodeNotFound.
      try {
        const book = await getBookById(run, req.bookId);
        if (book === null) {
          throw new Error("book not found");
        }
        return create(GetBookDetailsResponseSchema, { book });
      } catch (err) {
        throw new ConnectError(
          err instanceof Error ? err.message : String(err),
          Code.NotFound,
        );
      }
    },

    async getBookReviews(req) {
      try {
        const reviews = await getBookReviews(run, req.bookId);
        return create(GetBookReviewsResponseSchema, { reviews });
      } catch (err) {
        throw internal(err);
      }
    },

    async getPurchaseHistory(_req, ctx) {
      const identity = requireIdentity(ctx);
      try {
        const purchases = await getPurchaseHistory(run, identity.storeId);
        return create(GetPurchaseHistoryResponseSchema, { purchases });
      } catch (err) {
        throw internal(err);
      }
    },

    // GetWork (plan §8) — Worker-only; the Go backend does not serve
    // this RPC (Go parity is frozen at the P3 surface, §12 decision
    // 8). Like the other customer reads it needs no specific identity,
    // just the authenticated caller the interceptor already enforced.
    async getWork(req) {
      if (req.bookId === 0n && req.workId === 0n) {
        throw new ConnectError(
          "book_id or work_id is required",
          Code.InvalidArgument,
        );
      }
      try {
        const work = await getWork(
          run,
          {
            bookId: req.bookId === 0n ? undefined : req.bookId,
            workId: req.workId === 0n ? undefined : req.workId,
          },
          { demoEnabled },
        );
        if (work === null) {
          throw new ConnectError("work not found", Code.NotFound);
        }
        return work;
      } catch (err) {
        if (err instanceof ConnectError) {
          throw err;
        }
        throw internal(err);
      }
    },

    // Born-identified creations (plan §3.8/§8, PR 6) — Worker-only.
    // The creator is the authenticated identity; the derivation is
    // recorded at birth and membership changes only by explicit edit.
    async createCreation(req, ctx) {
      const identity = requireIdentity(ctx);
      try {
        const creation = await createCreation(
          { run, begin },
          {
            kind: req.kind,
            title: req.title,
            createdByStoreId: identity.storeId,
            createdBy: identity.username,
            listingIds: req.listingIds,
          },
        );
        return create(CreateCreationResponseSchema, { creation });
      } catch (err) {
        throw new ConnectError(
          err instanceof Error ? err.message : String(err),
          Code.InvalidArgument,
        );
      }
    },

    async getCreation(req) {
      try {
        const creation = await getCreation(run, req.creationId);
        if (creation === null) {
          throw new ConnectError("creation not found", Code.NotFound);
        }
        return create(GetCreationResponseSchema, { creation });
      } catch (err) {
        if (err instanceof ConnectError) {
          throw err;
        }
        throw internal(err);
      }
    },

    async listCreations() {
      try {
        const creations = await listCreations(run);
        return create(ListCreationsResponseSchema, { creations });
      } catch (err) {
        throw internal(err);
      }
    },

    async updateCreationMembers(req, ctx) {
      const identity = requireIdentity(ctx);
      try {
        const creation = await updateCreationMembers(
          { run, begin },
          {
            creationId: req.creationId,
            addListingIds: req.addListingIds,
            removeListingIds: req.removeListingIds,
            actor: identity.username,
            actorStoreId: identity.storeId,
          },
        );
        return create(UpdateCreationMembersResponseSchema, { creation });
      } catch (err) {
        if (err instanceof CreationPermissionError) {
          throw new ConnectError(err.message, Code.PermissionDenied);
        }
        throw new ConnectError(
          err instanceof Error ? err.message : String(err),
          Code.InvalidArgument,
        );
      }
    },

    // Gated reversibility demo (plan §9 Step 7, PR 6). Merchants only
    // (§16.4 item 11): the moved listings are synthetic fixtures owned by
    // seed stores, so "owns the listing" cannot be the rule. When the gate
    // is off the RPCs answer enabled=false and write nothing (the
    // PR 5 dark-shipping pattern); when on, db/demo.ts's fences
    // (synthetic-only, assertion-free) still apply.
    async demoSplitWork(req, ctx) {
      requireMerchant(ctx);
      if (!demoEnabled) {
        return create(DemoSplitWorkResponseSchema, { enabled: false });
      }
      try {
        const result = await splitWorkForDemo(
          { run, begin, enabled: demoEnabled },
          req.workId,
          req.listingIds,
        );
        return create(DemoSplitWorkResponseSchema, {
          enabled: true,
          before: result.before,
          after: result.after,
          splitWork: result.splitWork,
          assertionsCount: result.assertionsCount,
        });
      } catch (err) {
        throw new ConnectError(
          err instanceof Error ? err.message : String(err),
          Code.InvalidArgument,
        );
      }
    },

    async demoRejoinWork(req, ctx) {
      requireMerchant(ctx);
      if (!demoEnabled) {
        return create(DemoRejoinWorkResponseSchema, { enabled: false });
      }
      try {
        const result = await rejoinWorkForDemo(
          { run, begin, enabled: demoEnabled },
          req.workId,
          req.listingIds,
        );
        return create(DemoRejoinWorkResponseSchema, {
          enabled: true,
          before: result.before,
          after: result.after,
          assertionsCount: result.assertionsCount,
        });
      } catch (err) {
        throw new ConnectError(
          err instanceof Error ? err.message : String(err),
          Code.InvalidArgument,
        );
      }
    },
  };
}
