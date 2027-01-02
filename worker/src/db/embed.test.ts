import { describe, expect, it } from "vitest";

import type { Env } from "../env";
import type { Db, QueryRow, QueryValue } from "./client";
import { embedStaleListings, LISTING_RECIPE } from "./embed";

function setup(stale: QueryRow[], ai: (texts: string[]) => unknown = vectors) {
  const calls: { text: string; values: QueryValue[] }[] = [];
  const db = {
    run: async (text: string, values: QueryValue[]) => {
      calls.push({ text, values });
      if (text.includes("ai_runs")) return [{ id: 5 }];
      return text.includes("SELECT id, body") ? stale : [];
    },
  } as unknown as Db;
  const env = {
    EMBEDDING_MODEL: "@cf/baai/bge-m3",
    AI: { run: async (_model: string, { text }: { text: string[] }) => ai(text) },
  } as unknown as Env;
  return { db, env, calls };
}

const vectors = (texts: string[]) => ({ data: texts.map((_t, i) => Array(1024).fill(i + 1)) });

describe("embedStaleListings", () => {
  it("writes nothing, and no run, when every listing is current", async () => {
    const { db, env, calls } = setup([]);
    expect(await embedStaleListings(db, env)).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].values).toEqual(["@cf/baai/bge-m3", LISTING_RECIPE]);
  });

  it("gives each stale listing its own vector and the hash of the text it came from", async () => {
    const { db, env, calls } = setup([
      { id: "9", body: "A" },
      { id: "12", body: "B" },
    ]);
    expect(await embedStaleListings(db, env)).toBe(2);
    const updates = calls.filter((c) => c.text.includes("UPDATE public.books"));
    expect(updates.map((u) => [u.values[0], String(u.values[1]).slice(0, 3), u.values[4]])).toEqual([
      [9n, "[1,", "A"],
      [12n, "[2,", "B"],
    ]);
  });

  it("closes the run as an error when Workers AI fails, and writes no vector", async () => {
    const { db, env, calls } = setup([{ id: 9, body: "A" }], () => {
      throw new Error("no allowance left");
    });
    await expect(embedStaleListings(db, env)).rejects.toThrow("no allowance left");
    expect(calls.some((c) => c.text.includes("UPDATE public.books"))).toBe(false);
    expect(calls.at(-1)?.values).toContain("no allowance left");
  });
});
