import { describe, expect, it } from "vitest";

import type { Db, QueryRunner, QueryValue } from "../db/client";
import {
  JEV_IMAGE_HEADER,
  JevError,
  assertAssetKeySafe,
  buildJevRequest,
  createJevClient,
  meetsJevPin,
  parseJevVersion,
  questionTexts,
  type AskRequest,
  type TypedQuestion,
} from "./jev";

// ---------------------------------------------------------------------------
// Stubs: ledger Db (ai_runs) and a mock fetch transport. No network.
// ---------------------------------------------------------------------------

interface LedgerCall {
  text: string;
  values: QueryValue[];
}

function stubDb(): { db: Db; calls: LedgerCall[] } {
  const calls: LedgerCall[] = [];
  let next = 100;
  const run: QueryRunner = async (text, values) => {
    calls.push({ text, values });
    if (/INSERT INTO ai_runs/.test(text)) return [{ id: next++ }];
    return [{ id: values[values.length - 1] as number }];
  };
  return { db: { run, begin: async (fn) => fn(run), close: async () => undefined }, calls };
}

interface SentRequest {
  url: string;
  init: RequestInit;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

function mockFetch(responses: Array<() => Response | Promise<Response>>): {
  fetch: typeof fetch;
  sent: SentRequest[];
} {
  const sent: SentRequest[] = [];
  let i = 0;
  const f = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const reqInit = init ?? {};
    sent.push({
      url: String(url),
      init: reqInit,
      body: JSON.parse(String(reqInit.body)),
      headers: reqInit.headers as Record<string, string>,
    });
    const make = responses[Math.min(i++, responses.length - 1)];
    return make();
  }) as typeof fetch;
  return { fetch: f, sent };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const UUID = "3f2b8c1e-9a47-4d2e-b6f1-0c5d7e8a9b10";

const QUESTIONS: Record<string, TypedQuestion> = {
  which_publisher: {
    type: "choice",
    instructions: "Which publisher name is printed on the copyright page in `copyright_page`?",
    criteria: {
      publisher_penguin_books: 'It reads "Penguin Books".',
      publisher_vintage: 'It reads "Vintage".',
    },
  },
  has_publisher: {
    type: "noul",
    instructions: "Is a publisher name printed on the copyright page in `copyright_page`?",
  },
};

function okBody(model = "jev-1.14.0") {
  return {
    model,
    usage: { input_tokens: 4206, output_tokens: 153 },
    answers: {
      which_publisher: {
        type: "choice",
        choice: "publisher_vintage",
        confidence: 0.12,
        probabilities: { publisher_penguin_books: 0.3, publisher_vintage: 0.7 },
      },
      has_publisher: { type: "noul", noul: 0.96 },
    },
  };
}

function imageRequest(): AskRequest {
  return {
    kind: "photo_edition_identify",
    state: { listing: { title: "The Light That Failed" } },
    image: { field: "copyright_page", bytes: new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]), format: "jpg" },
    questions: QUESTIONS,
    listingId: 7n,
  };
}

function client(fetchImpl: typeof fetch, db: Db, extra: Partial<Parameters<typeof createJevClient>[0]> = {}) {
  return createJevClient({ apiKey: "test-key", fetch: fetchImpl, db, newAssetKey: () => UUID, ...extra });
}

// ---------------------------------------------------------------------------

describe("version pin (Jev ≥ 1.14)", () => {
  it("parses versions and applies the pin", () => {
    expect(parseJevVersion("jev-1.14.0")).toEqual([1, 14, 0]);
    expect(parseJevVersion("jev-latest")).toBeNull();
    expect(meetsJevPin("jev-1.14.0")).toBe(true);
    expect(meetsJevPin("jev-1.15.2")).toBe(true);
    expect(meetsJevPin("jev-2.0.0")).toBe(true);
    expect(meetsJevPin("jev-1.13.9")).toBe(false);
    expect(meetsJevPin("jev-preview")).toBe(false);
  });

  it("refuses an unpinned or below-pin configured model", () => {
    const { db } = stubDb();
    const { fetch } = mockFetch([() => jsonResponse(okBody())]);
    for (const model of ["jev-latest", "jev-preview", "jev-1.13.0", "jev-1.14"]) {
      expect(() => client(fetch, db, { model })).toThrow(JevError);
    }
    expect(() => client(fetch, db, { apiKey: " " })).toThrow(/apiKey/);
  });

  it("refuses a model echo below 1.14, logging the error with its token counts", async () => {
    const { db, calls } = stubDb();
    const { fetch } = mockFetch([() => jsonResponse(okBody("jev-1.13.0"))]);
    await expect(client(fetch, db).ask(imageRequest())).rejects.toMatchObject({ code: "version" });
    const finish = calls[1];
    expect(finish.text).toMatch(/UPDATE ai_runs/);
    expect(finish.values[1]).toBe(4206); // input_tokens still recorded: the call was billed
    expect(finish.values[4]).toBe("error");
  });

  it("refuses an unparseable echo", async () => {
    const { db } = stubDb();
    const { fetch } = mockFetch([() => jsonResponse(okBody("jev-latest"))]);
    await expect(client(fetch, db).ask(imageRequest())).rejects.toMatchObject({ code: "version" });
  });
});

describe("asset keys and image placement (§7.3)", () => {
  it("places the image once: one asset, one state reference, UUID key", async () => {
    const { db } = stubDb();
    const { fetch, sent } = mockFetch([() => jsonResponse(okBody())]);
    await client(fetch, db).ask(imageRequest());
    const body = sent[0].body as {
      state: Record<string, unknown>;
      assets: Record<string, { type: string; format: string; data_base64: string }>;
    };
    expect(Object.keys(body.assets)).toEqual([UUID]);
    expect(body.state.copyright_page).toBe(UUID);
    expect(JSON.stringify(body.state).split(UUID).length - 1).toBe(1);
    expect(body.assets[UUID]).toEqual({ type: "image", format: "jpg", data_base64: btoa("\xff\xd8\xff\x01\x02\x03") });
    // The key is nowhere in the question text.
    for (const text of questionTexts(QUESTIONS)) expect(text.includes(UUID)).toBe(false);
  });

  it("uses crypto.randomUUID by default, which never collides with the questions", async () => {
    const { db } = stubDb();
    const { fetch, sent } = mockFetch([() => jsonResponse(okBody())]);
    await createJevClient({ apiKey: "k", fetch, db }).ask(imageRequest());
    const [key] = Object.keys((sent[0].body as { assets: object }).assets);
    expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it("refuses a short key (the 2026-11-10 `i` bug) before any network call", async () => {
    const { db, calls } = stubDb();
    const { fetch, sent } = mockFetch([() => jsonResponse(okBody())]);
    await expect(client(fetch, db, { newAssetKey: () => "i" }).ask(imageRequest())).rejects.toMatchObject({
      code: "invalid_request",
    });
    expect(sent).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("refuses a key that is a substring of any question text", () => {
    const sneaky: Record<string, TypedQuestion> = {
      q: { type: "noul", instructions: `Is ${UUID} printed in \`copyright_page\`?` },
    };
    expect(() => assertAssetKeySafe(UUID, sneaky, { copyright_page: UUID })).toThrow(/question text/);
    const inCriteria: Record<string, TypedQuestion> = {
      q: { type: "choice", instructions: "Which?", criteria: { a_one: UUID, b_two: "x" } },
    };
    expect(() => assertAssetKeySafe(UUID, inCriteria, { copyright_page: UUID })).toThrow(/question text/);
  });

  it("refuses a key that appears in the state more than once", () => {
    expect(() =>
      assertAssetKeySafe(UUID, QUESTIONS, { copyright_page: UUID, note: `see ${UUID}` }),
    ).toThrow(/exactly once/);
    const req = imageRequest();
    req.state = { copyright_page: "already here" };
    expect(() => buildJevRequest(req, "jev-1.14.0", "k", () => UUID)).toThrow(/already has a field/);
  });
});

describe("headers", () => {
  it("sends the image opt-in header and bearer auth on image requests", async () => {
    const { db } = stubDb();
    const { fetch, sent } = mockFetch([() => jsonResponse(okBody())]);
    await client(fetch, db).ask(imageRequest());
    expect(sent[0].headers[JEV_IMAGE_HEADER]).toBe("true");
    expect(sent[0].headers.Authorization).toBe("Bearer test-key");
    expect(sent[0].url).toBe("https://api.typesafe.ai/v1/systemone");
    expect((sent[0].body as { model: string }).model).toBe("jev-1.14.0");
  });

  it("omits the image header on text-only requests (assisted entry)", async () => {
    const { db } = stubDb();
    const { fetch, sent } = mockFetch([() => jsonResponse(okBody())]);
    const req = imageRequest();
    delete req.image;
    req.questions = {
      which_publisher: { ...QUESTIONS.which_publisher, instructions: "Which publisher does `listing` name?" },
      has_publisher: { type: "noul", instructions: "Does `listing` name a publisher?" },
    };
    await client(fetch, db).ask(req);
    expect(JEV_IMAGE_HEADER in sent[0].headers).toBe(false);
    expect("assets" in sent[0].body).toBe(false);
  });
});

describe("answers and the ai_runs ledger", () => {
  it("returns typed answers without confidence and logs token counts", async () => {
    const { db, calls } = stubDb();
    const { fetch } = mockFetch([() => jsonResponse(okBody())]);
    const result = await client(fetch, db).ask(imageRequest());
    expect(result.provider).toBe("typesafe");
    expect(result.calibrated).toBe(true);
    expect(result.answers.which_publisher).toEqual({
      type: "choice",
      choice: "publisher_vintage",
      probabilities: { publisher_penguin_books: 0.3, publisher_vintage: 0.7 },
    });
    expect(JSON.stringify(result.answers)).not.toMatch(/confidence/);
    expect(result.answers.has_publisher).toEqual({ type: "noul", noul: 0.96 });
    expect(result.usage).toEqual({ inputTokens: 4206, outputTokens: 153 });
    expect(result.runId).toBe(100);

    expect(calls).toHaveLength(2);
    const [start, finish] = calls;
    expect(start.text).toMatch(/INSERT INTO ai_runs/);
    expect(start.values[1]).toBe("photo_edition_identify");
    expect(start.values[2]).toBe("typesafe");
    expect(start.values[3]).toBe("jev-1.14.0");
    expect(start.values[7]).toBe(7n);
    const input = start.values[6] as { assets: Record<string, { base64_chars: number }>; image_header: boolean };
    expect(input.image_header).toBe(true);
    expect(input.assets[UUID].base64_chars).toBeGreaterThan(0);
    expect(JSON.stringify(input)).not.toMatch(/test-key/);
    expect(JSON.stringify(input)).not.toMatch(/data_base64/);
    expect(finish.text).toMatch(/UPDATE ai_runs/);
    expect(finish.values[1]).toBe(4206);
    expect(finish.values[2]).toBe(153);
    expect(finish.values[4]).toBe("ok");
    expect(finish.values[6]).toBe(100);
  });

  it("treats a missing answer as an error, never as a no", async () => {
    const { db, calls } = stubDb();
    const body = okBody();
    delete (body.answers as Record<string, unknown>).has_publisher;
    const { fetch } = mockFetch([() => jsonResponse(body)]);
    await expect(client(fetch, db).ask(imageRequest())).rejects.toMatchObject({ code: "malformed" });
    expect(calls[1].values[4]).toBe("error");
  });

  it("rejects a choice outside the offered options", async () => {
    const { db } = stubDb();
    const body = okBody();
    (body.answers.which_publisher as { choice: string }).choice = "publisher_other";
    const { fetch } = mockFetch([() => jsonResponse(body)]);
    await expect(client(fetch, db).ask(imageRequest())).rejects.toMatchObject({ code: "malformed" });
  });
});

describe("errors, retries and timeouts", () => {
  it.each([
    [401, "auth", false],
    [402, "payment", false],
    [429, "rate_limited", true],
    [400, "bad_request", false],
    [413, "context_limit", false],
    [503, "server", true],
  ])("maps HTTP %i to %s", async (status, code, retryable) => {
    const { db, calls } = stubDb();
    const { fetch, sent } = mockFetch([() => jsonResponse({ detail: "x" }, status)]);
    await expect(client(fetch, db, { maxRetries: 1 }).ask(imageRequest())).rejects.toMatchObject({
      code,
      retryable,
    });
    expect(sent).toHaveLength(retryable ? 2 : 1);
    expect(calls).toHaveLength(2); // one ledger row per ask, finished as error
    expect(calls[1].values[4]).toBe("error");
  });

  it("retries a retryable failure once, then succeeds", async () => {
    const { db } = stubDb();
    const { fetch, sent } = mockFetch([() => jsonResponse({}, 503), () => jsonResponse(okBody())]);
    const c = client(fetch, db, { maxRetries: 1 });
    expect(c.attemptsPerCall).toBe(2);
    const result = await c.ask(imageRequest());
    expect(result.attempts).toBe(2);
    expect(sent).toHaveLength(2);
  });

  it("times out via AbortSignal", async () => {
    const { db } = stubDb();
    const hanging = ((_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as typeof fetch;
    await expect(client(hanging, db, { timeoutMs: 5, maxRetries: 0 }).ask(imageRequest())).rejects.toMatchObject({
      code: "timeout",
    });
  });

  it("maps a thrown fetch to network", async () => {
    const { db } = stubDb();
    const broken = (async () => {
      throw new TypeError("connection refused");
    }) as typeof fetch;
    await expect(client(broken, db, { maxRetries: 0 }).ask(imageRequest())).rejects.toMatchObject({
      code: "network",
    });
  });

  it("refuses positional or malformed option keys and empty batches", () => {
    const req = imageRequest();
    req.questions = { q: { type: "choice", instructions: "Which?", criteria: { "Option A": "x", b: "y" } } };
    expect(() => buildJevRequest(req, "jev-1.14.0", "k", () => UUID)).toThrow(/\[a-z0-9_\]/);
    req.questions = {};
    expect(() => buildJevRequest(req, "jev-1.14.0", "k", () => UUID)).toThrow(/no questions/);
  });
});
