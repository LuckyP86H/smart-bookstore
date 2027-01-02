import { describe, expect, it } from "vitest";

import { createClairicReader } from "../ai/clairic";
import { createClefClient } from "../ai/clef";
import type { AskRequest, AskResult, TypedAnswer, TypedQuestionClient } from "../ai/jev";
import type { Db, QueryRunner } from "../db/client";
import {
  MAX_FOLLOW_UPS,
  firstQuestion,
  identifyEdition,
  identifyWork,
  matchReadings,
  questionShortlist,
  type PhotoCandidate,
  type PhotoPage,
} from "./photo-flow";

const edition = (id: number, over: Partial<PhotoCandidate> = {}): PhotoCandidate => ({
  editionId: BigInt(id),
  workId: 1n,
  workTitle: "Emma",
  authorDisplay: "Jane Austen",
  editionTitle: "Emma",
  isbn13: null,
  publisher: `Publisher ${id}`,
  publishYear: 1990 + id,
  ...over,
});

const page = (candidates: PhotoCandidate[], title = "Emma"): PhotoPage => ({
  title,
  author: "Jane Austen",
  image: { bytes: new Uint8Array([1]), format: "jpg" },
  candidates,
});

/** Answers every question: yes, and the first option, unless told otherwise. */
function client(answer: (id: string, request: AskRequest) => string | number | undefined = () => undefined) {
  const asked: AskRequest[] = [];
  const c: TypedQuestionClient = {
    attemptsPerCall: 1,
    async ask(request): Promise<AskResult> {
      asked.push(request);
      const answers: Record<string, TypedAnswer> = {};
      const unanswered: string[] = [];
      for (const [id, q] of Object.entries(request.questions)) {
        const a = answer(id, request);
        if (a === "skip") unanswered.push(id);
        else if (q.type === "noul") answers[id] = { type: "noul", noul: typeof a === "number" ? a : 1 };
        else answers[id] = { type: "choice", choice: typeof a === "string" ? a : Object.keys(q.criteria)[0], probabilities: null };
      }
      return { provider: "typesafe", model: "x", calibrated: true, answers, unanswered, usage: { inputTokens: 1, outputTokens: 1 }, runId: 1, attempts: 1 };
    },
  };
  return { c, asked };
}

describe("flow (a): identifyEdition", () => {
  it("names the chosen edition and reads the page in the same request", async () => {
    const { c, asked } = client((id) => (id === "which_edition_0" ? "publisher_2_1992_ed2" : id === "which_printing" ? "printing_3" : undefined));
    const r = await identifyEdition(c, page([edition(1), edition(2, { isbn13: "9780306406157" })]));
    expect(asked).toHaveLength(1);
    expect(r.editionId).toBe(2n);
    expect(r.fields).toMatchObject({ isbn13: "9780306406157", publisher: "Publisher 2", year: "1992", printing_line: "第3次印刷", edition_statement: "First edition" });
    const zh = await identifyEdition(client().c, page([edition(1), edition(2)], "红楼梦"));
    expect(zh.fields.edition_statement).toBe("第1版");
  });

  it("says 'none of these' when no chunk holds the edition, and never claims an unread field is not printed", async () => {
    const { c } = client((id) => (id.startsWith("edition_listed") ? 0.1 : undefined));
    const r = await identifyEdition(c, page([edition(1), edition(2)]));
    expect(r.editionId).toBeNull();
    // The page has an ISBN and a year, but no edition says what they are.
    expect(r.fields.isbn13).toBeUndefined();
    expect(r.fields.year).toBeUndefined();
  });

  it("leaves the edition undetermined when the model skipped the question", async () => {
    const { c } = client((id) => (id.startsWith("edition_listed") ? "skip" : undefined));
    expect((await identifyEdition(c, page([edition(1), edition(2)]))).editionId).toBeUndefined();
  });

  it("takes the most certain chunk of a long shortlist, the earlier one on a tie", async () => {
    const many = Array.from({ length: 20 }, (_, i) => edition(i + 1));
    const sure = client((id) => ({ edition_listed_0: 0.6, edition_listed_1: 0.9, edition_listed_2: 0.2 })[id]);
    expect((await identifyEdition(sure.c, page(many))).editionId).toBe(9n);
    expect((await identifyEdition(client().c, page(many))).editionId).toBe(1n);
    for (const q of sure.asked) expect(Object.keys(q.questions).length).toBeLessThanOrEqual(16);
  });

  it("does not guess between editions described in the same words", async () => {
    const same = { publisher: "P", publishYear: 2000 };
    expect((await identifyEdition(client().c, page([edition(1, same), edition(2, same)]))).editionId).toBeUndefined();
  });

  it("does not guess between partially duplicated descriptions, or past an unanswered chunk", async () => {
    const same = { publisher: "P", publishYear: 2000 };
    const list = [edition(1, same), edition(2, same), edition(3)];
    expect((await identifyEdition(client().c, page(list))).editionId).toBeUndefined();
    const many = Array.from({ length: 20 }, (_, i) => edition(i + 1));
    const skipped = client((id) => (id === "edition_listed_1" ? "skip" : undefined));
    expect((await identifyEdition(skipped.c, page(many))).editionId).toBeUndefined();
  });

  it("still reads the page when the shortlist is empty", async () => {
    const { c, asked } = client((id) => (id === "has_isbn" ? 0 : undefined));
    const r = await identifyEdition(c, page([]));
    expect(asked).toHaveLength(1);
    expect(r).toMatchObject({ editionId: null, sent: 0, fields: { isbn13: null, printing_line: "第1次印刷" } });
  });
});

describe("flow (b): questionShortlist", () => {
  it("asks nothing when nothing can be split", async () => {
    const { c, asked } = client();
    expect(await questionShortlist(c, page([edition(1)]))).toBeNull();
    expect(asked).toHaveLength(0);
    expect(firstQuestion([edition(1)])).toBeNull();
  });

  it("asks again until one edition is left", async () => {
    const list = [
      edition(1, { publisher: "A", publishYear: 1990 }),
      edition(2, { publisher: "A", publishYear: 1991 }),
      edition(3, { publisher: "B", publishYear: 1990 }),
      edition(4, { publisher: "B", publishYear: 1991 }),
    ];
    const { c, asked } = client();
    const r = await questionShortlist(c, page(list));
    expect(asked).toHaveLength(2);
    expect(r).toMatchObject({ editionId: 1n, asked: ["publisher", "publish_year"], fields: { publisher: "A", year: "1990" } });
  });

  it("ends at 'none of these' when the printed value is not on the list", async () => {
    const r = await questionShortlist(client((id) => (id.startsWith("listed_") ? 0 : undefined)).c, page([edition(1), edition(2)]));
    expect(r?.editionId).toBeNull();
  });

  it("stops after the question limit without naming an edition", async () => {
    const r = await questionShortlist(client((id) => (id.startsWith("has_") ? 0 : undefined)).c, page([
      edition(1, { isbn13: "9780306406157", editionTitle: "Emma 2nd edition" }),
      edition(2, { isbn13: "9780140328721" , editionTitle: "Emma 3rd edition" }),
    ]));
    expect(r?.asked).toHaveLength(MAX_FOLLOW_UPS);
    expect(r?.editionId).toBeUndefined();
  });

  it("asks in Chinese for a Chinese listing", async () => {
    const { c, asked } = client();
    await questionShortlist(c, page([edition(1), edition(2)], "红楼梦"));
    expect(Object.values(asked[0].questions)[0].instructions).toContain("版权页");
  });
});

describe("flow (c): identifyWork", () => {
  const works = [edition(1, { editionTitle: "红楼梦", workTitle: "Dream of the Red Chamber" }), edition(2, { workId: 2n })];

  it("names the work, and describes it by its titles in both languages", async () => {
    const { c, asked } = client((id) => (id === "which_work" ? "emma_w2" : undefined));
    expect((await identifyWork(c, page(works))).workId).toBe(2n);
    expect(JSON.stringify(asked[0].questions)).toContain("红楼梦");
  });

  it("says none of these", async () => {
    expect((await identifyWork(client(() => 0).c, page(works))).workId).toBeNull();
  });
});

describe("matchReadings", () => {
  const none = () => undefined;
  const list = [
    edition(1, { publisher: "Penguin", publishYear: 1996 }),
    edition(2, { publisher: "Vintage", publishYear: 1996 }),
  ];

  it("lets an ISBN the catalogue knows decide, even off the shortlist", () => {
    expect(matchReadings({ isbn13: "0-306-40615-2" }, list, (i) => (i === "9780306406157" ? 77n : undefined))).toBe(77n);
  });

  it("ignores an ISBN that fails its check digit", () => {
    expect(matchReadings({ isbn13: "9780306406158", publisher: "Penguin Books" }, list, () => 77n)).toBe(1n);
  });

  it("keeps every publisher a substring reading could belong to, and reads ordinal words", () => {
    const pubs = [edition(1, { publisher: "Penguin Books" }), edition(2, { publisher: "Penguin Classics" })];
    expect(matchReadings({ publisher: "Penguin" }, pubs, none)).toBeUndefined();
    const eds = [edition(1, { editionTitle: "Emma 2nd edition" }), edition(2, { editionTitle: "Emma 3rd edition" })];
    expect(matchReadings({ edition_statement: "Second edition" }, eds, none)).toBe(1n);
  });

  it("says none when the page contradicts every edition, and does not guess", () => {
    expect(matchReadings({ publisher: "Folio" }, list, none)).toBeNull();
    expect(matchReadings({ year: "1996" }, list, none)).toBeUndefined();
    expect(matchReadings({}, [list[0]], none)).toBeUndefined();
  });
});

describe("Clef and Clairic clients", () => {
  const ledger: string[] = [];
  const run: QueryRunner = async (text, values) => {
    ledger.push(`${text} ${JSON.stringify(values)}`);
    return [{ id: 1 }];
  };
  const db: Db = { run, begin: async (fn) => fn(run), close: async () => undefined };
  const image = { bytes: new Uint8Array([255, 216]), format: "jpg" as const };

  it("sends Clef the image once, beside the state, and keeps its bytes out of the log", async () => {
    let sent: Record<string, unknown> = {};
    const clef = createClefClient({
      db,
      ai: { run: async (_m, inputs) => ((sent = inputs), { model: "clef-2", answers: { q: { type: "noul", noul: 0.8 } }, usage: { input_tokens: 9, output_tokens: 0 } }) },
    });
    const r = await clef.ask({ kind: "t", state: {}, image: { field: "copyright_page", ...image }, questions: { q: { type: "noul", instructions: "Is there an ISBN in `copyright_page`?" } } });
    expect(sent).toMatchObject({ model: "clef-2", state: { copyright_page: "The attached image." }, images: [{ content_type: "image/jpeg", base64: "/9g=" }] });
    expect(r.answers.q).toEqual({ type: "noul", noul: 0.8 });
    expect(r.usage.inputTokens).toBe(9);
    expect(ledger.join()).not.toContain("/9g=");
  });

  it("refuses a Clef reply that leaves a question out", async () => {
    const clef = createClefClient({ db, ai: { run: async () => ({ answers: {} }) } });
    await expect(clef.ask({ kind: "t", state: {}, questions: { q: { type: "noul", instructions: "?" } } })).rejects.toThrow("clef malformed");
  });

  it("keeps Clairic's 'not there' apart from 'no valid answer'", async () => {
    const reader = createClairicReader({ db, ai: { run: async () => ({ answers: { a: { value: null }, b: { value: 1996 }, c: { value: null, valid: false } } }) } });
    const spec = { type: "text" as const, instructions: "x" };
    expect(await reader.read(image, { a: spec, b: spec, c: spec }, "t")).toEqual({ a: null, b: "1996" });
  });
});
