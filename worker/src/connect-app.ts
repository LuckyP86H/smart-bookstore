// ConnectRPC serving for the Worker: builds the Connect-ES router for both
// bookstore services and adapts between the Worker's fetch API and the
// Connect universal handlers. index.ts routes /bookstore.v1.* here.
//
// A fresh router (and a fresh Hyperdrive client) is built per request: the
// service implementations close over the request's query runner, and
// Hyperdrive's documented pattern is one client per request.

import {
  createConnectRouter,
  createContextValues,
} from "@connectrpc/connect";
import type {
  UniversalServerRequest,
  UniversalServerResponse,
} from "@connectrpc/connect/protocol";

import {
  createAuthInterceptor,
  type CredentialChecker,
} from "./auth/basic";
import {
  createStoreCredentialChecker,
  passwordPolicyFromEnv,
} from "./auth/store-checker";
import {
  createDb,
  type QueryRunner,
  type TransactionRunner,
} from "./db/client";
import type { Env } from "./env";
import {
  createOpenLibraryBookInfoLookup,
  createOpenLibraryEditionLookup,
  type OlBookInfo,
  type OlEditionInfo,
} from "./external/open-library";
import { CustomerService, MerchantService } from "./gen/bookstore_pb";
import { createCustomerService } from "./services/customer";
import { createMerchantService } from "./services/merchant";

export interface ServeConnectOptions {
  /**
   * Credential checker to authenticate with. Defaults to the production
   * PBKDF2 checker (auth/store-checker.ts) over the given query runner;
   * tests inject the fixture double or a fixture-backed real checker.
   */
  checker?: CredentialChecker;
  /** ctx.waitUntil, forwarded to the default checker for lazy rehash. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /**
   * Transaction runner for the purchase paths (P3). handleConnectRequest
   * supplies the real Hyperdrive-backed one; tests inject a fake. When
   * omitted, PurchaseBook / CheckoutCart fail loudly (CodeInternal)
   * rather than ever running outside a transaction.
   */
  begin?: TransactionRunner;
  /**
   * P4 Path A: when present, AddBook links each new listing after its
   * upsert, using `begin` for the link transaction and this Open
   * Library lookup as the single-lookup fallback. handleConnectRequest
   * wires it; tests omit it and AddBook stays exactly the P3 behaviour.
   */
  pathA?: {
    lookupEdition?: (isbn13: string) => Promise<OlEditionInfo | null>;
  };
  /**
   * P4 §4.6 prefill: the throttled + memoised Open Library BookInfo
   * lookup the public LookupBookByISBN endpoint must use (≤3 req/s,
   * 10-minute cache incl. negatives). handleConnectRequest wires the
   * shared per-isolate instance; tests may inject their own.
   */
  bookInfoLookup?: (isbn13: string) => Promise<OlBookInfo | null>;
  /**
   * HTTP implementation for the prefill lookups (Open Library / Google
   * Books). Tests inject a stub; production uses the global fetch.
   */
  fetchFn?: typeof fetch;
  /**
   * P4 PR 5 Path B online: feature flag (env PATHB_ONLINE_ENABLED).
   * handleConnectRequest passes the env value (wrangler.jsonc
   * currently sets "true"); tests may inject. When false/absent the
   * merchant service still wires the begin runner but reports Path B
   * disabled.
   */
  pathbEnabled?: boolean;
  /**
   * P4 PR 6 reversibility demo: feature flag (env WORK_DEMO_ENABLED),
   * same pattern as pathbEnabled.
   */
  demoEnabled?: boolean;
}

/** The begin used when no transaction runner was wired: always fails. */
const unavailableBegin: TransactionRunner = async () => {
  throw new Error(
    "database transactions are not available in this serving context",
  );
};

/**
 * Serves one Connect request against an explicit query runner (the seam
 * the unit tests use; handleConnectRequest supplies the real one).
 */
export async function serveConnectRequest(
  request: Request,
  env: Env,
  run: QueryRunner,
  options: ServeConnectOptions = {},
): Promise<Response> {
  const checker =
    options.checker ??
    createStoreCredentialChecker({
      run,
      policy: passwordPolicyFromEnv(env),
      waitUntil: options.waitUntil,
    });
  const router = createConnectRouter({
    interceptors: [createAuthInterceptor(checker)],
  });
  router.service(
    MerchantService,
    createMerchantService(run, env.GOOGLE_BOOKS_API_KEY, {
      identity:
        options.pathA !== undefined
          ? {
              begin: options.begin ?? unavailableBegin,
              lookupEdition: options.pathA.lookupEdition,
            }
          : undefined,
      fetchFn: options.fetchFn,
      lookupBookInfo: options.bookInfoLookup,
      pathb: {
        begin: options.begin ?? unavailableBegin,
        enabled: options.pathbEnabled ?? false,
      },
    }),
  );
  router.service(
    CustomerService,
    createCustomerService(run, options.begin ?? unavailableBegin, {
      demoEnabled: options.demoEnabled ?? false,
    }),
  );

  const { pathname } = new URL(request.url);
  const handler = router.handlers.find((h) => h.requestPath === pathname);
  if (handler === undefined) {
    return new Response("not found", { status: 404 });
  }

  const universalResponse = await handler({
    httpVersion: "1.1",
    method: request.method,
    url: request.url,
    header: request.headers,
    body: requestBodyBytes(request),
    signal: request.signal,
    contextValues: createContextValues(),
  } satisfies UniversalServerRequest);
  return toFetchResponse(universalResponse);
}

// One rate-limited, memoised Open Library fallback per isolate — the
// cache's scope is the isolate's lifetime by design (decision D3-13:
// lookup results are decision inputs, never persisted data).
const sharedOpenLibraryLookup = createOpenLibraryEditionLookup();

// The same treatment for the public prefill path: one throttled,
// memoised BookInfo lookup per isolate (PR #67 fix round item 2).
const sharedOpenLibraryBookInfoLookup = createOpenLibraryBookInfoLookup();

/** Worker entry point: one Hyperdrive-backed client per request. */
export async function handleConnectRequest(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
): Promise<Response> {
  const db = createDb(env);
  try {
    return await serveConnectRequest(request, env, db.run, {
      waitUntil:
        ctx !== undefined ? (promise) => ctx.waitUntil(promise) : undefined,
      begin: db.begin,
      pathA: { lookupEdition: sharedOpenLibraryLookup },
      bookInfoLookup: sharedOpenLibraryBookInfoLookup,
      pathbEnabled: env.PATHB_ONLINE_ENABLED === "true",
      demoEnabled: env.WORK_DEMO_ENABLED === "true",
    });
  } finally {
    await db.close().catch(() => undefined);
  }
}

async function* requestBodyBytes(
  request: Request,
): AsyncIterable<Uint8Array> {
  if (request.body === null) return;
  const reader = request.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value !== undefined) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Buffers the universal response into a fetch Response. Unary payloads are
 * small JSON documents, and buffering lets the caller close the database
 * client as soon as this returns.
 */
async function toFetchResponse(
  universal: UniversalServerResponse,
): Promise<Response> {
  const headers = new Headers(universal.header);
  if (universal.trailer !== undefined) {
    for (const [name, value] of universal.trailer) {
      headers.append(name, value);
    }
  }
  if (universal.body === undefined) {
    return new Response(null, { status: universal.status, headers });
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of universal.body) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new Response(body, { status: universal.status, headers });
}
