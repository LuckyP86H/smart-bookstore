import { describe, expect, it } from "vitest";

import { createTestDoubleCredentialChecker } from "../auth/test-double";
import { serveConnectRequest } from "../connect-app";
import type { QueryRow, QueryRunner, QueryValue, TransactionRunner } from "../db/client";
import type { Env } from "../env";

// UpdateBook (plan §16.6 item 43), driven through the router with stub
// runners. Listing 10 belongs to store 1 (merchant1) and has no ISBN.

const ENV = { GOOGLE_BOOKS_API_KEY: undefined } as unknown as Env;
const MERCHANT1 = ["merchant1", "password1"] as const;
const MERCHANT2 = ["merchant2", "password2"] as const;
const CUSTOMER = ["customer", "password"] as const;

const OLD = {
  isbn: "",
  title: "Hong lou meng",
  author: "Cao Xueqin",
  publisher: "",
  publication_year: 0,
  page_count: 0,
  language: "zh",
};

function world(opts: { duplicate?: boolean } = {}) {
  const calls: { text: string; values: readonly QueryValue[] }[] = [];
  const run: QueryRunner = async (text, values = []) => {
    calls.push({ text, values });
    if (text.includes("FROM books") && text.includes("WHERE id = $1 AND store_id = $2") && text.trimStart().startsWith("SELECT")) {
      return values[0] === 10n && values[1] === 1n ? ([{ ...OLD }] as QueryRow[]) : [];
    }
    if (text.includes("UPDATE books") && text.includes("SET isbn = $3")) {
      if (opts.duplicate) throw Object.assign(new Error("duplicate key"), { code: "23505" });
      if (values[0] !== 10n || values[1] !== 1n) return [];
      return [
        {
          id: 10n, store_id: 1n, isbn: values[2], title: values[3], author: values[4],
          genre: values[5], publisher: values[6], publication_year: values[7],
          page_count: values[8], language: values[9], cover_image_url: values[10],
          description: values[11], price: values[12], stock_quantity: 3,
          total_sold: 0, average_rating: 0, created_at: new Date(), is_synthetic: false,
        },
      ] as QueryRow[];
    }
    if (text.includes("INSERT INTO public.tasks")) return [{ id: 1n }] as QueryRow[];
    return [];
  };
  const begin: TransactionRunner = async (fn) => fn(run);
  return { run, begin, calls };
}

function body(overrides: Record<string, unknown> = {}) {
  return {
    bookId: "10",
    isbn: "",
    title: OLD.title,
    author: OLD.author,
    publisher: "",
    publicationYear: 0,
    pageCount: 0,
    language: "zh",
    price: 12.5,
    ...overrides,
  };
}

async function updateBook(b: unknown, auth: readonly [string, string], w = world()) {
  const res = await serveConnectRequest(
    new Request("https://worker.test/bookstore.v1.MerchantService/UpdateBook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${btoa(`${auth[0]}:${auth[1]}`)}`,
      },
      body: JSON.stringify(b),
    }),
    ENV,
    w.run,
    {
      checker: createTestDoubleCredentialChecker(),
      begin: w.begin,
      pathA: { lookupEdition: async () => null },
      pathbEnabled: true,
    },
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown>, w };
}

const taskInserts = (w: ReturnType<typeof world>) =>
  w.calls.filter((c) => c.text.includes("INSERT INTO public.tasks"));
const pairRescores = (w: ReturnType<typeof world>) =>
  w.calls.filter((c) => c.text.includes("n.candidate_listing_id = $4"));

describe("UpdateBook", () => {
  it("a corrected author re-resolves: Path B task queued and the listing's pairs re-scored", async () => {
    const { status, json, w } = await updateBook(body({ author: "Xueqin Cao" }), MERCHANT1);
    expect(status).toBe(200);
    expect(json.reresolved).toBe(true);
    expect((json.book as { author: string }).author).toBe("Xueqin Cao");
    expect(taskInserts(w)).toHaveLength(1);
    expect(taskInserts(w)[0].values).toContain(10n);
    expect(pairRescores(w)).toHaveLength(1);
    expect(pairRescores(w)[0].values[3]).toBe(10n);
  });

  it("a price-only edit saves without re-resolving", async () => {
    const { status, json, w } = await updateBook(body({ price: 20 }), MERCHANT1);
    expect(status).toBe(200);
    expect(json.reresolved ?? false).toBe(false);
    expect(taskInserts(w)).toHaveLength(0);
    expect(pairRescores(w)).toHaveLength(0);
  });

  it("another store's listing answers not_found and writes nothing", async () => {
    const { status, json, w } = await updateBook(body({ author: "X" }), MERCHANT2);
    expect(status).toBe(404);
    expect(json.code).toBe("not_found");
    expect(w.calls.filter((c) => /^\s*(INSERT|UPDATE|DELETE)\b/.test(c.text))).toEqual([]);
  });

  it("a customer is refused by the role gate", async () => {
    const { status, json } = await updateBook(body(), CUSTOMER);
    expect(status).toBe(403);
    expect(json.code).toBe("permission_denied");
  });

  it("an ISBN already on another of the store's listings answers already_exists", async () => {
    const { status, json } = await updateBook(body({ isbn: "9787020002207" }), MERCHANT1, world({ duplicate: true }));
    expect(status).toBe(409);
    expect(json.code).toBe("already_exists");
  });

  it("refuses negative price, year or page count without writing", async () => {
    for (const bad of [{ price: -1 }, { publicationYear: -5 }, { pageCount: -1 }, { genre: 999 }]) {
      const { status, json, w } = await updateBook(body(bad), MERCHANT1);
      expect(status).toBe(400);
      expect(json.code).toBe("invalid_argument");
      expect(w.calls.filter((c) => /^\s*(INSERT|UPDATE|DELETE)\b/.test(c.text))).toEqual([]);
    }
  });

  it("a whitespace-only title change does not re-resolve", async () => {
    const { status, json, w } = await updateBook(body({ title: "  Hong lou meng  " }), MERCHANT1);
    expect(status).toBe(200);
    expect(json.reresolved ?? false).toBe(false);
    expect(taskInserts(w)).toHaveLength(0);
  });

  it("refuses an empty title or author", async () => {
    const { status, json } = await updateBook(body({ title: "  " }), MERCHANT1);
    expect(status).toBe(400);
    expect(json.code).toBe("invalid_argument");
  });

  it("AddBook refuses negative fields, negative stock and unknown genre without writing", async () => {
    for (const bad of [{ price: -1 }, { publicationYear: -5 }, { pageCount: -1 }, { stockQuantity: -1 }, { genre: 999 }]) {
      const w = world();
      const res = await serveConnectRequest(new Request("https://worker.test/bookstore.v1.MerchantService/AddBook", { method: "POST", headers: { "content-type": "application/json", authorization: "Basic " + btoa(MERCHANT1.join(":")) }, body: JSON.stringify({ title: "T", author: "A", price: 1, stockQuantity: 1, ...bad }) }), ENV, w.run, { checker: createTestDoubleCredentialChecker(), begin: w.begin, pathA: { lookupEdition: async () => null }, pathbEnabled: true });
      expect(res.status).toBe(400);
      expect(w.calls.filter((c) => /^\s*(INSERT|UPDATE|DELETE)\b/.test(c.text))).toEqual([]);
    }
  });
});
