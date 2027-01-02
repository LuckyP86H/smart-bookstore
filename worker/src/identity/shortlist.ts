// Shortlist cap, question batching, and flow (b) — the self-questioning
// shortlist (P4 PR 8, WP-8C; plan §7.2 (b), §7.3).
//
// Three pure pieces, no I/O:
//
//   1. capShortlist(): caps the candidate set and packs the
//      identification questions into requests so that ONE photo flow,
//      at its worst case, stays inside the Workers Free subrequest
//      budget (50 per invocation, §16.0 marker ①). Arithmetic below.
//   2. buildIdentificationQuestions(): the Choice-over-candidates
//      questions for flow (a), each Choice paired with its "is it there
//      at all" Noul (§7.3), pointing at printed text only.
//   3. pickDiscriminatingQuestion(): flow (b). Given the editions still
//      split after scoring, picks the copyright-page field whose answer
//      leaves the fewest editions expected, and returns EN + ZH
//      wording for it plus the yes/no companion. No image dependency:
//      the same output serves assisted entry (asking the merchant).
//
// All question wording for these flows lives in this file (skill
// guidance: keep wording in one place). ai/jev.ts and ai/vision.ts
// carry none.
//
// ---------------------------------------------------------------------------
// Budget arithmetic (§7.3, documented as required by WP-8C)
// ---------------------------------------------------------------------------
//
//   B  = subrequest budget per invocation          (default 50, Workers Free)
//   R  = reserve for everything else in the flow   (default 20: Hyperdrive
//        connection(s), photo storage get/put, an OL/cover lookup, slack)
//   A  = attempts per model call = 1 + retries     (default 2; must equal
//        the client's attemptsPerCall)
//   F  = 2 when the vision fallback may run after a failed Jev flow,
//        else 1                                    (default 2)
//   K  = options per Choice                        (default 8)
//   Q  = questions per request                     (default 16; the
//        2026-11-10 test used up to 8 — vendor maximum not verified)
//   n  = candidates kept
//
//   chunks(n)    = ceil(n / K)            one Choice + one companion Noul each
//                                         (at most: the Choice is skipped for a
//                                         single edition or identical ones)
//   questions(n) ≤ 2 · chunks(n)
//   requests(n)  = ceil(chunks(n) / floor(Q / 2))   floor(Q/2) chunks packed per
//                                           request; the image rides in every
//                                           request, placed in its state once
//   worst(n)     = (requests(n) + 1) · A · F   (+1 = the flow (b) follow-up)
//
//   Invariant enforced: worst(n) ≤ B − R. n starts at min(input, HARD_CAP)
//   and is lowered until the invariant holds; if even n = 1 cannot fit,
//   capShortlist throws (the configuration, not the data, is wrong).
//
//   Defaults at the worst-case candidate count: HARD_CAP = 20 (the
//   LIMIT 20 in pathb.ts candidateRows — blocking never yields more) →
//   chunks 3, questions 6, requests 1, worst = (1+1)·2·2 = 8 ≤ 30.
//   The cap only binds under tighter parameters (tests cover that);
//   when it binds, `capBinds` is true and §7.3's answer applies: the
//   browser sequences further calls (client-side orchestration).
//
//   Assumption (build log A11): every model call — Jev fetch or Workers
//   AI binding call — is counted against the same 50, which is the
//   conservative reading.

import type { RankedCandidate } from "../db/pathb";
import { extractEditionStatementLite } from "../db/pathb";
import type { ChoiceQuestion, NoulQuestion, TypedQuestion } from "../ai/jev";
import { normalizeForAgreement } from "./agreement";
import { canonicalISBN13 } from "./isbn13";
import { normalizeUbn } from "./ubn";

// ---------------------------------------------------------------------------
// Candidate shape (existing types; no parallel edition type)
// ---------------------------------------------------------------------------

/**
 * An edition still in contention, typed from pathb.ts's RankedCandidate:
 * identity fields required, edition facets optional (a ranked list is
 * structurally a ShortlistEdition[]), plus fields no reference source
 * carries yet.
 */
export type ShortlistEdition = Pick<RankedCandidate, "editionId" | "editionTitle" | "isbn13"> &
  Partial<
    Pick<RankedCandidate, "publisher" | "publishYear" | "pageCount" | "unifiedBookNumber">
  > & {
    /** An edition statement known from a richer source (OL
     * edition_name, a photo reading). When absent it is derived from
     * editionTitle with pathb.ts's extractEditionStatementLite. */
    editionStatement?: string | null;
    /** Printing line (e.g. "10 9 8 7 6 5 4 3 2 1"); no reference source
     * carries it today, so it is null for dump-sourced candidates. */
    printingLine?: string | null;
  };

// ---------------------------------------------------------------------------
// 1. Cap + batching
// ---------------------------------------------------------------------------

export const WORKERS_FREE_SUBREQUESTS = 50;
/** Mirrors `LIMIT 20` in pathb.ts candidateRows: blocking's maximum. */
export const HARD_CANDIDATE_CAP = 20;

export interface ShortlistBudget {
  subrequestBudget: number;
  reserve: number;
  attemptsPerCall: number;
  fallbackEnabled: boolean;
  optionsPerChoice: number;
  questionsPerRequest: number;
  hardCap: number;
}

export const DEFAULT_SHORTLIST_BUDGET: Readonly<ShortlistBudget> = Object.freeze({
  subrequestBudget: WORKERS_FREE_SUBREQUESTS,
  reserve: 20,
  attemptsPerCall: 2,
  fallbackEnabled: true,
  optionsPerChoice: 8,
  questionsPerRequest: 16,
  hardCap: HARD_CANDIDATE_CAP,
});

export function chunkCount(n: number, b: ShortlistBudget): number {
  return Math.ceil(n / b.optionsPerChoice);
}

export function requestCount(n: number, b: ShortlistBudget): number {
  // capShortlist packs floor(Q/2) chunks per request (two questions per
  // chunk), so count with the same divisor — ceil(2c/Q) undercounts odd Q.
  return Math.ceil(chunkCount(n, b) / Math.floor(b.questionsPerRequest / 2));
}

/** worst(n) from the header arithmetic. */
export function worstCaseSubrequests(n: number, b: ShortlistBudget): number {
  return (requestCount(n, b) + 1) * b.attemptsPerCall * (b.fallbackEnabled ? 2 : 1);
}

export interface ShortlistPlan<E> {
  kept: E[];
  dropped: E[];
  /** True when budget (not just input size) dropped candidates. */
  capBinds: boolean;
  /** kept split into Choice chunks (≤ optionsPerChoice each). */
  chunks: E[][];
  /** chunk indexes per request (≤ questionsPerRequest / 2 chunks). */
  requests: number[][];
  worstCaseSubrequests: number;
  available: number;
}

/**
 * Caps `candidates` (assumed ranked best-first, as pathb.ts returns
 * them) so one flow's worst case fits the budget, and packs the
 * Choice chunks into requests. Order-preserving and deterministic.
 */
export function capShortlist<E>(
  candidates: readonly E[],
  budget: Partial<ShortlistBudget> = {},
): ShortlistPlan<E> {
  const b: ShortlistBudget = { ...DEFAULT_SHORTLIST_BUDGET, ...budget };
  for (const [k, v] of Object.entries(b)) {
    if (typeof v === "number" && (!Number.isInteger(v) || v < 0)) {
      throw new Error(`capShortlist: budget.${k} must be a non-negative integer`);
    }
  }
  if (b.attemptsPerCall < 1 || b.optionsPerChoice < 2 || b.questionsPerRequest < 2) {
    throw new Error("capShortlist: attemptsPerCall ≥ 1, optionsPerChoice ≥ 2, questionsPerRequest ≥ 2");
  }
  const available = b.subrequestBudget - b.reserve;
  if (worstCaseSubrequests(1, b) > available) {
    throw new Error(
      `capShortlist: even one candidate needs ${worstCaseSubrequests(1, b)} subrequests ` +
        `but only ${available} are available (budget ${b.subrequestBudget} − reserve ${b.reserve})`,
    );
  }
  const sizeCap = Math.min(candidates.length, b.hardCap);
  let n = sizeCap;
  while (n > 1 && worstCaseSubrequests(n, b) > available) n--;
  const kept = candidates.slice(0, n);
  const chunks: E[][] = [];
  for (let i = 0; i < kept.length; i += b.optionsPerChoice) {
    chunks.push(kept.slice(i, i + b.optionsPerChoice));
  }
  const chunksPerRequest = Math.floor(b.questionsPerRequest / 2);
  const requests: number[][] = [];
  for (let i = 0; i < chunks.length; i += chunksPerRequest) {
    requests.push(chunks.slice(i, i + chunksPerRequest).map((_, j) => i + j));
  }
  return {
    kept,
    dropped: candidates.slice(n),
    capBinds: n < sizeCap,
    chunks,
    requests,
    worstCaseSubrequests: worstCaseSubrequests(n, b),
    available,
  };
}

// ---------------------------------------------------------------------------
// Copyright-page fields: values and printed text
// ---------------------------------------------------------------------------

export type CopyrightField =
  | "edition_statement"
  | "printing_line"
  | "publisher"
  | "publish_year"
  | "isbn"
  | "unified_book_number"
  | "pages";

/** Tie-break order: what is quickest to read on a copyright page first.
 * Pages last — page count is not printed on the copyright page. */
export const FIELD_PRIORITY: readonly CopyrightField[] = [
  "edition_statement",
  "printing_line",
  "publisher",
  "publish_year",
  "isbn",
  "unified_book_number",
  "pages",
];

interface FieldValue {
  /** Comparison key (normalised). */
  key: string;
  /** Text as printed / as the merchant would see it. */
  display: string;
}

function editionStatementDisplay(norm: string): { en: string; zh: string } {
  const m = /^ed:(\d+)$/.exec(norm);
  if (m) {
    const n = Number(m[1]);
    const suffix = n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
    return { en: `${n}${suffix} edition`, zh: `第${n}版` };
  }
  const words: Record<string, { en: string; zh: string }> = {
    "ed:revised": { en: "Revised edition", zh: "修订版" },
    "ed:expanded": { en: "Expanded edition", zh: "增订版" },
    "ed:annotated": { en: "Annotated edition", zh: "注释本" },
    "ed:illustrated": { en: "Illustrated edition", zh: "插图本" },
  };
  return words[norm] ?? { en: norm, zh: norm };
}

function fieldValue(e: ShortlistEdition, field: CopyrightField): FieldValue | null {
  switch (field) {
    case "edition_statement": {
      const raw = e.editionStatement ?? null;
      const norm =
        (raw !== null ? extractEditionStatementLite(raw) : null) ??
        extractEditionStatementLite(e.editionTitle);
      return norm === null ? null : { key: norm, display: norm };
    }
    case "printing_line": {
      const raw = e.printingLine?.trim();
      if (!raw) return null;
      const key = raw.replace(/\s+/g, " ");
      return { key, display: key };
    }
    case "publisher": {
      const raw = e.publisher?.trim();
      if (!raw) return null;
      const key = normalizeForAgreement(raw);
      return key === "" ? null : { key, display: raw };
    }
    case "publish_year":
      return e.publishYear === null || e.publishYear === undefined
        ? null
        : { key: String(e.publishYear), display: String(e.publishYear) };
    case "isbn": {
      const isbn = e.isbn13 ? canonicalISBN13(e.isbn13) : null;
      return isbn === null ? null : { key: isbn, display: isbn };
    }
    case "unified_book_number": {
      const ubn = normalizeUbn(e.unifiedBookNumber ?? null);
      return ubn === null ? null : { key: ubn, display: e.unifiedBookNumber!.trim() };
    }
    case "pages":
      return e.pageCount === null || e.pageCount === undefined || e.pageCount <= 0
        ? null
        : { key: String(e.pageCount), display: String(e.pageCount) };
  }
}

// ---------------------------------------------------------------------------
// 3. Flow (b): the discriminating question
// ---------------------------------------------------------------------------

export interface FieldSplit {
  field: CopyrightField;
  /** Expected editions still in contention after the answer (uniform
   * prior over candidates; an edition whose value is unknown survives
   * every answer, and if it is the true edition nothing is excluded). */
  expectedRemaining: number;
  partitions: { key: string; display: string; editionIds: bigint[] }[];
  unknownEditionIds: bigint[];
}

/**
 * E(f) = ( Σ_v c_v · (c_v + z) + z · n ) / n
 *   c_v = editions with value v, z = editions with the field unknown,
 *   n = all editions. E(f) < n iff the field can exclude something.
 */
export function scoreField(editions: readonly ShortlistEdition[], field: CopyrightField): FieldSplit {
  const groups = new Map<string, { display: string[]; ids: bigint[] }>();
  const unknown: bigint[] = [];
  for (const e of editions) {
    const v = fieldValue(e, field);
    if (v === null) {
      unknown.push(e.editionId);
      continue;
    }
    const g = groups.get(v.key) ?? { display: [], ids: [] };
    g.display.push(v.display);
    g.ids.push(e.editionId);
    groups.set(v.key, g);
  }
  const n = editions.length;
  const z = unknown.length;
  let sum = z * n;
  for (const g of groups.values()) sum += g.ids.length * (g.ids.length + z);
  const partitions = [...groups.entries()]
    .map(([key, g]) => ({
      key,
      // Most frequent printed form; ties broken lexicographically.
      display: mostFrequent(g.display),
      editionIds: [...g.ids].sort(compareBigInt),
    }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return {
    field,
    expectedRemaining: n === 0 ? 0 : sum / n,
    partitions,
    unknownEditionIds: [...unknown].sort(compareBigInt),
  };
}

function compareBigInt(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function mostFrequent(values: string[]): string {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))[0][0];
}

export interface QuestionOption {
  /** Choice option key: [a-z0-9_], descriptive, unique. */
  key: string;
  /** Comparison key of the value (FieldSplit partition key). */
  value: string;
  en: string;
  zh: string;
  editionIds: bigint[];
}

export interface DiscriminatingQuestion {
  field: CopyrightField;
  expectedRemaining: number;
  candidateCount: number;
  options: QuestionOption[];
  unknownEditionIds: bigint[];
  /** "Which of these is printed…" — names the printed text options. */
  question: { en: string; zh: string };
  /** "Is it there at all" — asked alongside, never instead. */
  companion: { en: string; zh: string };
  /** Every field's score, in FIELD_PRIORITY order (for receipts). */
  scores: { field: CopyrightField; expectedRemaining: number }[];
}

export interface PickOptions {
  /** Fields already asked or already known for this listing. */
  exclude?: readonly CopyrightField[];
}

/**
 * Flow (b): the single copyright-page field whose answer best splits
 * the remaining editions (minimum expected remaining candidates),
 * with deterministic tie-breaks (FIELD_PRIORITY order). Returns null
 * when fewer than two editions remain or no field can exclude any
 * edition (all identical / all unknown) — then the honest outcome is
 * the review band, not a question.
 */
export function pickDiscriminatingQuestion(
  candidates: readonly ShortlistEdition[],
  options: PickOptions = {},
): DiscriminatingQuestion | null {
  if (candidates.length < 2) return null;
  const excluded = new Set(options.exclude ?? []);
  const scores = FIELD_PRIORITY.map((f) => scoreField(candidates, f));
  let best: FieldSplit | null = null;
  for (const s of scores) {
    if (excluded.has(s.field)) continue;
    // Splits only if it can exclude something; strict < keeps priority on ties.
    if (s.expectedRemaining >= candidates.length - 1e-9) continue;
    if (best === null || s.expectedRemaining < best.expectedRemaining - 1e-9) best = s;
  }
  if (best === null) return null;
  const opts = optionsFor(best);
  return {
    field: best.field,
    expectedRemaining: best.expectedRemaining,
    candidateCount: candidates.length,
    options: opts,
    unknownEditionIds: best.unknownEditionIds,
    question: whichText(best.field, opts),
    companion: COMPANION_TEXT[best.field],
    scores: scores.map((s) => ({ field: s.field, expectedRemaining: s.expectedRemaining })),
  };
}

/** One merchant answer to a flow (b) question (§16.4 item 6). `valueKey`
 * is the chosen option's `value`; "" means "not printed / can't tell". */
export interface CopyrightAnswer {
  field: CopyrightField;
  valueKey: string;
}

export function isCopyrightField(field: string): field is CopyrightField {
  return (FIELD_PRIORITY as readonly string[]).includes(field);
}

/**
 * Flow (b) in assisted entry: keep the editions consistent with every
 * answer. An edition whose value for the field is unknown survives (it
 * may be the one in the merchant's hand); "can't tell" narrows nothing.
 * Order-preserving, so a ranked list stays ranked.
 */
export function narrowByAnswers<E extends ShortlistEdition>(
  candidates: readonly E[],
  answers: readonly CopyrightAnswer[],
): E[] {
  let kept = [...candidates];
  for (const a of answers) {
    if (a.valueKey === "") continue;
    const split = scoreField(kept, a.field);
    const keep = new Set<bigint>(split.unknownEditionIds);
    for (const id of split.partitions.find((p) => p.key === a.valueKey)?.editionIds ?? []) keep.add(id);
    kept = kept.filter((e) => keep.has(e.editionId));
  }
  return kept;
}

// ---------------------------------------------------------------------------
// Wording (EN + ZH), all in one place
// ---------------------------------------------------------------------------

const FIELD_NOUN: Record<CopyrightField, { en: string; zh: string }> = {
  edition_statement: { en: "edition statement", zh: "版次" },
  printing_line: { en: "printing line", zh: "印次" },
  publisher: { en: "publisher name", zh: "出版社名称" },
  publish_year: { en: "year of publication", zh: "出版年份" },
  isbn: { en: "ISBN", zh: "ISBN" },
  unified_book_number: { en: "unified book number (统一书号)", zh: "统一书号" },
  pages: { en: "last numbered page", zh: "最后一页的页码" },
};

/** The yes/no "is it there at all" companions (§7.3). */
export const COMPANION_TEXT: Record<CopyrightField, { en: string; zh: string }> = {
  edition_statement: {
    en: "Is an edition statement (such as \"2nd edition\" or \"Revised edition\") printed on the copyright page?",
    zh: "版权页上是否印有版次（例如“第2版”或“修订版”）？",
  },
  printing_line: {
    en: "Is a printing line (a row of numbers such as \"10 9 8 7 6 5 4 3 2 1\") printed on the copyright page?",
    zh: "版权页上是否印有印次信息（例如“第3次印刷”或一行数字）？",
  },
  publisher: {
    en: "Is a publisher name printed on the copyright page?",
    zh: "版权页上是否印有出版社名称？",
  },
  publish_year: {
    en: "Is a year of publication printed on the copyright page?",
    zh: "版权页上是否印有出版年份？",
  },
  isbn: {
    en: "Is an ISBN printed on the copyright page?",
    zh: "版权页上是否印有ISBN？",
  },
  unified_book_number: {
    en: "Is a unified book number (统一书号) printed on the copyright page?",
    zh: "版权页上是否印有统一书号？",
  },
  pages: {
    en: "Does the book have numbered pages?",
    zh: "这本书的页面是否有页码？",
  },
};

function printedText(field: CopyrightField, p: { key: string; display: string }): { en: string; zh: string } {
  switch (field) {
    case "edition_statement":
      return editionStatementDisplay(p.key);
    case "isbn":
      return { en: `ISBN ${p.display}`, zh: `ISBN ${p.display}` };
    case "pages":
      return { en: `page ${p.display}`, zh: `第${p.display}页` };
    default:
      return { en: p.display, zh: p.display };
  }
}

function asciiSlug(text: string): string {
  return text
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
}

/** FNV-1a, 32-bit, hex — a stable non-positional key for values with
 * no ASCII letters (e.g. a ZH publisher). */
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (const ch of text) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

const FIELD_KEY_PREFIX: Record<CopyrightField, string> = {
  edition_statement: "edition",
  printing_line: "printing",
  publisher: "publisher",
  publish_year: "year",
  isbn: "isbn",
  unified_book_number: "ubn",
  pages: "pages",
};

function optionsFor(split: FieldSplit): QuestionOption[] {
  const used = new Set<string>();
  return split.partitions.map((p) => {
    const text = printedText(split.field, p);
    const slug = asciiSlug(text.en);
    let key = `${FIELD_KEY_PREFIX[split.field]}_${slug !== "" ? slug : fnv1a(p.key)}`;
    if (used.has(key)) key = `${key}_${fnv1a(p.key)}`;
    used.add(key);
    return { key, value: p.key, en: text.en, zh: text.zh, editionIds: p.editionIds };
  });
}

function whichText(field: CopyrightField, options: QuestionOption[]): { en: string; zh: string } {
  const noun = FIELD_NOUN[field];
  const en = options.map((o) => `"${o.en}"`).join(", ");
  const zh = options.map((o) => `“${o.zh}”`).join("、");
  if (field === "pages") {
    return {
      en: `Which of these is the last numbered page of the book: ${en}?`,
      zh: `这本书最后一页的页码是以下哪一个：${zh}？`,
    };
  }
  return {
    en: `Which ${noun.en} is printed on the copyright page: ${en}?`,
    zh: `版权页上印的${noun.zh}是以下哪一个：${zh}？`,
  };
}

/** The image field name questions point at, in backticks. */
export const COPYRIGHT_PAGE_FIELD = "copyright_page";

/**
 * Flow (b) as Jev/vision questions over the photo: the Choice naming
 * the printed options plus its companion Noul, asked together
 * (speculatively) in one request. Code reads the Choice only when the
 * companion is yes. `lang` picks the wording the model reads.
 */
export function discriminatingQuestionsFor(
  q: DiscriminatingQuestion,
  lang: "en" | "zh" = "en",
  imageField: string = COPYRIGHT_PAGE_FIELD,
): Record<string, TypedQuestion> {
  const where =
    lang === "en" ? ` Read it from \`${imageField}\`.` : ` 请根据 \`${imageField}\` 回答。`;
  const criteria: Record<string, string> = {};
  for (const o of q.options) {
    criteria[o.key] = lang === "en" ? `It reads "${o.en}".` : `上面印的是“${o.zh}”。`;
  }
  const which: ChoiceQuestion = { type: "choice", instructions: q.question[lang] + where, criteria };
  const present: NoulQuestion = { type: "noul", instructions: q.companion[lang] + where };
  const noun = FIELD_NOUN[q.field][lang];
  const values = q.options.map((o) => (lang === "en" ? `"${o.en}"` : `“${o.zh}”`));
  // The page may belong to an edition that is not on the list. Without
  // this, the Choice would have to name a wrong one.
  const listed: NoulQuestion = {
    type: "noul",
    instructions:
      (lang === "en"
        ? `Is the ${noun} printed on the copyright page one of these: ${values.join(", ")}?`
        : `版权页上印的${noun}是否是以下之一：${values.join("、")}？`) + where,
  };
  return {
    [`which_${q.field}`]: which,
    [`has_${q.field}`]: present,
    [`listed_${q.field}`]: listed,
  };
}

/** Fields flow (a) asks about beside the edition itself. */
export const PAGE_FIELDS = [
  "isbn",
  "publisher",
  "publish_year",
  "edition_statement",
  "printing_line",
  "unified_book_number",
] as const satisfies readonly CopyrightField[];

/** The page's language is unknown before it is read, so the questions are
 * in English and name what a Chinese page calls the field. */
const CHINESE_PAGE_HINT: Partial<Record<CopyrightField, string>> = {
  edition_statement: " On a Chinese page it is the 版次, such as \"第2版\".",
  printing_line: " On a Chinese page it is the 印次, such as \"第3次印刷\".",
};

const MAX_PRINTING = 30;

function ordinal(n: number): string {
  return editionStatementDisplay(`ed:${n}`).en.replace(/ edition$/, "");
}

/** Option key -> the text it stands for; null for "some other value". */
export const PRINTING_OPTIONS: ReadonlyMap<string, string | null> = new Map([
  ...Array.from({ length: MAX_PRINTING }, (_, i): [string, string] => [
    `printing_${i + 1}`,
    `第${i + 1}次印刷`,
  ]),
  ["printing_after_30", null],
]);
const EDITION_WORDS = [
  "First", "Second", "Third", "Fourth", "Fifth", "Sixth", "Seventh", "Eighth", "Ninth", "Tenth",
];
export const EDITION_STATEMENT_OPTIONS: ReadonlyMap<string, string | null> = new Map([
  ...EDITION_WORDS.map((word, i): [string, string] => [`edition_${i + 1}`, `${word} edition`]),
  ["edition_revised", "Revised edition"],
  ["edition_expanded", "Expanded edition"],
  ["edition_annotated", "Annotated edition"],
  ["edition_illustrated", "Illustrated edition"],
  ["edition_other", null],
]);

/**
 * Flow (a)'s reads of the page itself: is each field printed at all, and
 * the two facets no candidate carries (printing, edition statement) as
 * Choices, since these models pick and cannot transcribe.
 */
export function buildPageQuestions(
  imageField: string = COPYRIGHT_PAGE_FIELD,
): Record<string, TypedQuestion> {
  const where = ` Read it from \`${imageField}\`.`;
  const out: Record<string, TypedQuestion> = {};
  for (const field of PAGE_FIELDS) {
    out[`has_${field}`] = {
      type: "noul",
      instructions: COMPANION_TEXT[field].en + (CHINESE_PAGE_HINT[field] ?? "") + where,
    };
  }
  const printings: Record<string, string> = {};
  for (const [key, zh] of PRINTING_OPTIONS) {
    printings[key] =
      zh === null ? "A later printing than the 30th." : `The ${ordinal(Number(key.slice(9)))} printing (${zh}).`;
  }
  out.which_printing = {
    type: "choice",
    instructions:
      "Which printing of the book is this copy? In a row of numbers such as \"10 9 8 7 6\", " +
      "the smallest number is the printing. Numbers such as \"01 02 03\" are years, not printings." +
      where,
    criteria: printings,
  };
  const statements: Record<string, string> = {};
  for (const [key, text] of EDITION_STATEMENT_OPTIONS) {
    const n = /^edition_(\d+)$/.exec(key);
    statements[key] =
      n !== null
        ? `The ${ordinal(Number(n[1]))} edition (${text}, 第${n[1]}版).`
        : text === null
          ? "An edition statement that is none of the others."
          : `"${text}", with no edition number.`;
  }
  out.which_edition_statement = {
    type: "choice",
    instructions: "Which edition of the book does the edition statement name?" + where,
    criteria: statements,
  };
  return out;
}

/** A work flow (c) can name: the works behind the shortlisted editions. */
export interface WorkOption {
  key: string;
  workId: bigint;
  description: string;
}

export function workOptions(
  candidates: readonly (Pick<RankedCandidate, "workId" | "workTitle" | "authorDisplay" | "editionTitle">)[],
): WorkOption[] {
  const works = new Map<bigint, { title: string | null; author: string | null; editions: Set<string> }>();
  for (const c of candidates) {
    const w = works.get(c.workId) ?? { title: c.workTitle, author: c.authorDisplay, editions: new Set<string>() };
    if (c.editionTitle?.trim() && c.editionTitle !== c.workTitle) w.editions.add(c.editionTitle.trim());
    works.set(c.workId, w);
  }
  return [...works].map(([workId, w]) => {
    const title = w.title?.trim() || [...w.editions][0] || "untitled";
    const slug = asciiSlug(title);
    const also = [...w.editions].filter((t) => t !== title).slice(0, 3);
    return {
      key: `${slug !== "" ? slug : "work"}_w${workId}`,
      workId,
      description:
        `"${title}"${w.author?.trim() ? ` by ${w.author.trim()}` : ""}` +
        (also.length > 0 ? `, also published as ${also.map((t) => `"${t}"`).join(", ")}` : "") +
        ".",
    };
  });
}

/** Flow (c): which work, in any language, this page belongs to. */
export function buildWorkQuestions(
  works: readonly WorkOption[],
  imageField: string = COPYRIGHT_PAGE_FIELD,
): Record<string, TypedQuestion> {
  const out: Record<string, TypedQuestion> = {};
  if (works.length === 0) return out;
  if (works.length >= 2) {
    out.which_work = {
      type: "choice",
      instructions:
        `Which work is the book in \`${imageField}\` an edition or a translation of? ` +
        "The page and the list may be in different languages.",
      criteria: Object.fromEntries(works.map((w) => [w.key, w.description])),
    };
  }
  out.work_listed = {
    type: "noul",
    instructions:
      `Is the book in \`${imageField}\` an edition or a translation of one of these works?\n` +
      works.map((w) => `- ${w.description}`).join("\n"),
  };
  return out;
}

/** The comparison key a value read off a page has for a field, so it can
 * be used as a CopyrightAnswer; null when it is not a value of that field. */
const ORDINAL_WORDS: Record<string, string> = {
  first: "1st", second: "2nd", third: "3rd", fourth: "4th", fifth: "5th",
  sixth: "6th", seventh: "7th", eighth: "8th", ninth: "9th", tenth: "10th",
};

export function readingKey(field: CopyrightField, text: string): string | null {
  const blank: ShortlistEdition = { editionId: 0n, editionTitle: null, isbn13: null };
  // "Second edition" is what a reader returns; extraction knows "2nd edition".
  text = text.replace(/\b(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)(\s+edition)\b/gi,
    (_m, word: string, rest: string) => `${ORDINAL_WORDS[word.toLowerCase()]}${rest}`);
  const year = /(?<!\d)(1\d{3}|20\d{2})(?!\d)/.exec(text.normalize("NFKC"));
  const e: ShortlistEdition =
    field === "isbn"
      ? { ...blank, isbn13: text }
      : field === "publisher"
        ? { ...blank, publisher: text }
        : field === "publish_year"
          ? { ...blank, publishYear: year ? Number(year[1]) : null }
          : field === "edition_statement"
            ? { ...blank, editionStatement: text }
            : field === "printing_line"
              ? { ...blank, printingLine: text }
              : field === "unified_book_number"
                ? { ...blank, unifiedBookNumber: text }
                : blank;
  return fieldValue(e, field)?.key ?? null;
}

// ---------------------------------------------------------------------------
// 2. Flow (a): Choice over candidate editions, batched per request
// ---------------------------------------------------------------------------

/** Printed-text description of an edition (never position or colour). */
export function describeEdition(e: ShortlistEdition): string {
  const parts: string[] = [];
  if (e.publisher?.trim()) parts.push(`publisher "${e.publisher.trim()}"`);
  if (e.publishYear !== null && e.publishYear !== undefined) parts.push(`year ${e.publishYear}`);
  const isbn = e.isbn13 ? canonicalISBN13(e.isbn13) : null;
  if (isbn) parts.push(`ISBN ${isbn}`);
  const ed = fieldValue(e, "edition_statement");
  if (ed) parts.push(`edition statement "${editionStatementDisplay(ed.key).en}"`);
  if (e.printingLine?.trim()) parts.push(`printing line "${e.printingLine.trim()}"`);
  if (e.unifiedBookNumber?.trim()) parts.push(`统一书号 "${e.unifiedBookNumber.trim()}"`);
  return parts.length === 0
    ? "An edition with no publisher, year or ISBN on record."
    : `The copyright page shows ${parts.join(", ")}.`;
}

/** Descriptive, unique option key for an edition. */
export function editionOptionKey(e: ShortlistEdition): string {
  const pub = asciiSlug(e.publisher ?? "").slice(0, 24);
  const year = e.publishYear ?? "unknown_year";
  const base = pub !== "" ? `${pub}_${year}` : `edition_${year}`;
  return `${base}_ed${e.editionId.toString()}`;
}

/**
 * The identification questions for one request of a ShortlistPlan:
 * per chunk, a Choice over its editions plus the companion Noul
 * "is the photographed edition one of these". Returns the questions
 * and the option-key → editionId map code uses to read answers.
 */
export function buildIdentificationQuestions(
  plan: ShortlistPlan<ShortlistEdition>,
  requestIndex: number,
  imageField: string = COPYRIGHT_PAGE_FIELD,
): { questions: Record<string, TypedQuestion>; optionEditions: Record<string, bigint> } {
  const questions: Record<string, TypedQuestion> = {};
  const optionEditions: Record<string, bigint> = {};
  for (const chunkIndex of plan.requests[requestIndex] ?? []) {
    const chunk = plan.chunks[chunkIndex];
    const criteria: Record<string, string> = {};
    for (const e of chunk) {
      const key = editionOptionKey(e);
      criteria[key] = describeEdition(e);
      optionEditions[key] = e.editionId;
    }
    const listed = chunk.map((e) => `- ${describeEdition(e)}`).join("\n");
    // A Choice needs options the model can tell apart: skip it when the
    // chunk has one edition, or when every edition's printed description
    // is identical (any answer would be a guess). The Noul still runs.
    if (new Set(Object.values(criteria)).size >= 2) {
      questions[`which_edition_${chunkIndex}`] = {
        type: "choice",
        instructions: `Which edition's copyright page is shown in \`${imageField}\`?`,
        criteria,
      };
    }
    questions[`edition_listed_${chunkIndex}`] = {
      type: "noul",
      instructions:
        `Is the copyright page in \`${imageField}\` from one of these editions?\n${listed}`,
      criteria: {
        true: "The publisher, year and identifiers printed on the page match one of the listed editions.",
        false: "The page shows a publisher, year or identifier that none of the listed editions has.",
      },
    };
  }
  return { questions, optionEditions };
}
