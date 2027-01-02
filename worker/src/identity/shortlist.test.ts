import { describe, expect, it } from "vitest";

import { questionTexts } from "../ai/jev";
// JSON import: moduleResolution "bundler" enables resolveJsonModule by
// default; the shape is narrowed to FixtureGroup below.
import fixtureJson from "./__fixtures__/shortlist-editions.json";
import {
  DEFAULT_SHORTLIST_BUDGET,
  HARD_CANDIDATE_CAP,
  buildIdentificationQuestions,
  capShortlist,
  discriminatingQuestionsFor,
  isCopyrightField,
  narrowByAnswers,
  pickDiscriminatingQuestion,
  requestCount,
  scoreField,
  worstCaseSubrequests,
  type CopyrightField,
  type ShortlistBudget,
  type ShortlistEdition,
} from "./shortlist";

interface FixtureEdition {
  editionId: string;
  editionTitle: string;
  publisher: string | null;
  publishYear: number | null;
  pageCount: number | null;
  isbn13: string | null;
  editionStatementRaw: string | null;
}
interface FixtureGroup {
  name: string;
  editions: FixtureEdition[];
}

const fixture = fixtureJson as { groups: FixtureGroup[] };

/** Fixture group as the editions pathb.ts serves (ref_editions fields only). */
function group(name: string, withEditionName = false): ShortlistEdition[] {
  const g = fixture.groups.find((x) => x.name === name);
  if (!g) throw new Error(`fixture group ${name} missing`);
  return g.editions.map((e) => ({
    editionId: BigInt(e.editionId),
    editionTitle: e.editionTitle,
    isbn13: e.isbn13,
    publisher: e.publisher,
    publishYear: e.publishYear,
    pageCount: e.pageCount,
    editionStatement: withEditionName ? e.editionStatementRaw : undefined,
  }));
}

function synthetic(n: number): ShortlistEdition[] {
  return Array.from({ length: n }, (_, i) => ({
    editionId: BigInt(i + 1),
    editionTitle: "Synthetic",
    isbn13: null,
    publisher: `Press ${i % 5}`,
    publishYear: 1950 + (i % 7),
  }));
}

describe("fixture", () => {
  it("holds real slice groups, incl. ZH and an all-identical group, under 50 KB", () => {
    expect(fixture.groups.map((g) => g.name)).toEqual([
      "light_that_failed",
      "hong_lou_meng",
      "the_bayonet",
      "publications_no_split",
    ]);
    expect(JSON.stringify(fixtureJson).length).toBeLessThan(50_000);
    expect(group("hong_lou_meng").some((e) => e.editionTitle === "紅樓夢")).toBe(true);
  });
});

describe("capShortlist — the 50-subrequest budget (§7.3)", () => {
  it("default worst case at the blocking maximum (20 candidates) is 8 of 30", () => {
    const plan = capShortlist(synthetic(20));
    expect(plan.kept).toHaveLength(20);
    expect(plan.chunks.map((c) => c.length)).toEqual([8, 8, 4]);
    expect(plan.requests).toEqual([[0, 1, 2]]);
    expect(plan.worstCaseSubrequests).toBe(8);
    expect(plan.available).toBe(30);
    expect(plan.capBinds).toBe(false);
  });

  it("caps an oversized input at the hard cap, keeping rank order", () => {
    const plan = capShortlist(synthetic(1000));
    expect(plan.kept).toHaveLength(HARD_CANDIDATE_CAP);
    expect(plan.kept[0].editionId).toBe(1n);
    expect(plan.dropped).toHaveLength(980);
    expect(plan.capBinds).toBe(false); // size cap, not budget
  });

  it("holds the invariant worst(kept) ≤ budget − reserve for every n and many budgets", () => {
    const variants: Partial<ShortlistBudget>[] = [
      {},
      { questionsPerRequest: 2, optionsPerChoice: 2 },
      { questionsPerRequest: 2, optionsPerChoice: 2, hardCap: 500 },
      { attemptsPerCall: 3, questionsPerRequest: 4, optionsPerChoice: 3, hardCap: 200 },
      { reserve: 40, fallbackEnabled: false, questionsPerRequest: 2, optionsPerChoice: 2, hardCap: 100 },
      { subrequestBudget: 1000, reserve: 50, questionsPerRequest: 2, optionsPerChoice: 2, hardCap: 1000 },
      // Odd questionsPerRequest: packing uses floor(Q/2) chunks per request.
      { questionsPerRequest: 3, optionsPerChoice: 2 },
      { questionsPerRequest: 5, optionsPerChoice: 3, hardCap: 200 },
    ];
    for (const v of variants) {
      const b = { ...DEFAULT_SHORTLIST_BUDGET, ...v };
      for (const n of [0, 1, 2, 7, 8, 9, 16, 17, 20, 21, 50, 199, 1000]) {
        const plan = capShortlist(synthetic(n), v);
        expect(plan.worstCaseSubrequests).toBeLessThanOrEqual(b.subrequestBudget - b.reserve);
        expect(worstCaseSubrequests(plan.kept.length, b)).toBe(plan.worstCaseSubrequests);
        expect(plan.kept.length + plan.dropped.length).toBe(n);
        expect(plan.requests.length).toBe(requestCount(plan.kept.length, b));
        // Every chunk fits a Choice; every request fits the question limit.
        for (const c of plan.chunks) expect(c.length).toBeLessThanOrEqual(b.optionsPerChoice);
        for (const r of plan.requests) expect(2 * r.length).toBeLessThanOrEqual(b.questionsPerRequest);
        expect(plan.requests.flat()).toEqual(plan.chunks.map((_, i) => i));
      }
    }
  });

  it("counts requests as packed for odd questionsPerRequest (reviewer case: Q=3, available 14)", () => {
    const b = { ...DEFAULT_SHORTLIST_BUDGET, questionsPerRequest: 3, optionsPerChoice: 2, reserve: 36 };
    const plan = capShortlist(synthetic(20), b);
    expect(plan.requests.length).toBe(requestCount(plan.kept.length, b));
    expect(plan.worstCaseSubrequests).toBeLessThanOrEqual(b.subrequestBudget - b.reserve);
    expect(plan.capBinds).toBe(true);
  });

  it("binds under tight parameters: 2 options × 2 questions per request keeps 12 of 20", () => {
    // (r + 1) · 2 attempts · 2 (fallback) ≤ 30  →  r ≤ 6 requests → 6 chunks of 2.
    const plan = capShortlist(synthetic(20), { questionsPerRequest: 2, optionsPerChoice: 2 });
    expect(plan.kept).toHaveLength(12);
    expect(plan.worstCaseSubrequests).toBe(28);
    expect(plan.capBinds).toBe(true);
  });

  it("throws when even one candidate cannot fit", () => {
    expect(() => capShortlist(synthetic(5), { reserve: 45 })).toThrow(/even one candidate/);
    expect(() => capShortlist(synthetic(5), { optionsPerChoice: 1 })).toThrow();
  });

  it("builds identification questions that point at printed text, with companions", () => {
    const plan = capShortlist(group("light_that_failed"));
    const { questions, optionEditions } = buildIdentificationQuestions(plan, 0);
    expect(Object.keys(questions)).toEqual(["which_edition_0", "edition_listed_0"]);
    expect(Object.values(optionEditions).sort()).toEqual(plan.kept.map((e) => e.editionId).sort());
    const which = questions.which_edition_0;
    expect(which.type).toBe("choice");
    if (which.type === "choice") {
      for (const key of Object.keys(which.criteria)) expect(key).toMatch(/^[a-z0-9_]+$/);
      expect(Object.values(which.criteria).join(" ")).toContain('publisher "Doubleday, Page"');
    }
    const text = questionTexts(questions).join("\n");
    expect(text).not.toMatch(/\b(left|right|first|second|third|top|bottom|yellow|red|blue)\b/i);
  });

  it("skips the Choice when every edition in a chunk reads the same (keeps the Noul)", () => {
    const plan = capShortlist(group("publications_no_split"));
    expect(plan.kept).toHaveLength(4);
    const { questions, optionEditions } = buildIdentificationQuestions(plan, 0);
    expect(Object.keys(questions)).toEqual(["edition_listed_0"]);
    expect(questions.edition_listed_0.type).toBe("noul");
    expect(Object.keys(optionEditions)).toHaveLength(4);
  });
});

describe("pickDiscriminatingQuestion — flow (b)", () => {
  it("EN group: publisher splits all 7 editions (E = 1)", () => {
    const q = pickDiscriminatingQuestion(group("light_that_failed"));
    expect(q).not.toBeNull();
    expect(q!.field).toBe("publisher");
    expect(q!.expectedRemaining).toBe(1);
    expect(q!.options).toHaveLength(7);
    expect(q!.question.en).toMatch(/^Which publisher name is printed on the copyright page: /);
    expect(q!.question.en).toContain('"Doubleday, Page"');
    expect(q!.question.zh).toMatch(/^版权页上印的出版社名称是以下哪一个：/);
    expect(q!.companion.en).toBe("Is a publisher name printed on the copyright page?");
    expect(q!.companion.zh).toBe("版权页上是否印有出版社名称？");
  });

  it("picks the minimum-expected-remaining field, verified against every field's score", () => {
    for (const name of ["light_that_failed", "hong_lou_meng", "the_bayonet"]) {
      const eds = group(name);
      const q = pickDiscriminatingQuestion(eds)!;
      const min = Math.min(...q.scores.map((s) => s.expectedRemaining));
      expect(q.expectedRemaining).toBe(min);
      expect(scoreField(eds, q.field).expectedRemaining).toBe(min);
    }
  });

  it("ZH group (红楼梦): publisher splits; options name the printed text", () => {
    const q = pickDiscriminatingQuestion(group("hong_lou_meng"))!;
    expect(q.field).toBe("publisher");
    expect(q.options.map((o) => o.en)).toEqual([
      "Chen Xiangji shu ju",
      "Guang zhi shu ju",
      "Ren min wen xue chu ban she",
      "Tianjin Yangliuqing hua dian",
    ]);
    // Year has an unknown (the 紅樓夢 edition), so it scores worse.
    const year = q.scores.find((s) => s.field === "publish_year")!;
    expect(year.expectedRemaining).toBeGreaterThan(q.expectedRemaining);
  });

  it("same-publisher group: year is the field that splits", () => {
    const q = pickDiscriminatingQuestion(group("the_bayonet"))!;
    expect(q.field).toBe("publish_year");
    expect(q.expectedRemaining).toBe(1);
    expect(q.scores.find((s) => s.field === "publisher")!.expectedRemaining).toBe(5);
    expect(q.question.en).toBe(
      'Which year of publication is printed on the copyright page: "1942", "1943", "1944", "1945", "1946"?',
    );
  });

  it("all-identical group: no field splits, so no question (review band instead)", () => {
    expect(pickDiscriminatingQuestion(group("publications_no_split"))).toBeNull();
  });

  it("returns null for fewer than two candidates and honours `exclude`", () => {
    expect(pickDiscriminatingQuestion(group("the_bayonet").slice(0, 1))).toBeNull();
    expect(pickDiscriminatingQuestion([])).toBeNull();
    const q = pickDiscriminatingQuestion(group("hong_lou_meng"), { exclude: ["publisher"] })!;
    expect(q.field).not.toBe("publisher");
    expect(pickDiscriminatingQuestion(group("the_bayonet"), { exclude: ["publish_year"] })).toBeNull();
  });

  it("uses an edition statement when one is known (OL edition_name), with ZH wording", () => {
    const eds: ShortlistEdition[] = [
      { editionId: 1n, editionTitle: "红楼梦", isbn13: null, publisher: "人民文学出版社", editionStatement: "第2版" },
      { editionId: 2n, editionTitle: "红楼梦", isbn13: null, publisher: "人民文学出版社", editionStatement: "第3版" },
      { editionId: 3n, editionTitle: "红楼梦（修訂版）", isbn13: null, publisher: "人民文学出版社" },
    ];
    const q = pickDiscriminatingQuestion(eds)!;
    expect(q.field).toBe("edition_statement");
    expect(q.options.map((o) => o.zh)).toEqual(["第2版", "第3版", "修订版"]);
    expect(q.question.zh).toBe("版权页上印的版次是以下哪一个：“第2版”、“第3版”、“修订版”？");
    expect(q.question.en).toBe('Which edition statement is printed on the copyright page: "2nd edition", "3rd edition", "Revised edition"?');
    // Option keys are ASCII and unique even for ZH-only values.
    const zhPub = scoreField(eds, "publisher");
    expect(zhPub.partitions).toHaveLength(1);
  });

  it("is deterministic: input order does not change the pick or its wording", () => {
    for (const name of ["light_that_failed", "hong_lou_meng", "the_bayonet"]) {
      const eds = group(name, true);
      const a = pickDiscriminatingQuestion(eds);
      const b = pickDiscriminatingQuestion([...eds].reverse());
      const rotated = [...eds.slice(2), ...eds.slice(0, 2)];
      const c = pickDiscriminatingQuestion(rotated);
      expect(b).toEqual(a);
      expect(c).toEqual(a);
    }
  });

  it("ties break by FIELD_PRIORITY (publisher before year)", () => {
    const eds: ShortlistEdition[] = [
      { editionId: 1n, editionTitle: "X", isbn13: null, publisher: "Alpha", publishYear: 2001 },
      { editionId: 2n, editionTitle: "X", isbn13: null, publisher: "Beta", publishYear: 2002 },
    ];
    expect(pickDiscriminatingQuestion(eds)!.field).toBe("publisher");
  });

  it("works without any image: text-only wording for asking the merchant", () => {
    const q = pickDiscriminatingQuestion(group("the_bayonet"))!;
    expect(q.question.en).not.toMatch(/`/);
    expect(q.companion.en).not.toMatch(/`/);
  });

  it("renders as a Choice + companion Noul for Jev/vision, with ASCII option keys", () => {
    const q = pickDiscriminatingQuestion(group("hong_lou_meng"))!;
    const qs = discriminatingQuestionsFor(q, "zh");
    expect(Object.keys(qs)).toEqual(["which_publisher", "has_publisher", "listed_publisher"]);
    const which = qs.which_publisher;
    expect(which.type).toBe("choice");
    if (which.type === "choice") {
      expect(Object.keys(which.criteria)).toEqual(q.options.map((o) => o.key));
      for (const k of Object.keys(which.criteria)) expect(k).toMatch(/^[a-z0-9_]+$/);
      expect(which.instructions).toContain("`copyright_page`");
    }
    expect(qs.has_publisher.type).toBe("noul");
  });
});

describe("narrowByAnswers — flow (b) in assisted entry (§16.4 item 6)", () => {
  it("keeps the answered partition plus editions whose value is unknown", () => {
    const eds = group("light_that_failed");
    const q = pickDiscriminatingQuestion(eds)!;
    const opt = q.options[0];
    const kept = narrowByAnswers(eds, [{ field: q.field, valueKey: opt.value }]);
    expect(kept.map((e) => e.editionId).sort()).toEqual(
      [...opt.editionIds, ...q.unknownEditionIds].sort(),
    );
    // order-preserving: still in the ranked order it came in
    expect(kept).toEqual(eds.filter((e) => kept.includes(e)));
  });

  it("\"can't tell\" narrows nothing; the field is then excluded from the next pick", () => {
    const eds = group("hong_lou_meng");
    const first = pickDiscriminatingQuestion(eds)!;
    expect(narrowByAnswers(eds, [{ field: first.field, valueKey: "" }])).toEqual(eds);
    const next = pickDiscriminatingQuestion(eds, { exclude: [first.field] });
    expect(next?.field).not.toBe(first.field);
  });

  it("answers chain until one edition is left, and then nothing is asked", () => {
    let eds = group("light_that_failed");
    const asked: CopyrightField[] = [];
    for (let q = pickDiscriminatingQuestion(eds); q !== null && eds.length > 1;
      q = pickDiscriminatingQuestion(eds, { exclude: asked })) {
      asked.push(q.field);
      eds = narrowByAnswers(eds, [{ field: q.field, valueKey: q.options[0].value }]);
    }
    expect(eds.length).toBeGreaterThanOrEqual(1);
    expect(pickDiscriminatingQuestion(eds, { exclude: asked })).toBeNull();
  });

  it("recognises only the picker's own field names", () => {
    expect(isCopyrightField("publish_year")).toBe(true);
    expect(isCopyrightField("price")).toBe(false);
  });
});
