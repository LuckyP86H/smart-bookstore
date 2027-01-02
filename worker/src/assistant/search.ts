// What the book assistant can choose from: in-stock listings near the
// shopper's words, by meaning (bge-m3 vectors) and by the words themselves.
//
// Both are needed. Vectors rank this catalogue poorly on their own (measured
// 2027-01-02: "a girl who falls down a rabbit hole" put an autobiography
// above Alice), and a listing has no vector until the sweep gives it one
// (db/embed.ts). So this only gathers candidates; answer.ts has the model
// choose among them, and without the model only word matches are shown.

import type { QueryRow, QueryRunner } from "../db/client";

export interface Candidate {
  bookId: number;
  title: string;
  author: string;
  genre: string;
  year: number;
  price: number;
  description: string;
  isSynthetic: boolean;
}

interface Found extends Candidate {
  /** Listings of one book share this, so it is offered once. */
  workKey: string;
}

/** Enough for the model to compare, small enough to keep a question cheap. */
export const MAX_CANDIDATES = 20;

// pgvector lives in `extensions`, which is not on every role's search path.
const COLUMNS = `
  b.id AS id, b.title AS title, b.author AS author, b.genre AS genre,
  b.publication_year AS year, b.price AS price, b.is_synthetic AS is_synthetic,
  left(b.description, 300) AS description,
  CASE WHEN ll.work_ref_id IS NOT NULL THEN 'ref:' || ll.work_ref_id
       WHEN ll.local_work_id IS NOT NULL THEN 'local:' || ll.local_work_id
       ELSE 'listing:' || b.id END AS work_key`;
const FROM = `
  FROM public.books b
  LEFT JOIN public.listing_links ll
    ON ll.listing_id = b.id AND ll.status IN ('automatic', 'confirmed')`;

const NEAREST_SQL = `SELECT ${COLUMNS} ${FROM}
  WHERE b.stock_quantity > 0 AND b.embedding IS NOT NULL AND b.embedding_model = $2
  ORDER BY b.embedding OPERATOR(extensions.<=>) $1::extensions.vector
  LIMIT ${MAX_CANDIDATES}`;

// Title and author count double. `\m` matches from the start of a word, so
// "man" does not find "woman"; the words hold only letters and digits.
// NON_FICTION is read as one word, or "fiction" would find it.
const WORDS_SQL = `SELECT * FROM (
    SELECT ${COLUMNS},
      (SELECT count(*) * 2 FROM unnest($1::text[]) w
        WHERE b.title || ' ' || b.author ~* w)
      + (SELECT count(*) FROM unnest($1::text[]) w
        WHERE concat_ws(' ', replace(replace(b.genre, 'NON_', 'NON'), '_', ' '), b.description,
                        array_to_string(b.categories, ' ')) ~* w) AS hits
    ${FROM}
    WHERE b.stock_quantity > 0) found
  WHERE hits > 0
  ORDER BY hits DESC, id ASC
  LIMIT ${MAX_CANDIDATES}`;

const COMMON = new Set(
  ("a about all an and any anything are as at be book books by can could do find for from get give good " +
    "have i in is it like looking me my novel novels of on or please read reading recommend some something " +
    "suggest that the there this to want what which who with would you").split(" "),
);

/**
 * Each word as a Postgres pattern: from the start of a word, or anywhere for
 * Chinese, which has no spaces to start one. Words are letters and digits
 * only, so they need no escaping.
 */
export const wordPatterns = (words: string[]): string[] =>
  words.map((w) => (/^[\u3400-\u9fff]+$/u.test(w) ? w : `\\m${w}`));

/** The words of a question worth looking up as words. Unspaced CJK
 * runs also yield character bigrams, so a Chinese sentence can still
 * word-match titles and descriptions when the model is down. */
export function searchWords(text: string): string[] {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const out: string[] = [];
  for (const word of words) {
    if (word.length <= 1 || COMMON.has(word)) continue;
    out.push(word);
    if (/^[\u3400-\u9fff]+$/u.test(word) && word.length > 2) {
      for (let i = 0; i + 2 <= word.length; i++) out.push(word.slice(i, i + 2));
    }
  }
  return [...new Set(out)].slice(0, 12);
}

function found(row: QueryRow): Found {
  return {
    bookId: Number(row.id),
    title: String(row.title ?? ""),
    author: String(row.author ?? ""),
    genre: String(row.genre ?? ""),
    year: Number(row.year ?? 0),
    price: Number(row.price ?? 0),
    description: String(row.description ?? ""),
    isSynthetic: row.is_synthetic === true,
    workKey: String(row.work_key),
  };
}

/** One listing per book: a real one before a demo one, then the cheapest. */
export function onePerBook(rows: Found[]): Candidate[] {
  const books = new Map<string, Found>();
  for (const row of rows) {
    const best = books.get(row.workKey);
    if (
      best === undefined ||
      (best.isSynthetic && !row.isSynthetic) ||
      (best.isSynthetic === row.isSynthetic && row.price < best.price)
    ) {
      books.set(row.workKey, row);
    }
  }
  // The key is ours; the rest is what a candidate is.
  return [...books.values()].map(({ workKey: _key, ...book }) => book);
}

export async function byWords(run: QueryRunner, text: string): Promise<Candidate[]> {
  const words = searchWords(text);
  return words.length === 0 ? [] : onePerBook((await run(WORDS_SQL, [wordPatterns(words)])).map(found));
}

export async function candidates(
  run: QueryRunner,
  text: string,
  embedding: { model: string; vectors: number[][] },
): Promise<Candidate[]> {
  const words = searchWords(text);
  // One at a time, so a question holds one database connection, not three:
  // the pool behind Hyperdrive is small and shared with the whole site.
  const sources: QueryRow[][] = [];
  if (words.length > 0) sources.push([...(await run(WORDS_SQL, [wordPatterns(words)]))]);
  for (const vector of embedding.vectors) {
    sources.push([...(await run(NEAREST_SQL, [`[${vector.join(",")}]`, embedding.model]))]);
  }
  // Interleave the sources so word matches cannot crowd out every
  // vector neighbour (or the whole-conversation reading) at the cap.
  const rows: QueryRow[] = [];
  for (let i = 0; sources.some((s) => i < s.length); i++) {
    for (const source of sources) if (i < source.length) rows.push(source[i]);
  }
  return onePerBook(rows.map(found)).slice(0, MAX_CANDIDATES);
}
