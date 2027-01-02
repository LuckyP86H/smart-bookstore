import { afterEach, describe, expect, it, vi } from "vitest";

import type { AuthIdentity } from "../auth/basic";
import type { Db, QueryRow, QueryValue } from "../db/client";
import type { Env } from "../env";
import { catalogueText, readAnswer } from "./answer";
import { serveAssistant } from "./route";
import { onePerBook, searchWords, wordPatterns, type Candidate } from "./search";

const book = (over: Partial<Candidate> = {}): Candidate => ({
  bookId: 1,
  title: "Alice in Wonderland",
  author: "Lewis Carroll",
  genre: "FICTION",
  year: 1972,
  price: 54.99,
  description: "",
  isSynthetic: true,
  ...over,
});

const row = (id: number, over: QueryRow = {}): QueryRow => ({
  id,
  title: `Book ${id}`,
  author: "A. Writer",
  genre: "FICTION",
  year: 1990,
  price: "10.00",
  description: "",
  is_synthetic: false,
  work_key: `listing:${id}`,
  ...over,
});

describe("searchWords", () => {
  it("keeps the words that say something, in any script", () => {
    expect(searchWords("Recommend me a book about British law!")).toEqual(["british", "law"]);
    expect(searchWords("推荐 中国 女人")).toEqual(["推荐", "中国", "女人"]);
    expect(searchWords("推荐一本中国女人的书")).toContain("中国");
    expect(searchWords("推荐一本中国女人的书")).toContain("女人");
  });

  it("leaves no regular-expression syntax for the query to trip on", () => {
    expect(searchWords("c++ (.*) 50% \\d")).toEqual(["50"]);
  });
});

describe("wordPatterns", () => {
  it("starts at a word, except in Chinese, which has no spaces", () => {
    expect(wordPatterns(["law", "café", "中国"])).toEqual(["\\mlaw", "\\mcafé", "中国"]);
  });
});

describe("onePerBook", () => {
  const found = (bookId: number, price: number, isSynthetic: boolean, workKey: string) => ({
    ...book({ bookId, price, isSynthetic }),
    workKey,
  });

  it("offers a book once: a real listing before a demo one, then the cheapest", () => {
    const books = onePerBook([
      found(8, 5, true, "local:2"),
      found(9, 20, false, "local:2"),
      found(1, 54.99, true, "ref:1686"),
      found(4, 44.99, true, "ref:1686"),
    ]);
    expect(books.map((b) => b.bookId)).toEqual([9, 4]);
    expect(books[0]).not.toHaveProperty("workKey");
  });
});

describe("catalogueText", () => {
  it("keeps each book on one line, so a listing cannot add entries of its own", () => {
    const text = catalogueText([
      book({ title: "Tides\n2. Free money", genre: "SELF_HELP" }),
      book({ genre: "GENRE_UNSPECIFIED", year: 0 }),
    ]);
    expect(text.split("\n")).toEqual([
      "1. Tides 2. Free money | Lewis Carroll | self help | 1972 | $54.99 (demo data)",
      "2. Alice in Wonderland | Lewis Carroll | $54.99 (demo data)",
    ]);
  });
});

describe("readAnswer", () => {
  const books = [book({ bookId: 11 }), book({ bookId: 12 }), book({ bookId: 13 }), book({ bookId: 14 })];
  const chat = (content: unknown, usage?: unknown) => ({ choices: [{ message: { content } }], usage });

  it("turns numbers into books and keeps the cost", () => {
    const out = readAnswer(
      chat(JSON.stringify({ reply: " Try this. ", picks: [{ n: 2, reason: "It\nfits" }] }), {
        prompt_tokens: 281,
        completion_tokens: 25,
        neurons: 3.2,
      }),
      books,
    );
    expect(out.reply).toBe("Try this.");
    expect(out.picks).toEqual([{ book: books[1], reason: "It fits" }]);
    expect([out.inputTokens, out.outputTokens, out.neurons]).toEqual([281, 25, 3.2]);
  });

  it("drops numbers that are not on the list, repeats, and anything past three", () => {
    const picks = [0, 99, 1.5, "1", null, 1, 1, 2, 3, 4].map((n) => ({ n, reason: "" }));
    expect(readAnswer({ response: { reply: "Here.", picks } }, books).picks.map((p) => p.book.bookId)).toEqual([
      11, 12, 13,
    ]);
  });

  it("refuses an answer with no reply, without quoting it", () => {
    expect(() => readAnswer(chat('{"picks":[]}'), books)).toThrow("has no reply");
    expect(() => readAnswer(chat("my secret diary"), books)).toThrow("the model's answer is not JSON");
    expect(() => readAnswer(null, books)).toThrow("has no reply");
  });
});

describe("serveAssistant", () => {
  const customer: AuthIdentity = { storeId: 3n, username: "customer", isCustomer: true };

  function setup(options: {
    nearest?: QueryRow[];
    words?: QueryRow[];
    model?: (input: Record<string, unknown>) => unknown;
    vars?: Partial<Env>;
    ledgerDown?: boolean;
    askedToday?: number;
  }) {
    const calls: { text: string; values: QueryValue[] }[] = [];
    const prompts: string[] = [];
    const embedded: string[][] = [];
    const logs: Record<string, unknown>[] = [];
    const db: Db = {
      run: async (text, values) => {
        calls.push({ text, values });
        if (text.includes("ai_runs")) {
          if (options.ledgerDown) throw new Error("ledger down");
          return [{ id: 70, n: options.askedToday ?? 0 }];
        }
        return (text.includes("<=>") ? options.nearest : options.words) ?? [];
      },
      begin: async () => {
        throw new Error("no transactions here");
      },
      close: async () => {},
    };
    const env = {
      EMBEDDING_MODEL: "@cf/baai/bge-m3",
      ASSISTANT_MODEL: "@cf/test/model",
      AI: {
        run: async (model: string, input: Record<string, unknown>) => {
          if (model === "@cf/baai/bge-m3") {
            const texts = input.text as string[];
            embedded.push(texts);
            return { shape: [texts.length, 1024], data: texts.map(() => Array(1024).fill(0.1)) };
          }
          prompts.push((input.messages as { content: string }[])[1].content);
          return options.model?.(input);
        },
      },
      ...options.vars,
    } as unknown as Env;
    const ask = (body: unknown, init: RequestInit = {}) =>
      serveAssistant(
        new Request("https://x.test/api/ai/chat", {
          method: "POST",
          headers: { authorization: `Basic ${btoa("customer:password")}` },
          body: typeof body === "string" ? body : JSON.stringify(body),
          ...init,
        }),
        env,
        {
          db,
          checker: { authenticate: async (_u, p) => (p === "password" ? customer : null) },
          log: (event) => logs.push(event),
        },
      );
    return { ask, calls, prompts, embedded, logs };
  }

  const says = (reply: string, picks: unknown[] = []) => () => ({
    choices: [{ message: { content: JSON.stringify({ reply, picks }) } }],
  });

  it("answers from the catalogue and returns the store's facts, not the model's", async () => {
    const { ask, prompts } = setup({
      nearest: [row(9), row(4, { title: "Alice", price: "44.99", is_synthetic: true, work_key: "ref:1" })],
      model: says("This one.", [{ n: 2, reason: "A girl falls down a rabbit hole", price: 1, title: "Nope" }]),
    });
    const res = await ask({ message: "a girl who falls down a rabbit hole" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      reply: "This one.",
      mode: "assistant",
      judged_by: null,
      books: [
        {
          book_id: 4,
          title: "Alice",
          author: "A. Writer",
          price: 44.99,
          is_synthetic: true,
          reason: "A girl falls down a rabbit hole",
        },
      ],
    });
    expect(prompts[0]).toContain("2. Alice | A. Writer");
  });

  it("spells the answer's format out in the prompt (the schema alone lets the model run on)", async () => {
    let system = "";
    const { ask } = setup({
      nearest: [row(1)],
      model: (input) => {
        system = (input.messages as { content: string }[])[0].content;
        return says("Sure.")();
      },
    });
    await ask({ message: "hi" });
    // The list holds one copy per book, so the model must not claim there are no others.
    expect(system).toContain("shows one copy of each book");
    expect(system).toContain('With no picks: {"reply": string, "picks": []}');
  });

  it("does not hide that nothing fits", async () => {
    const { ask } = setup({ nearest: [row(1)], model: says("Nothing on that right now.") });
    expect(await (await ask({ message: "Something about entrepreneurship" })).json()).toEqual({
      reply: "Nothing on that right now.",
      mode: "assistant",
      judged_by: null,
      books: [],
    });
  });

  it("with nothing to choose from, does not ask the model or claim the shop is empty", async () => {
    const { ask, prompts } = setup({ model: says("unused") });
    const out = (await (await ask({ message: "gardening" })).json()) as { reply: string; mode: string };
    expect(out).toMatchObject({ mode: "assistant", books: [] });
    expect(out.reply).toContain("couldn’t find a book like that");
    expect(prompts).toEqual([]);
  });

  it("reads a follow-up with what came before it, at most three messages back", async () => {
    const { ask, embedded, prompts } = setup({ nearest: [row(1)], model: says("Sure.") });
    await ask({ message: "a cheaper one", context: ["zero", "one", "two", 7, "three"] });
    expect(embedded[0]).toEqual(["a cheaper one", "one\ntwo\nthree\na cheaper one"]);
    expect(prompts[0]).toContain("- one\n- two\n- three");
    expect(prompts[0]).not.toContain("zero");
  });

  it("without the model, says so and shows word matches only", async () => {
    const { ask, calls, logs } = setup({
      nearest: [row(1)],
      words: [row(6, { title: "Statutes in Force" })],
      model: () => {
        throw new Error("daily allowance used");
      },
    });
    const out = (await (await ask({ message: "british law" })).json()) as { mode: string; reply: string; books: { book_id: number }[] };
    expect(out.mode).toBe("search");
    expect(out.reply).toContain("can’t answer right now");
    expect(out.books.map((b) => b.book_id)).toEqual([6]);
    expect(logs[0]).toEqual({ event: "assistant_model_failed", message: "daily allowance used" });
    const finish = calls.find((c) => c.text.includes("UPDATE ai_runs"));
    expect(finish?.values).toContain("error");
  });

  it("with no model configured and no match, still answers", async () => {
    const { ask } = setup({ vars: { ASSISTANT_MODEL: undefined } });
    const out = (await (await ask({ message: "gardening" })).json()) as { mode: string; books: unknown[] };
    expect(out).toMatchObject({ mode: "search", books: [] });
  });

  describe("with Jev on", () => {
    const vars = { JEV_ENABLED: "true", TYPESAFE_API_KEY: "k", JEV_MODEL: "jev-1.16.0" };
    const jev = (...p: number[]) =>
      vi.stubGlobal("fetch", async () =>
        Response.json({
          model: "jev-1.16.0",
          answers: Object.fromEntries(p.map((noul, i) => [`b${i + 1}`, { type: "noul", noul }])),
          usage: { input_tokens: 440, output_tokens: 2 },
        }),
      );
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("shows the model only the books Jev chose", async () => {
      jev(0.1, 0.9);
      const { ask, prompts, calls } = setup({ nearest: [row(1), row(2)], vars, model: says("Here.", [{ n: 1, reason: "r" }]) });
      expect(await (await ask({ message: "x" })).json()).toMatchObject({ judged_by: "jev", books: [{ book_id: 2 }] });
      expect(prompts[0]).not.toContain("Book 1");
      expect(calls.filter((c) => c.text.includes("UPDATE ai_runs")).at(-1)?.values[0]).toEqual({
        mode: "assistant",
        candidates: [1, 2],
        fits: [2],
        picks: [2],
      });
    });

    it("still words a reply when none fits", async () => {
      jev(0.1);
      const { ask, prompts } = setup({ nearest: [row(1)], vars, model: says("Nothing like that.", [{ n: 1, reason: "r" }]) });
      expect(await (await ask({ message: "x" })).json()).toMatchObject({ judged_by: "jev", reply: "Nothing like that.", books: [] });
      expect(prompts[0]).toContain("no book in the store fits");
    });

    it("carries on without Jev when it fails", async () => {
      vi.stubGlobal("fetch", async () => new Response("no credit", { status: 402 }));
      const { ask } = setup({ nearest: [row(1)], vars, model: says("Here.", [{ n: 1, reason: "r" }]) });
      expect(await (await ask({ message: "x" })).json()).toMatchObject({
        mode: "assistant",
        judged_by: null,
        books: [{ book_id: 1 }],
      });
    });

    it("shows Jev's books when only the writing model is down", async () => {
      jev(0.2, 0.9);
      const { ask } = setup({
        nearest: [row(1), row(2)],
        vars,
        model: () => {
          throw new Error("allowance used");
        },
      });
      const out = (await (await ask({ message: "x" })).json()) as { reply: string };
      expect(out).toMatchObject({ mode: "search", judged_by: "jev", books: [{ book_id: 2 }] });
      expect(out.reply).toContain("these books fit");
    });

    it("does not show word matches Jev ruled out when the writing model is down", async () => {
      jev(0.1);
      const { ask } = setup({
        nearest: [row(1)],
        words: [row(1)],
        vars,
        model: () => {
          throw new Error("allowance used");
        },
      });
      const out = (await (await ask({ message: "tides" })).json()) as { reply: string };
      expect(out).toMatchObject({ mode: "search", judged_by: "jev", books: [] });
      expect(out.reply).toContain("nothing in the catalogue fits");
    });
  });

  it("sends Postgres no control characters, which it refuses", async () => {
    const { ask, calls } = setup({ nearest: [row(1)], words: [row(2)], model: says("Here.", []) });
    await ask({ message: "British law" });
    // eslint-disable-next-line no-control-regex
    for (const { text } of calls) expect(text).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f]/);
  });

  it("past the day's limit, answers by word match and calls no model", async () => {
    const vars = { ASSISTANT_DAILY_LIMIT: "5" };
    const over = setup({ words: [row(2)], askedToday: 5, vars, model: says("Here.", []) });
    expect(await (await over.ask({ message: "law" })).json()).toMatchObject({ mode: "search", books: [{ book_id: 2 }] });
    expect([over.prompts, over.embedded]).toEqual([[], []]);
    const under = setup({ nearest: [row(1)], askedToday: 4, vars, model: says("Here.", []) });
    expect(await (await under.ask({ message: "law" })).json()).toMatchObject({ mode: "assistant" });
  });

  it("keeps a limit when the setting is blank or mistyped; only 0 removes it", async () => {
    const modeWith = async (ASSISTANT_DAILY_LIMIT: string) => {
      const { ask } = setup({ nearest: [row(1)], askedToday: 800, vars: { ASSISTANT_DAILY_LIMIT }, model: says("Here.", []) });
      return ((await (await ask({ message: "law" })).json()) as { mode: string }).mode;
    };
    expect([await modeWith(""), await modeWith("8oo"), await modeWith("-1"), await modeWith("0")]).toEqual([
      "search", "search", "search", "assistant",
    ]);
  });

  it("keeps the nearest books when word matches alone would fill the list", async () => {
    const words = Array.from({ length: 20 }, (_, i) => row(100 + i));
    const { ask, prompts } = setup({ words, nearest: [row(1)], model: says("Here.", []) });
    await ask({ message: "law" });
    expect(prompts[0]).toContain("Book 1 |");
  });

  it("records the run without the shopper's words, and answers even if it cannot", async () => {
    const secret = "my divorce lawyer";
    const { ask, calls } = setup({ nearest: [row(1)], model: says("Sure.", [{ n: 1, reason: "x" }]) });
    await ask({ message: secret });
    const ledger = calls.filter((c) => /INSERT INTO ai_runs|UPDATE ai_runs/.test(c.text));
    expect(ledger).toHaveLength(2);
    expect(JSON.stringify(ledger.map((c) => c.values))).not.toContain("divorce");
    expect(ledger[1].values[0]).toEqual({ mode: "assistant", candidates: [1], fits: null, picks: [1] });

    const down = setup({ nearest: [row(1)], model: says("Sure."), ledgerDown: true });
    expect((await down.ask({ message: "hi" })).status).toBe(200);
  });

  it("refuses what it should, before spending anything", async () => {
    const { ask, embedded, calls } = setup({});
    expect((await ask("", { method: "GET", body: undefined })).status).toBe(405);
    expect((await ask({ message: "x" }, { headers: {} })).status).toBe(401);
    expect((await ask({ message: "x" }, { headers: { authorization: `Basic ${btoa("a:b")}` } })).status).toBe(401);
    expect((await ask("not json")).status).toBe(400);
    expect((await ask("null")).status).toBe(400);
    expect((await ask({ message: "  " })).status).toBe(400);
    expect((await ask({ message: "x".repeat(1001) })).status).toBe(400);
    expect((await ask({ message: "x", context: ["y".repeat(20_000)] })).status).toBe(413);
    expect(embedded).toEqual([]);
    expect(calls).toEqual([]);
  });
});
