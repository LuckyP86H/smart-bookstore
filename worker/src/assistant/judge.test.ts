import { describe, expect, it, vi } from "vitest";

import type { Db, QueryValue } from "../db/client";
import type { Env } from "../env";
import { fittingBooks } from "./judge";
import type { Candidate } from "./search";

const book = (bookId: number, over: Partial<Candidate> = {}): Candidate => ({
  bookId,
  title: `Book ${bookId}`,
  author: "A. Writer",
  genre: "FICTION",
  year: 1990,
  price: 10,
  description: "",
  isSynthetic: false,
  ...over,
});
const ON = { JEV_ENABLED: "true", TYPESAFE_API_KEY: "k", JEV_MODEL: "jev-1.16.0" } as Env;

function setup(respond: () => Response) {
  const values: QueryValue[][] = [];
  const logs: Record<string, unknown>[] = [];
  const sent: { headers: Record<string, string>; body: Record<string, any> }[] = [];
  // The last finished Jev run, as ai_runs would hold it.
  let last: { status: string; error: string | null; at: number } | null = null;
  let clock = 1_000;
  const db = {
    run: async (text: string, v: QueryValue[]) => {
      values.push(v);
      if (text.includes("SELECT status")) return last ? [{ ...last, age_ms: String(clock - last.at) }] : [];
      if (text.includes("UPDATE")) last = { status: String(v[4]), error: v[5] as string | null, at: clock };
      return [{ id: 5 }];
    },
  } as unknown as Db;
  const ask = (env: Env = ON, message = "my divorce lawyer", books = [book(11), book(12), book(13)]) =>
    fittingBooks(env, { message, earlier: ["before"] }, books, {
      db,
      parentRunId: 70,
      log: (event) => logs.push(event),
      fetch: (async (_url: string, init: RequestInit) => {
        sent.push({ headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
        return respond();
      }) as unknown as typeof fetch,
    });
  return { ask, values, logs, sent, wait: (ms: number) => (clock += ms) };
}

const says = (...p: number[]) => () =>
  Response.json({
    model: "jev-1.16.0",
    answers: Object.fromEntries(p.map((noul, i) => [`b${i + 1}`, { type: "noul", noul }])),
    usage: { input_tokens: 660, output_tokens: 3 },
  });

describe("fittingBooks", () => {
  it("keeps the books Jev says fit, best first, in one request", async () => {
    const { ask, sent } = setup(says(0.5, 0.49, 0.98));
    expect((await ask())?.map((b) => b.bookId)).toEqual([13, 11]);
    expect(sent).toHaveLength(1);
    expect(sent[0].headers.Authorization).toBe("Bearer k");
    expect(sent[0].body.model).toBe("jev-1.16.0");
    expect(sent[0].body.state.request).toBe("my divorce lawyer");
    expect(Object.keys(sent[0].body.questions)).toEqual(["b1", "b2", "b3"]);
  });

  it("tells 'none fits' apart from 'did not answer'", async () => {
    expect(await setup(says(0.1, 0.1, 0.1)).ask()).toEqual([]);
    const down = setup(() => new Response("no", { status: 500 }));
    expect(await down.ask()).toBeNull();
  });

  it("stays off without the switch or the key, and calls nothing", async () => {
    const { ask, sent, values } = setup(says(1, 1, 1));
    expect(await ask({ ...ON, JEV_ENABLED: "false" } as Env)).toBeNull();
    expect(await ask({ ...ON, JEV_ENABLED: undefined } as Env)).toBeNull();
    expect(await ask({ ...ON, TYPESAFE_API_KEY: " " } as Env)).toBeNull();
    expect(await ask(ON, "x", [])).toBeNull();
    expect(sent).toEqual([]);
    expect(values).toEqual([]);
  });

  it("out of credit: asks once, leaves Jev alone for ten minutes, then tries again", async () => {
    const respond = vi.fn(() => new Response("no credit", { status: 402 }));
    const { ask, logs, wait } = setup(respond);
    expect(await ask()).toBeNull();
    expect(await ask()).toBeNull();
    expect(respond).toHaveBeenCalledTimes(1);
    expect(logs).toEqual([{ event: "assistant_jev_failed", code: "payment", status: 402, paused_seconds: 600 }]);
    wait(600_000);
    await ask();
    expect(respond).toHaveBeenCalledTimes(2);
  });

  it("after a passing failure, waits a minute; a good answer ends the pause", async () => {
    let status = 500;
    const respond = vi.fn(() => (status === 200 ? says(1, 1, 1)() : new Response("no", { status })));
    const { ask, wait } = setup(respond);
    await ask();
    wait(59_000);
    expect(await ask()).toBeNull();
    status = 200;
    wait(1_000);
    expect(await ask()).toHaveLength(3);
    expect(await ask()).toHaveLength(3);
    expect(respond).toHaveBeenCalledTimes(3);
  });

  it("does not use an answer from a version the threshold was not chosen on", async () => {
    const { ask, logs } = setup(() =>
      Response.json({ model: "jev-1.17.0", answers: {}, usage: {} }),
    );
    expect(await ask()).toBeNull();
    expect(logs[0].code).toMatch(/version|malformed/);
  });

  it("never keeps the shopper's words, even when the API quotes them back", async () => {
    const good = setup(says(1, 1, 1));
    await good.ask();
    const bad = setup(() => new Response("cannot read: my divorce lawyer", { status: 400 }));
    await bad.ask();
    const kept = JSON.stringify([good.values, bad.values, bad.logs], (_k, v) => (typeof v === "bigint" ? String(v) : v));
    expect(kept).not.toContain("divorce");
    expect(kept).toContain("assistant_fits");
    expect(kept).toContain('"b1":11');
  });
});
