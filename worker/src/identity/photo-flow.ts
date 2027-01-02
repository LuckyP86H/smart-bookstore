// The three photo flows of plan §7.2, over any TypedQuestionClient (WP-8D):
//
//   (a) identifyEdition   which shortlisted edition this copyright page is
//                         from, and what the page says;
//   (b) questionShortlist ask the one question that best splits the editions
//                         still in contention, up to MAX_FOLLOW_UPS times, as
//                         assisted entry asks the merchant;
//   (c) identifyWork      which work, across languages, the page belongs to.
//
// Pure orchestration: no I/O but the client's. The benchmark
// (scripts/photo/run_benchmark.py) runs this file, and WP-8E is to wire this
// file, so what is measured is what ships. Wording lives in shortlist.ts.
//
// Three outcomes are kept apart everywhere:
//   a value    the model named it;
//   null       the model said it is not there ("not printed", "none of these");
//   undefined  not determined. Never reported as "not there".

import type { AskImage, AskResult, TypedQuestionClient } from "../ai/jev";
import type { FieldSpec, PageReader } from "../ai/clairic";
import type { RankedCandidate } from "../db/pathb";
import { canonicalISBN13 } from "./isbn13";
import {
  COPYRIGHT_PAGE_FIELD,
  EDITION_STATEMENT_OPTIONS,
  PRINTING_OPTIONS,
  buildIdentificationQuestions,
  buildPageQuestions,
  buildWorkQuestions,
  capShortlist,
  describeEdition,
  discriminatingQuestionsFor,
  narrowByAnswers,
  pickDiscriminatingQuestion,
  readingKey,
  scoreField,
  workOptions,
  type CopyrightField,
  type ShortlistEdition,
} from "./shortlist";

export type PhotoCandidate = ShortlistEdition &
  Pick<RankedCandidate, "workId" | "workTitle" | "authorDisplay">;

export interface PhotoPage {
  /** What the merchant typed. Nothing else about the book is known. */
  title: string;
  author: string;
  image: Pick<AskImage, "bytes" | "format">;
  /** Path B's proposals for that title and author, best first. */
  candidates: readonly PhotoCandidate[];
}

/** Fields under the names the B-photo scorer uses. */
export interface PageFields {
  isbn13?: string | null;
  publisher?: string | null;
  year?: string | null;
  edition_statement?: string | null;
  printing_line?: string | null;
  unified_book_number?: string | null;
}

export interface EditionResult {
  editionId: bigint | null | undefined;
  fields: PageFields;
  sent: number;
}

/** A probability at or above this is a yes. */
export const YES = 0.5;
/** Flow (b) asks at most this many questions about one page. */
export const MAX_FOLLOW_UPS = 3;
const QUESTIONS_PER_REQUEST = 16;

function yes(result: AskResult, id: string): boolean | undefined {
  const a = result.answers[id];
  return a?.type === "noul" ? a.noul >= YES : undefined;
}

function choice(result: AskResult, id: string): string | undefined {
  const a = result.answers[id];
  return a?.type === "choice" ? a.choice : undefined;
}

function ask(client: TypedQuestionClient, page: PhotoPage, kind: string, questions: Parameters<TypedQuestionClient["ask"]>[0]["questions"]) {
  return client.ask({
    kind,
    state: { listing: { title: page.title, author: page.author } },
    image: { field: COPYRIGHT_PAGE_FIELD, ...page.image },
    questions,
  });
}

/** Flow (a). */
export async function identifyEdition(
  client: TypedQuestionClient,
  page: PhotoPage,
): Promise<EditionResult> {
  const pageQuestions = buildPageQuestions();
  const plan = capShortlist(page.candidates, {
    attemptsPerCall: client.attemptsPerCall,
    questionsPerRequest: QUESTIONS_PER_REQUEST - Object.keys(pageQuestions).length,
  });
  // With no candidates the page is still read, in one request.
  const requests = Math.max(1, plan.requests.length);
  let best: { edition: PhotoCandidate | undefined; noul: number } | null = null;
  let undecided = false;
  let read: AskResult | undefined;
  for (let r = 0; r < requests; r++) {
    const { questions, optionEditions } = buildIdentificationQuestions(plan, r);
    const result = await ask(client, page, "photo_edition_identify", {
      ...questions,
      ...(r === 0 ? pageQuestions : {}),
    });
    read ??= result;
    for (const c of plan.requests[r] ?? []) {
      const listed = result.answers[`edition_listed_${c}`];
      if (listed?.type !== "noul") {
        undecided = true;
        continue;
      }
      // Ties keep the earlier chunk, which holds the better-ranked editions.
      if (listed.noul < YES || (best !== null && listed.noul <= best.noul)) continue;
      const key = choice(result, `which_edition_${c}`);
      const id = key === undefined ? undefined : optionEditions[key];
      const chunk = plan.chunks[c];
      const picked = id !== undefined ? chunk.find((e) => e.editionId === id) : chunk.length === 1 ? chunk[0] : undefined;
      // Editions described in the same words cannot be told apart by the
      // model; naming one of them would be a guess, not a reading.
      const ambiguous = picked !== undefined &&
        chunk.filter((e) => describeEdition(e) === describeEdition(picked)).length > 1;
      best = { noul: listed.noul, edition: ambiguous ? undefined : picked };
    }
  }
  // A chunk the model did not answer could hold the edition, so a best
  // from another chunk is not yet an identification.
  const edition = undecided ? undefined : best?.edition;
  const printed = (field: string) => yes(read!, `has_${field}`);
  /** null when the page has no such field, else what is known of it. */
  const field = (name: string, value: string | null | undefined): string | null | undefined => {
    const there = printed(name);
    return there === false ? null : there === true ? (value ?? undefined) : undefined;
  };
  const option = (id: string, options: ReadonlyMap<string, string | null>) => options.get(choice(read!, id) ?? "");
  // The model picks a number; the page spells it in its own language.
  const statementKey = /^edition_(\d+)$/.exec(choice(read!, "which_edition_statement") ?? "");
  const statement =
    statementKey !== null && languageOf(page) === "zh"
      ? `第${statementKey[1]}版`
      : option("which_edition_statement", EDITION_STATEMENT_OPTIONS);
  return {
    editionId: best !== null || undecided ? edition?.editionId : null,
    sent: plan.kept.length,
    fields: {
      isbn13: field("isbn", edition?.isbn13),
      publisher: field("publisher", edition?.publisher),
      year: field("publish_year", edition?.publishYear?.toString()),
      edition_statement: field("edition_statement", statement),
      printing_line: field("printing_line", option("which_printing", PRINTING_OPTIONS)),
      unified_book_number: field("unified_book_number", edition?.unifiedBookNumber),
    },
  };
}

const SCORER_FIELD: Partial<Record<CopyrightField, keyof PageFields>> = {
  isbn: "isbn13",
  publisher: "publisher",
  publish_year: "year",
  edition_statement: "edition_statement",
  printing_line: "printing_line",
  unified_book_number: "unified_book_number",
};

/** Chinese wording for a listing typed in Chinese. */
function languageOf(page: PhotoPage): "en" | "zh" {
  return /\p{Script=Han}/u.test(page.title) ? "zh" : "en";
}

/** The first question flow (b) would ask; null when it would ask nothing.
 * It depends on the shortlist alone, so every system gets the same cases. */
export function firstQuestion(candidates: readonly PhotoCandidate[]) {
  return pickDiscriminatingQuestion(capShortlist(candidates).kept, { exclude: ["pages"] });
}

/** Flow (b); null when the shortlist leaves nothing to ask. */
export async function questionShortlist(
  client: TypedQuestionClient,
  page: PhotoPage,
): Promise<(EditionResult & { asked: CopyrightField[] }) | null> {
  let left: PhotoCandidate[] = capShortlist(page.candidates, { attemptsPerCall: client.attemptsPerCall }).kept;
  const sent = left.length;
  // Page count is not on the copyright page.
  const excluded: CopyrightField[] = ["pages"];
  const asked: CopyrightField[] = [];
  const fields: PageFields = {};
  while (asked.length < MAX_FOLLOW_UPS) {
    const q = pickDiscriminatingQuestion(left, { exclude: excluded });
    if (q === null) break;
    asked.push(q.field);
    excluded.push(q.field);
    const result = await ask(client, page, "photo_shortlist_question", discriminatingQuestionsFor(q, languageOf(page)));
    const name = SCORER_FIELD[q.field]!;
    const there = yes(result, `has_${q.field}`);
    if (there === false) fields[name] = null;
    if (there !== true) continue;
    const listed = yes(result, `listed_${q.field}`);
    if (listed === false) {
      // Printed, but not one of the values on the list: only editions whose
      // value nobody recorded are left.
      const unknown = new Set(q.unknownEditionIds);
      left = left.filter((e) => unknown.has(e.editionId));
      continue;
    }
    const picked = q.options.find((o) => o.key === choice(result, `which_${q.field}`));
    if (listed === undefined || picked === undefined) continue;
    fields[name] = picked.en.replace(/^ISBN /, "");
    left = narrowByAnswers(left, [{ field: q.field, valueKey: picked.value }]);
  }
  if (asked.length === 0) return null;
  return {
    editionId: left.length === 0 ? null : left.length === 1 ? left[0].editionId : undefined,
    fields,
    sent,
    asked,
  };
}

/** Flow (c). */
export async function identifyWork(
  client: TypedQuestionClient,
  page: PhotoPage,
): Promise<{ workId: bigint | null | undefined; sent: number }> {
  const works = workOptions(capShortlist(page.candidates, { attemptsPerCall: client.attemptsPerCall }).kept);
  if (works.length === 0) return { workId: null, sent: 0 };
  const result = await ask(client, page, "photo_work_match", buildWorkQuestions(works));
  const listed = yes(result, "work_listed");
  const key = choice(result, "which_work");
  const picked = works.length === 1 ? works[0] : works.find((w) => w.key === key);
  const ambiguous = picked !== undefined &&
    works.filter((w) => w.description === picked.description).length > 1;
  return {
    sent: works.length,
    workId: listed === undefined || ambiguous ? undefined : !listed ? null : picked?.workId,
  };
}

// ---------------------------------------------------------------------------
// Reading instead of choosing (Clairic)
// ---------------------------------------------------------------------------

export const READ_FIELDS: Record<keyof PageFields, FieldSpec> = {
  isbn13: {
    type: "text",
    instructions:
      "The ISBN printed on this copyright page, digits as printed. If there are several, the one for this binding, else the first.",
  },
  publisher: {
    type: "text",
    instructions: "The name of the publisher (出版社) as printed. Not the printer or the distributor.",
  },
  year: {
    type: "number",
    integer: true,
    instructions: "The year this edition was published, as printed. Not the year of an earlier edition.",
  },
  edition_statement: {
    type: "text",
    instructions: "The edition statement (版次) as printed, such as \"Second edition\" or \"第2版\".",
  },
  printing_line: {
    type: "text",
    instructions:
      "The printing line (印次) as printed: a row of numbers such as \"10 9 8 7 6 5\", or text such as \"第3次印刷\".",
  },
  unified_book_number: {
    type: "text",
    instructions: "The unified book number (统一书号) as printed, such as \"10019·2891\". Not the ISBN.",
  },
};

const READING_FIELDS: [keyof PageFields, CopyrightField][] = [
  ["isbn13", "isbn"],
  ["unified_book_number", "unified_book_number"],
  ["publisher", "publisher"],
  ["year", "publish_year"],
  ["edition_statement", "edition_statement"],
];

/**
 * Finds the edition from values read off the page: an ISBN the catalogue
 * knows decides; otherwise the shortlist is narrowed by each value it can
 * split on. Code decides here, not the model.
 */
export function matchReadings(
  fields: PageFields,
  candidates: readonly PhotoCandidate[],
  editionByIsbn: (isbn13: string) => bigint | undefined,
): bigint | null | undefined {
  const isbn = fields.isbn13 ? canonicalISBN13(fields.isbn13) : null;
  const known = isbn === null ? undefined : editionByIsbn(isbn);
  if (known !== undefined) return known;
  let left = [...candidates];
  let used = false;
  for (const [name, field] of READING_FIELDS) {
    const text = fields[name];
    const key = text ? readingKey(field, text) : null;
    if (key === null || left.length === 0) continue;
    const keys = scoreField(left, field).partitions.map((p) => p.key);
    if (keys.length === 0) continue;
    used = true;
    // "Penguin" on file, "Penguin Books" on the page. Every partition the
    // reading could belong to survives; taking the first would guess.
    const exact = keys.find((k) => k === key);
    const near = exact === undefined && field === "publisher" && key.length >= 3
      ? keys.filter((k) => k.includes(key) || key.includes(k))
      : [];
    if (near.length > 1) {
      const split = scoreField(left, field);
      const keep = new Set<bigint>(split.unknownEditionIds);
      for (const part of split.partitions) {
        if (near.includes(part.key)) for (const id of part.editionIds) keep.add(id);
      }
      left = left.filter((e) => keep.has(e.editionId));
    } else {
      left = narrowByAnswers(left, [{ field, valueKey: exact ?? near[0] ?? key }]);
    }
  }
  if (left.length === 0) return null;
  return used && left.length === 1 ? left[0].editionId : undefined;
}

/** Flow (a) for a model that reads values. */
export async function readEdition(
  reader: PageReader,
  page: PhotoPage,
  editionByIsbn: (isbn13: string) => bigint | undefined,
): Promise<EditionResult> {
  const fields = (await reader.read(page.image, READ_FIELDS, "photo_page_read")) as PageFields;
  return { editionId: matchReadings(fields, page.candidates, editionByIsbn), fields, sent: page.candidates.length };
}
