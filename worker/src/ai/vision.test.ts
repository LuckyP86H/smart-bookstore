import { describe, expect, it } from "vitest";

import type { Db, QueryRunner, QueryValue } from "../db/client";
import type { Env } from "../env";
import { createJevClient, type AskRequest, type TypedQuestionClient } from "./jev";
import {
  VISION_DEFAULT_MODEL,
  buildVisionPrompt,
  createVisionClient,
  parseVisionAnswers,
  type VisionAiBinding,
} from "./vision";

// Compile-time check: the Worker's existing AI binding satisfies the
// slice this client needs (no new binding type).
const _bindingFits: (ai: Env["AI"]) => VisionAiBinding = (ai) => ai;
void _bindingFits;

function stubDb(): { db: Db; calls: { text: string; values: QueryValue[] }[] } {
  const calls: { text: string; values: QueryValue[] }[] = [];
  const run: QueryRunner = async (text, values) => {
    calls.push({ text, values });
    return [{ id: /INSERT/.test(text) ? 200 : values[values.length - 1] }];
  };
  return { db: { run, begin: async (fn) => fn(run), close: async () => undefined }, calls };
}

function stubAi(response: unknown) {
  const calls: { model: string; inputs: Record<string, unknown> }[] = [];
  const ai: VisionAiBinding = {
    run: async (model, inputs) => {
      calls.push({ model, inputs });
      if (response instanceof Error) throw response;
      return response;
    },
  };
  return { ai, calls };
}

const REQUEST: AskRequest = {
  kind: "photo_edition_identify",
  state: { listing: { title: "Hong lou meng" } },
  image: { field: "copyright_page", bytes: new Uint8Array([1, 2, 3]), format: "jpg" },
  questions: {
    which_publisher: {
      type: "choice",
      instructions: "Which publisher name is printed on the copyright page in `copyright_page`?",
      criteria: {
        publisher_ren_min_wen_xue_chu_ban_she: 'It reads "Ren min wen xue chu ban she".',
        publisher_guang_zhi_shu_ju: 'It reads "Guang zhi shu ju".',
      },
    },
    has_publisher: {
      type: "noul",
      instructions: "Is a publisher name printed on the copyright page in `copyright_page`?",
    },
  },
};

describe("vision client", () => {
  it("asks the whole batch in one AI.run call with the image passed once", async () => {
    const { db } = stubDb();
    const { ai, calls } = stubAi({
      response: '{"which_publisher": "publisher_guang_zhi_shu_ju", "has_publisher": "yes"}',
      usage: { prompt_tokens: 812, completion_tokens: 21 },
    });
    const result = await createVisionClient({ ai, db }).ask(REQUEST);
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe(VISION_DEFAULT_MODEL);
    expect(calls[0].model).toBe("@cf/meta/llama-3.2-11b-vision-instruct");
    expect(calls[0].inputs.image).toEqual([1, 2, 3]);
    expect(String(calls[0].inputs.prompt).match(/`copyright_page`/g)?.length).toBeGreaterThan(0);
    expect(result.answers).toEqual({
      which_publisher: { type: "choice", choice: "publisher_guang_zhi_shu_ju", probabilities: null },
      has_publisher: { type: "noul", noul: 1 },
    });
    expect(result.calibrated).toBe(false);
    expect(result.unanswered).toEqual([]);
  });

  it("logs the call in ai_runs with token counts and no image bytes", async () => {
    const { db, calls } = stubDb();
    const { ai } = stubAi({
      response: '{"which_publisher": "publisher_guang_zhi_shu_ju", "has_publisher": "no"}',
      usage: { prompt_tokens: 812, completion_tokens: 21 },
    });
    await createVisionClient({ ai, db }).ask(REQUEST);
    const [start, finish] = calls;
    expect(start.values[2]).toBe("workers-ai");
    expect(start.values[3]).toBe(VISION_DEFAULT_MODEL);
    expect((start.values[6] as { image: unknown }).image).toEqual({ field: "copyright_page", format: "jpg", bytes: 3 });
    expect(finish.values[1]).toBe(812);
    expect(finish.values[2]).toBe(21);
    expect(finish.values[3]).toBeNull(); // neurons: not reported per call
    expect(finish.values[4]).toBe("ok");
  });

  it("puts skipped or invented answers in `unanswered`, never coerced to no", () => {
    const parsed = parseVisionAnswers(REQUEST, 'Sure! {"which_publisher": "penguin", "has_publisher": "maybe"}');
    expect(parsed.answers).toEqual({});
    expect(parsed.unanswered).toEqual(["which_publisher", "has_publisher"]);
  });

  it("logs and throws on an unparseable response or a binding failure", async () => {
    const { db, calls } = stubDb();
    await expect(createVisionClient({ ai: stubAi({ response: "no json here" }).ai, db }).ask(REQUEST)).rejects.toThrow(
      /malformed/,
    );
    expect(calls[1].values[4]).toBe("error");
    const second = stubDb();
    await expect(
      createVisionClient({ ai: stubAi(new Error("capacity")).ai, db: second.db }).ask(REQUEST),
    ).rejects.toThrow(/provider/);
    expect(second.calls[1].values[4]).toBe("error");
  });

  it("builds a prompt that lists every option key and question id", () => {
    const prompt = buildVisionPrompt(REQUEST);
    for (const id of Object.keys(REQUEST.questions)) expect(prompt).toContain(id);
    expect(prompt).toContain("publisher_ren_min_wen_xue_chu_ban_she");
    expect(prompt).toContain('"yes" or "no"');
  });
});

describe("interface parity with the Jev client (WP-8D runs both on identical inputs)", () => {
  it("both clients take the same AskRequest and return the same answer shapes", async () => {
    const jevDb = stubDb();
    const jevFetch = (async () =>
      new Response(
        JSON.stringify({
          model: "jev-1.14.0",
          usage: { input_tokens: 900, output_tokens: 40 },
          answers: {
            which_publisher: {
              type: "choice",
              choice: "publisher_guang_zhi_shu_ju",
              confidence: 0.9,
              probabilities: { publisher_ren_min_wen_xue_chu_ban_she: 0.05, publisher_guang_zhi_shu_ju: 0.95 },
            },
            has_publisher: { type: "noul", noul: 0.97 },
          },
        }),
        { status: 200 },
      )) as typeof fetch;
    const clients: TypedQuestionClient[] = [
      createJevClient({ apiKey: "k", fetch: jevFetch, db: jevDb.db }),
      createVisionClient({
        ai: stubAi({ response: '{"which_publisher": "publisher_guang_zhi_shu_ju", "has_publisher": "yes"}' }).ai,
        db: stubDb().db,
      }),
    ];
    const results = await Promise.all(clients.map((c) => c.ask(REQUEST)));
    for (const r of results) {
      expect(Object.keys(r.answers).sort()).toEqual(["has_publisher", "which_publisher"]);
      expect(r.answers.which_publisher.type).toBe("choice");
      expect(r.answers.has_publisher.type).toBe("noul");
      expect(Object.keys(r).sort()).toEqual(
        ["answers", "attempts", "calibrated", "model", "provider", "runId", "unanswered", "usage"].sort(),
      );
    }
    // Same top answer from both stubs; only calibration differs.
    expect(results.map((r) => (r.answers.which_publisher as { choice: string }).choice)).toEqual([
      "publisher_guang_zhi_shu_ju",
      "publisher_guang_zhi_shu_ju",
    ]);
    expect(results.map((r) => r.calibrated)).toEqual([true, false]);
    expect(clients.map((c) => c.attemptsPerCall)).toEqual([2, 1]);
  });
});
