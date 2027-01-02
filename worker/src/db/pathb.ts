// Path B online serving (plan §3.2/§3.5/§3.6, PR 5 Step 6).
//
// PROPOSE-ONLY, by construction and by data: PR 4's gate verdict was
// propose-only — the fitted upper threshold is NULL (model_versions
// 'pathb-fs-round2', thresholds.upper = null). This module therefore
// contains NO auto-link code path: scored pairs become 'proposed'
// evidence for the review band, or 'rejected' evidence (negative
// lineage, kept forever). The only writer of listing_links here is
// re-derivation, and it links only on a human 'same' assertion. If a
// future model version arrives with a non-null upper threshold, this
// module throws rather than silently growing an auto-link path —
// enabling one is a deliberate, reviewed change.
//
// ONE comparison implementation: bands and vetoes come from
// public.pathb_bands(), installed by migration 20261111130600 from
// the same bodies as scripts/catalogue/pathb_compare.sql (the fitting
// implementation). This module never re-implements a band or a veto;
// it prepares inputs (facet-lite extraction from titles, author
// verdict, language relation), calls the SQL function, and scores
// the returned bands with the fitted weights from model_versions.
//
// Feature-flagged dark: callers pass `enabled` from the
// PATHB_ONLINE_ENABLED env var (unset = off). When off, resolution
// is a no-op that reports 'disabled' and writes nothing.

import { finishRun, startRun } from "../ai/runs";
import { normalizeForAgreement } from "../identity/agreement";
import { normalizeScript } from "../identity/opencc";
import { normalizeUbn } from "../identity/ubn";
import type { Db, QueryRunner, TransactionRunner } from "./client";
import { appendIdentityEvent } from "./receipts";
import {
  deriveResidueGroups,
  NEWEST_LISTING_PAIR_SQL,
  type RefusedMerge,
  type ResidueSummary,
} from "./residue";
import { MEMBER_STATUS_SQL } from "./works";

export interface PathBDeps {
  run: QueryRunner;
  begin: TransactionRunner;
  enabled: boolean;
}

export interface ListingForPathB {
  id: bigint;
  title: string;
  author: string;
  publisher?: string | null;
  publicationYear?: number | null;
  pageCount?: number | null;
  language?: string | null;
  /** Canonical ISBN-13 from listing_facets, when one is known. */
  isbn13?: string | null;
  /** Unified Book Number (统一书号) from listing_facets, when the
   * listing carries one (pre-1987 mainland Chinese books, §3.1).
   * A witness identifier only — see bandsFor's id_state. */
  unifiedBookNumber?: string | null;
}

export type Bands = {
  identifier_band: string;
  title_band: string;
  author_band: string;
  year_band: string;
  publisher_band: string;
  language_band: string;
  pages_band: string;
  work_veto: string[];
  edition_veto: string[];
  /** Listing↔listing rows only (§16.6 item 42): the comparison recipe
   * that produced these bands (LISTING_BANDS_RECIPE). The sweep
   * re-scores a pair whose newest row carries another recipe. */
  bands_recipe?: string;
};

export interface RankedCandidate {
  editionId: bigint;
  workId: bigint;
  editionTitle: string | null;
  workTitle: string | null;
  authorDisplay: string | null;
  isbn13: string | null;
  // Edition facets carried from CandidateRow (§16.6 item 9), so a
  // ranked list feeds identity/shortlist.ts's capShortlist and
  // pickDiscriminatingQuestion directly: RankedCandidate is
  // structurally a ShortlistEdition (field names match it).
  publisher: string | null;
  publishYear: number | null;
  pageCount: number | null;
  language: string | null;
  unifiedBookNumber: string | null;
  score: number;
  bands: Bands;
  outcome: "proposed" | "rejected";
  rejectReason: string | null;
  suppressedByAssertion: boolean;
}

export interface PathBModel {
  id: bigint;
  weights: Record<string, Record<string, number>>;
  lowerThreshold: number;
}

const MODEL_NAME = "pathb-fs-round2";

function toBigIntOrNull(value: unknown): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(Math.trunc(value));
  return BigInt(String(value));
}

function toTextOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === "number" ? value : Number(String(value));
  return Number.isFinite(n) ? n : null;
}

function toTextList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v));
  if (typeof value === "string") {
    // Postgres text[] over the stub seam may arrive as "{a,b}".
    const inner = value.replace(/^\{|\}$/g, "");
    return inner === "" ? [] : inner.split(",");
  }
  return [];
}

/** Loads the fitted model; throws if it ever carries an upper threshold. */
export async function loadPathBModel(run: QueryRunner): Promise<PathBModel> {
  const rows = await run(
    `SELECT id, weights, thresholds FROM public.model_versions WHERE name = $1`,
    [MODEL_NAME],
  );
  if (rows.length === 0) {
    throw new Error(`loadPathBModel: model version ${MODEL_NAME} not found`);
  }
  const thresholds = rows[0]["thresholds"] as {
    upper: number | null;
    lower: number;
  } | null;
  // Refuse unless the `upper` key is present AND exactly null: a
  // missing key (undefined) must not slip through as "no upper
  // threshold" — only an explicit JSON null is the fitted
  // propose-only shape.
  if (
    thresholds === null ||
    !("upper" in thresholds) ||
    thresholds.upper !== null
  ) {
    throw new Error(
      "loadPathBModel: fitted upper threshold is not explicitly null — " +
        "Path B online serving is propose-only in PR 5 and refuses to " +
        "serve an auto-link model. Enabling auto-link needs a " +
        "deliberate reviewed change.",
    );
  }
  return {
    id: toBigIntOrNull(rows[0]["id"]) ?? 0n,
    weights: rows[0]["weights"] as Record<string, Record<string, number>>,
    lowerThreshold: thresholds.lower,
  };
}

/** Fellegi–Sunter score: sum of the fitted per-band log-odds weights. */
export function scoreBands(
  weights: Record<string, Record<string, number>>,
  bands: Bands,
): number {
  const fields: [string, string][] = [
    ["identifier", bands.identifier_band],
    ["title", bands.title_band],
    ["author", bands.author_band],
    ["year", bands.year_band],
    ["publisher", bands.publisher_band],
    ["language", bands.language_band],
    ["pages", bands.pages_band],
  ];
  let total = 0;
  for (const [field, band] of fields) {
    total += weights[field]?.[band] ?? 0;
  }
  return Math.round(total * 10000) / 10000;
}

// ---------------------------------------------------------------------------
// Input preparation (facets-lite). These extract the INPUTS the shared
// SQL comparison consumes, mirroring scripts/catalogue/facets.py's
// rules for titles. Banding and veto logic are NOT here — they live
// only in public.pathb_bands().
// ---------------------------------------------------------------------------

// Facet-lite extraction mirrors scripts/catalogue/facets.py
// extract_part EXACTLY (PR 5 fix round, Lily round 1): the gate is
// benchmarks.py's VOLUME_RE applied to the RAW title, and the part
// number is then read from the NFKC-normalised title with facets.py's
// _PART_NUM_RE (Chinese numerals and part-branch roman numerals
// included). Verified probes (Python → TS must agree):
//   "Vol 2" -> null      (VOLUME_RE needs "vol." or "volume(s)")
//   "Vol. 2" -> vol:2    "Volume 3" -> vol:3
//   "Part II" -> vol:2   "Part 2" -> vol:2
//   "第１２册" -> vol:12  (NFKC folds the full-width digits)
//   "第十二册" -> vol:12  "第3卷" -> vol:3
//   "Vol. II" -> marker  (the vol branch reads digits only)
//   "上册" -> pos:upper
// A missed part fails safe in Python (None / "marker", never a wrong
// part); the same holds here.
const VOLUME_GATE_RE =
  /\bvol\.|\bvolumes?\b|\bparts?\b|上册|中册|下册|上卷|中卷|下卷|上篇|中篇|下篇|第[0-9０-９一二三四五六七八九十百千零〇两]+卷|第[0-9０-９一二三四五六七八九十百千零〇两]+册/i;
const PART_NUM_RE =
  /第([0-9一二三四五六七八九十百千零〇两]+)\s*[册卷篇部]|\bvol(?:ume)?\.?\s*([0-9]+)|\bpart\s*([0-9]+|[ivx]+)\b/i;

const CN_DIGITS: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4,
  五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};
const CN_UNITS: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };
const ROMAN: Record<string, number> = {
  i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10,
};

/** facets.py's chinese_numeral_to_int, ported behaviour-for-behaviour. */
export function chineseNumeralToInt(text: string): number | null {
  if (!text) return null;
  const t = text.normalize("NFKC").trim();
  if (/^[0-9]+$/.test(t)) return Number(t);
  if (![...t].every((ch) => ch in CN_DIGITS || ch in CN_UNITS)) return null;
  let total = 0;
  let current = 0;
  let seen = false;
  for (const ch of t) {
    if (ch in CN_DIGITS) {
      current = CN_DIGITS[ch];
      seen = true;
    } else {
      const unit = CN_UNITS[ch];
      total += (current === 0 ? 1 : current) * unit;
      current = 0;
      seen = true;
    }
  }
  return seen ? total + current : null;
}

export function extractPartLite(title: string | null): string | null {
  if (title === null || title === "") return null;
  // PR 7 parity with facets.extract_part: the gate sees the raw
  // title AND the NFKC + OpenCC-normalised title (VOLUME_RE's CJK
  // alternatives are simplified, so a traditional 上冊 title could
  // never pass a raw-only gate), and the part is read from the
  // normalised text.
  const norm = normalizeScript(title);
  if (!VOLUME_GATE_RE.test(title) && !VOLUME_GATE_RE.test(norm)) return null;
  const m = PART_NUM_RE.exec(norm);
  if (m) {
    const raw = m[1] ?? m[2] ?? m[3];
    if (raw) {
      const roman = ROMAN[raw.toLowerCase()];
      if (roman !== undefined) return `vol:${roman}`;
      const n = chineseNumeralToInt(raw);
      if (n !== null) return `vol:${n}`;
    }
  }
  for (const unit of ["册", "卷", "篇"]) {
    if (norm.includes(`上${unit}`)) return "pos:upper";
    if (norm.includes(`中${unit}`)) return "pos:middle";
    if (norm.includes(`下${unit}`)) return "pos:lower";
  }
  return "marker";
}

export function hasCompanionMarker(title: string | null): boolean {
  if (title === null) return false;
  // PR 7: the normalised (NFKC + OpenCC) form is tested too, so a
  // traditional 導讀/解讀 marker fires exactly as in Python's
  // facets.extract_companion (which gates on raw OR normalised).
  const re = /study guide|summary|workbook|companion|导读|解读|学习指导|学习辅导/i;
  return re.test(title) || re.test(normalizeScript(title));
}

export function hasAbridgedMarker(title: string | null): boolean {
  if (title === null) return false;
  const re = /abridged|condensed|缩写|节选|删节|简写本/i;
  return re.test(title) || re.test(normalizeScript(title));
}

export function extractEditionStatementLite(title: string | null): string | null {
  if (title === null) return null;
  // PR 7: NFKC + OpenCC (facets.normalize_text's script steps), so
  // 修訂版/增訂版 normalise to 修订版/增订版 and the word checks
  // below fire — the PR 5 sanctioned residue closes here.
  const norm = normalizeScript(title);
  // facets.py's _EDITION_NUM_RE is ONE regex with three alternatives,
  // so Python's search finds the LEFTMOST edition statement across
  // all forms (第X版, "Nth edition", "edition N"). The TS lite
  // version previously tried the 第X版 pattern before the English
  // patterns globally, so "Edition 3 第2版" gave ed:2 here vs ed:3
  // in Python (F1, polish round). Ported as a single combined regex
  // so the leftmost match wins in both orders, exactly as in Python.
  const m =
    /第([0-9一二三四五六七八九十百千零〇两]+)版|\b([0-9]+)(?:st|nd|rd|th)\s+edition\b|\bedition\s*([0-9]+)\b/i.exec(
      norm,
    );
  if (m) {
    const raw = m[1] ?? m[2] ?? m[3];
    if (raw) {
      const n = chineseNumeralToInt(raw);
      if (n !== null) return `ed:${n}`;
    }
  }
  if (/revised/i.test(norm) || /修订/.test(norm)) return "ed:revised";
  if (/expanded/i.test(norm) || /增订/.test(norm)) return "ed:expanded";
  if (/annotated/i.test(norm) || /注释/.test(norm)) return "ed:annotated";
  if (/illustrated/i.test(norm) || /插图/.test(norm)) return "ed:illustrated";
  return null;
}

const LANG_MAP: Record<string, string> = {
  eng: "en",
  en: "en",
  chi: "zh",
  zho: "zh",
  zh: "zh",
  cmn: "zh",
};

export function languageRelation(
  a: string | null | undefined,
  b: string | null | undefined,
): string {
  const norm = (v: string | null | undefined): string | null => {
    if (v === null || v === undefined || v.trim() === "") return null;
    const tag = v.trim().toLowerCase().split(/[/_-]/)[0];
    return LANG_MAP[tag] ?? tag;
  };
  const na = norm(a);
  const nb = norm(b);
  if (na === null || nb === null) return "missing";
  return na === nb ? "same" : "disjoint";
}

/** An author matched through the alias table: its canonical name
 * plus its stored pinyin key (ref_authors.pinyin_key, filled by the
 * seed loader from the PR 7 wikidata harvest), when one exists. */
export interface AliasAuthor {
  name: string;
  pinyinKey: string | null;
}

export function authorVerdict(
  listingAuthor: string,
  authorDisplay: string | null,
  aliasAuthors: AliasAuthor[],
  displayPinyinKey?: string | null,
): string {
  const listing = normalizeForAgreement(listingAuthor);
  if (listing === "" || authorDisplay === null || authorDisplay.trim() === "") {
    return "missing";
  }
  const display = normalizeForAgreement(authorDisplay);
  if (listing === display) return "agree";
  for (const alias of aliasAuthors) {
    const aliasNorm = normalizeForAgreement(alias.name);
    if (aliasNorm !== "" && display.includes(aliasNorm)) return "alias";
    // Pinyin evidence (§3.7, PR 7): the DISPLAY name is the pinyin
    // romanisation of an alias-matched author's Chinese name (the
    // stored pinyin key, spaces ignored — "Cao Xueqin" the display
    // vs "cao xue qin" the key). Alias evidence, never 'agree':
    // romanisation is many-to-one, as in Python's author_verdict.
    if (alias.pinyinKey !== null && alias.pinyinKey !== "") {
      const pinyinCompact = alias.pinyinKey.replace(/\s+/g, "");
      if (pinyinCompact !== "" && display.replace(/\s+/g, "") === pinyinCompact) {
        return "alias";
      }
    }
  }
  // The other direction: the LISTING author is the pinyin form and
  // the display author's stored pinyin key matches it.
  if (displayPinyinKey !== null && displayPinyinKey !== undefined
      && displayPinyinKey !== "") {
    const pinyinCompact = displayPinyinKey.replace(/\s+/g, "");
    if (pinyinCompact !== "" && listing.replace(/\s+/g, "") === pinyinCompact) {
      return "alias";
    }
  }
  // Python parity (pathb.py author_verdict): a shared token counts
  // toward "partial" only at length >= 3, not >= 2.
  const listingTokens = new Set(
    listing.split(" ").filter((t) => t.length >= 3),
  );
  const displayTokens = new Set(
    display.split(" ").filter((t) => t.length >= 3),
  );
  for (const token of listingTokens) {
    if (displayTokens.has(token)) return "partial";
  }
  return "conflict";
}

// ---------------------------------------------------------------------------
// Candidate generation + ranking
// ---------------------------------------------------------------------------

/** One reference edition as candidateRows reads it (exported for
 * identity/shortlist.ts, §16.6 item 9). */
export interface CandidateRow {
  editionId: bigint;
  workId: bigint;
  editionTitle: string | null;
  workTitle: string | null;
  authorDisplay: string | null;
  isbn13: string | null;
  publisher: string | null;
  publishYear: number | null;
  language: string | null;
  pageCount: number | null;
  titleTrgm: number | null;
  /** Always null for dump-sourced candidates: ref_editions has no
   * UBN column and the OL dump carries no UBN field (PR 7). The
   * field exists so the identifier witness in bandsFor is complete
   * for any future UBN-bearing candidate source — which must also
   * add the column to candidateRows' SELECT below, since this
   * mapping alone does not fetch it. */
  unifiedBookNumber: string | null;
}

const TITLE_OR_ISBN_BLOCK = `extensions.similarity($1, coalesce(e.title_key, '')) > 0.1
        OR ($2::text IS NOT NULL AND e.isbn13 = $2)`;

/** How many editions blocking finds before candidateRows keeps the 20
 * closest titles. Used by the photo benchmark only. */
export async function countBlockedEditions(
  run: QueryRunner,
  listing: Pick<ListingForPathB, "title" | "isbn13">,
): Promise<number> {
  const rows = await run(
    `SELECT count(*) AS n FROM public.ref_editions e WHERE ${TITLE_OR_ISBN_BLOCK}`,
    [normalizeForAgreement(listing.title), listing.isbn13 ?? null],
  );
  return Number(rows[0]?.["n"] ?? 0);
}

async function candidateRows(
  run: QueryRunner,
  listing: ListingForPathB,
): Promise<CandidateRow[]> {
  const titleKey = normalizeForAgreement(listing.title);
  const rows = await run(
    `SELECT e.id AS edition_id, e.work_ref_id AS work_id,
            e.title AS edition_title, w.title AS work_title,
            wk.author_display AS author_display, e.isbn13 AS isbn13,
            e.publisher AS publisher, e.publish_year AS publish_year,
            e.language AS language, e.page_count AS page_count,
            extensions.similarity($1, coalesce(e.title_key, '')) AS title_trgm
     FROM public.ref_editions e
     JOIN public.ref_works w ON w.id = e.work_ref_id
     LEFT JOIN public.works wk ON wk.work_ref_id = e.work_ref_id
     WHERE ${TITLE_OR_ISBN_BLOCK}
     ORDER BY title_trgm DESC NULLS LAST, e.id ASC
     LIMIT 20`,
    [titleKey, listing.isbn13 ?? null],
  );
  return rows.map((row) => ({
    editionId: toBigIntOrNull(row["edition_id"]) ?? 0n,
    workId: toBigIntOrNull(row["work_id"]) ?? 0n,
    editionTitle: toTextOrNull(row["edition_title"]),
    workTitle: toTextOrNull(row["work_title"]),
    authorDisplay: toTextOrNull(row["author_display"]),
    isbn13: toTextOrNull(row["isbn13"]),
    publisher: toTextOrNull(row["publisher"]),
    publishYear:
      toNumberOrNull(row["publish_year"]) === null
        ? null
        : Math.trunc(toNumberOrNull(row["publish_year"]) as number),
    language: toTextOrNull(row["language"]),
    pageCount:
      toNumberOrNull(row["page_count"]) === null
        ? null
        : Math.trunc(toNumberOrNull(row["page_count"]) as number),
    titleTrgm: toNumberOrNull(row["title_trgm"]),
    unifiedBookNumber: toTextOrNull(row["unified_book_number"]),
  }));
}

async function aliasAuthorNames(
  run: QueryRunner,
  listingAuthor: string,
): Promise<AliasAuthor[]> {
  const key = normalizeForAgreement(listingAuthor);
  if (key === "") return [];
  // PR 7: the listing author can now match an author through its
  // alias_key (as before), its canonical name_key, or its stored
  // pinyin_key — spaced ("cao xue qin") or compact ("caoxueqin"),
  // since romanised spacing is inconsistent in the wild. The
  // author's pinyin key rides along for authorVerdict's pinyin path.
  const rows = await run(
    `SELECT ra.name AS author_name, ra.pinyin_key AS pinyin_key
     FROM public.ref_authors ra
     WHERE ra.name_key = $1
        OR ra.pinyin_key = $1
        OR ra.pinyin_key = $2
        OR EXISTS (
          SELECT 1 FROM public.ref_author_aliases ala
          WHERE ala.author_ref_id = ra.id AND ala.alias_key = $1
        )`,
    [key, key.replace(/\s+/g, "")],
  );
  return rows.map((row) => ({
    name: String(row["author_name"] ?? ""),
    pinyinKey: toTextOrNull(row["pinyin_key"]),
  }));
}

/** The stored pinyin key of the candidate's display author, looked
 * up by its normalised name/alias key; null when unknown. One extra
 * lookup per candidate — Act 1 candidate counts are ≤ 20. No index
 * exists on ref_authors.name_key, ref_authors.pinyin_key, or
 * ref_author_aliases.alias_key in any migration, so this is a
 * sequential scan; fine at Act 1 scale. name_key has no unique
 * constraint either and same-name authors are common, so the query
 * orders by pinyin_key NULLS LAST: without it, LIMIT 1 could pick
 * a NULL-pinyin namesake row and silently miss the alias evidence
 * (only 1,109 of 5,070 slice authors carry a pinyin key). */
async function displayPinyinKey(
  run: QueryRunner,
  authorDisplay: string | null,
): Promise<string | null> {
  if (authorDisplay === null || authorDisplay.trim() === "") return null;
  const key = normalizeForAgreement(authorDisplay);
  if (key === "") return null;
  const rows = await run(
    `SELECT ra.pinyin_key AS pinyin_key
     FROM public.ref_authors ra
     WHERE ra.name_key = $1
        OR EXISTS (
          SELECT 1 FROM public.ref_author_aliases ala
          WHERE ala.author_ref_id = ra.id AND ala.alias_key = $1
        )
     ORDER BY ra.pinyin_key NULLS LAST
     LIMIT 1`,
    [key],
  );
  return rows.length === 0 ? null : toTextOrNull(rows[0]["pinyin_key"]);
}

async function bandsFor(
  run: QueryRunner,
  listing: ListingForPathB,
  candidate: CandidateRow,
  aliases: AliasAuthor[],
  /** Listing↔listing pairs pass the symmetric verdict (see
   * symmetricAuthorVerdict); reference candidates never do. */
  authorVerdictOverride?: string,
): Promise<Bands> {
  // Identifier state (§3.2 witness: identifier agreement). A
  // Unified Book Number agreement is identifier evidence exactly
  // like an ISBN agreement — and like an ISBN it is never a join
  // key. Reference editions carry no UBN in the OL dump (verified
  // against the parsed editions schema), so candidate.ubn is null
  // for every dump-sourced candidate today and the UBN branch is
  // inert until a UBN-bearing candidate source exists; the ISBN
  // logic below is unchanged.
  const listingUbn = normalizeUbn(listing.unifiedBookNumber);
  const candidateUbn = normalizeUbn(candidate.unifiedBookNumber);
  let idState: string;
  if (listingUbn !== null && candidateUbn !== null) {
    idState = listingUbn === candidateUbn ? "agree" : "disjoint";
  } else if (
    listing.isbn13 !== null && listing.isbn13 !== undefined
    && candidate.isbn13 !== null
  ) {
    idState = listing.isbn13 === candidate.isbn13 ? "agree" : "disjoint";
  } else {
    idState = "missing";
  }
  const candPinyinKey =
    authorVerdictOverride === undefined
      ? await displayPinyinKey(run, candidate.authorDisplay)
      : null;
  const rows = await run(
    `SELECT * FROM public.pathb_bands($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
    [
      idState,
      candidate.titleTrgm,
      null, // title_emb: no comparable listing vector pre-F2-apply; 'missing' band, as fitting treated edition-edition pairs
      authorVerdictOverride ??
        authorVerdict(listing.author, candidate.authorDisplay, aliases,
                      candPinyinKey),
      listing.publicationYear ?? null,
      candidate.publishYear,
      normalizeForAgreement(listing.publisher ?? "") || null,
      candidate.publisher === null
        ? null
        : normalizeForAgreement(candidate.publisher) || null,
      languageRelation(listing.language, candidate.language),
      listing.pageCount ?? null,
      candidate.pageCount,
      extractPartLite(listing.title),
      extractPartLite(candidate.editionTitle),
      hasCompanionMarker(listing.title),
      hasCompanionMarker(candidate.editionTitle),
      hasAbridgedMarker(listing.title),
      hasAbridgedMarker(candidate.editionTitle),
      extractEditionStatementLite(listing.title),
      extractEditionStatementLite(candidate.editionTitle),
    ],
  );
  const row = rows[0] ?? {};
  return {
    identifier_band: String(row["identifier_band"] ?? "missing"),
    title_band: String(row["title_band"] ?? "missing"),
    author_band: String(row["author_band"] ?? "missing"),
    year_band: String(row["year_band"] ?? "missing"),
    publisher_band: String(row["publisher_band"] ?? "missing"),
    language_band: String(row["language_band"] ?? "missing"),
    pages_band: String(row["pages_band"] ?? "missing"),
    work_veto: toTextList(row["work_veto"]),
    edition_veto: toTextList(row["edition_veto"]),
  };
}

interface AssertionRef {
  rightKind: string;
  rightId: bigint;
  relation: string;
}

async function assertionsForListing(
  run: QueryRunner,
  listingId: bigint,
): Promise<AssertionRef[]> {
  if (listingId === 0n) return [];
  const rows = await run(
    `SELECT right_kind, right_id, relation FROM public.assertions
     WHERE left_kind = 'listing' AND left_id = $1
     ORDER BY id ASC`,
    [listingId],
  );
  // Latest assertion per pair wins (§16.6 item 41), as in
  // deriveListingInTx: a 'same' after a 'not_same' on one target lifts
  // the suppression of that target's proposals.
  const latest = new Map<string, AssertionRef>();
  for (const row of rows) {
    const ref = {
      rightKind: String(row["right_kind"] ?? ""),
      rightId: toBigIntOrNull(row["right_id"]) ?? 0n,
      relation: String(row["relation"] ?? ""),
    };
    latest.delete(`${ref.rightKind}|${ref.rightId}`);
    latest.set(`${ref.rightKind}|${ref.rightId}`, ref);
  }
  return [...latest.values()];
}

function isSuppressed(
  assertions: AssertionRef[],
  candidate: CandidateRow,
): boolean {
  return assertions.some(
    (a) =>
      a.relation === "not_same" &&
      ((a.rightKind === "ref_work" && a.rightId === candidate.workId) ||
        (a.rightKind === "ref_edition" && a.rightId === candidate.editionId)),
  );
}

// Stored bands are read back from jsonb and may lack keys (rows
// written by SQL); missing veto arrays count as empty, as in
// residue.ts's toTextList, so one such row cannot break a re-score.
function bandsKey(bands: Bands): string {
  return [
    bands.identifier_band,
    bands.title_band,
    bands.author_band,
    bands.year_band,
    bands.publisher_band,
    bands.language_band,
    bands.pages_band,
    [...(bands.work_veto ?? [])].sort().join("+"),
    [...(bands.edition_veto ?? [])].sort().join("+"),
    bands.bands_recipe ?? "",
  ].join("|");
}

/**
 * Ranks candidates for a listing WITHOUT writing anything (the
 * assisted-entry preview: one round trip from the form). Ranking is
 * score-descending; vetoed and below-lower pairs are marked rejected,
 * never hidden — the reviewer sees the evidence, including why a pair
 * cannot be proposed.
 */
export async function rankCandidates(
  deps: PathBDeps,
  listing: ListingForPathB,
): Promise<RankedCandidate[]> {
  if (!deps.enabled) return [];
  const model = await loadPathBModel(deps.run);
  const [candidates, aliases, assertions] = await Promise.all([
    candidateRows(deps.run, listing),
    aliasAuthorNames(deps.run, listing.author),
    assertionsForListing(deps.run, listing.id),
  ]);
  const ranked: RankedCandidate[] = [];
  for (const candidate of candidates) {
    const bands = await bandsFor(deps.run, listing, candidate, aliases);
    const score = scoreBands(model.weights, bands);
    const suppressed = isSuppressed(assertions, candidate);
    let outcome: "proposed" | "rejected" = "proposed";
    let rejectReason: string | null = null;
    if (suppressed) {
      outcome = "rejected";
      rejectReason = "not_same_assertion";
    } else if (bands.work_veto.length > 0) {
      outcome = "rejected";
      rejectReason = `work_veto:${bands.work_veto.join(",")}`;
    } else if (score < model.lowerThreshold) {
      outcome = "rejected";
      rejectReason = "below_lower_threshold";
    }
    ranked.push({
      editionId: candidate.editionId,
      workId: candidate.workId,
      editionTitle: candidate.editionTitle,
      workTitle: candidate.workTitle,
      authorDisplay: candidate.authorDisplay,
      isbn13: candidate.isbn13,
      publisher: candidate.publisher,
      publishYear: candidate.publishYear,
      pageCount: candidate.pageCount,
      language: candidate.language,
      unifiedBookNumber: candidate.unifiedBookNumber,
      score,
      bands,
      outcome,
      rejectReason,
      suppressedByAssertion: suppressed,
    });
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked;
}

// ---------------------------------------------------------------------------
// Residue blocking (§3.2: "and (for the residue) against other unlinked
// listings"; §16.6 item 11). Listing↔listing evidence rows are the veto
// input residue.ts reads: a work veto in their bands is a cannot-link
// the group check enforces. They are written by the same resolve pass,
// through the same pathb_bands comparison, as the edition evidence.
// ---------------------------------------------------------------------------

/** How many other non-reference listings one resolve scores against. */
export const RESIDUE_BLOCK_K = 10;

/** Bump whenever the listing↔listing comparison changes (bandsFor,
 * the symmetric author verdict, the candidate mapping). The sweep then
 * re-scores every pair whose newest row carries an older recipe, so a
 * veto the old comparison produced stops binding if the new one does
 * not reproduce it (§16.6 item 42). Rows written before the stamp
 * existed carry none and count as stale. */
export const LISTING_BANDS_RECIPE = "listing-bands@1";

/** Pairs one sweep re-score task handles; the next tick takes the rest. */
export const RESCORE_BATCH = 200;

/** A listing takes part in the residue blocking when it has no
 * reference link: unlinked, or a member of a residue local work (the
 * population residue.ts groups, plus the listings decision 40 mints
 * into it). Aliases: ll = listing_links, lw = local_works. */
const RESIDUE_BLOCKING_SQL = `(ll.listing_id IS NULL
   OR (ll.edition_ref_id IS NULL AND ll.work_ref_id IS NULL
       AND lw.created_from = 'residue' AND ${MEMBER_STATUS_SQL}))`;

/** One scored listing↔listing pair, from the resolving listing's side. */
export interface RankedListingCandidate {
  candidateListingId: bigint;
  title: string;
  author: string;
  score: number;
  bands: Bands;
  outcome: "proposed" | "rejected";
  rejectReason: string | null;
}

async function residueBlockingEligible(
  run: QueryRunner,
  listingId: bigint,
): Promise<boolean> {
  const rows = await run(
    `SELECT 1 AS ok
     FROM public.books b
     LEFT JOIN public.listing_links ll ON ll.listing_id = b.id
     LEFT JOIN public.local_works lw ON lw.id = ll.local_work_id
     WHERE b.id = $1 AND ${RESIDUE_BLOCKING_SQL}`,
    [listingId],
  );
  return rows.length > 0;
}

/** The columns Path B reads for a listing, on either side of a
 * comparison. Aliases: b = books, f = listing_facets. */
const LISTING_PATHB_COLUMNS = `b.id AS listing_id, b.title AS title, b.author AS author,
            b.publisher AS publisher, b.publication_year AS publication_year,
            b.page_count AS page_count, b.language AS language,
            f.isbn13 AS isbn13, f.unified_book_number AS unified_book_number`;

function listingFromRow(row: Record<string, unknown>, id: bigint): ListingForPathB {
  const int = (v: unknown): number | null => {
    const n = toNumberOrNull(v);
    return n === null ? null : Math.trunc(n);
  };
  return {
    id,
    title: String(row["title"] ?? ""),
    author: String(row["author"] ?? ""),
    publisher: toTextOrNull(row["publisher"]),
    publicationYear: int(row["publication_year"]),
    pageCount: int(row["page_count"]),
    language: toTextOrNull(row["language"]),
    isbn13: toTextOrNull(row["isbn13"]),
    unifiedBookNumber: toTextOrNull(row["unified_book_number"]),
  };
}

/** One persisted listing as Path B compares it (the sweep's resolve
 * input, and either side of a listing↔listing re-score). */
export async function loadListingForPathB(
  run: QueryRunner,
  listingId: bigint,
): Promise<ListingForPathB | null> {
  const rows = await run(
    `SELECT ${LISTING_PATHB_COLUMNS}
     FROM public.books b
     LEFT JOIN public.listing_facets f ON f.listing_id = b.id
     WHERE b.id = $1`,
    [listingId],
  );
  return rows.length === 0 ? null : listingFromRow(rows[0], listingId);
}

interface ListingCandidate {
  listingId: bigint;
  title: string;
  author: string;
  row: CandidateRow;
}

/** Other listings mapped onto CandidateRow, so bandsFor compares two
 * listings exactly as it compares a listing with an edition. The
 * band's trigram is computed on both fully normalised keys. */
async function asListingCandidates(
  run: QueryRunner,
  listing: ListingForPathB,
  others: ListingForPathB[],
): Promise<ListingCandidate[]> {
  if (others.length === 0) return [];
  const sims = await run(
    `SELECT extensions.similarity($1, t.k) AS s
     FROM unnest($2::text[]) WITH ORDINALITY AS t(k, i)
     ORDER BY t.i`,
    [normalizeForAgreement(listing.title), others.map((o) => normalizeForAgreement(o.title))],
  );
  return others.map((o, i) => ({
    listingId: o.id,
    title: o.title,
    author: o.author,
    row: {
      editionId: 0n,
      workId: 0n,
      editionTitle: o.title,
      workTitle: null,
      authorDisplay: o.author === "" ? null : o.author,
      isbn13: o.isbn13 ?? null,
      publisher: o.publisher ?? null,
      publishYear: o.publicationYear ?? null,
      language: o.language ?? null,
      pageCount: o.pageCount ?? null,
      titleTrgm: toNumberOrNull(sims[i]?.["s"]),
      unifiedBookNumber: o.unifiedBookNumber ?? null,
    },
  }));
}

/** The top-k other non-reference listings by title trigram (or an
 * identical canonical ISBN, ranked first). Residue listings rarely
 * carry a facet row (only Path A writes title_key), so the coarse
 * filter takes the better of two trigrams: the normalised key against
 * the facet key (or the lowered title), and the lowered raw title
 * against the lowered title. */
async function residueCandidateRows(
  run: QueryRunner,
  listing: ListingForPathB,
): Promise<ListingCandidate[]> {
  const titleKey = normalizeForAgreement(listing.title);
  const rows = await run(
    `SELECT ${LISTING_PATHB_COLUMNS}
     FROM public.books b
     LEFT JOIN public.listing_facets f ON f.listing_id = b.id
     LEFT JOIN public.listing_links ll ON ll.listing_id = b.id
     LEFT JOIN public.local_works lw ON lw.id = ll.local_work_id
     WHERE b.id <> $2
       AND ${RESIDUE_BLOCKING_SQL}
       AND (greatest(extensions.similarity($1, coalesce(f.title_key, lower(b.title))),
                     extensions.similarity($5, lower(b.title))) > 0.1
            OR ($3::text IS NOT NULL AND f.isbn13 = $3))
     ORDER BY ($3::text IS NOT NULL AND f.isbn13 IS NOT DISTINCT FROM $3) DESC,
              greatest(extensions.similarity($1, coalesce(f.title_key, lower(b.title))),
                       extensions.similarity($5, lower(b.title))) DESC,
              b.id ASC
     LIMIT $4`,
    [titleKey, listing.id, listing.isbn13 ?? null, RESIDUE_BLOCK_K, listing.title.toLowerCase()],
  );
  const others = rows.map((row) =>
    listingFromRow(row, toBigIntOrNull(row["listing_id"]) ?? 0n),
  );
  return asListingCandidates(run, listing, others);
}

/** Stronger first: a listing↔listing verdict keeps the better of its
 * two directions. */
const VERDICT_STRENGTH: Record<string, number> = {
  agree: 4,
  alias: 3,
  partial: 2,
  missing: 1,
  conflict: 0,
};

/**
 * The author verdict for a listing↔listing pair, made symmetric.
 * authorVerdict resolves aliases from its FIRST argument only, so one
 * direction can say 'alias' while the other says 'conflict' (an
 * author_conflict work veto). For two listings neither side is the
 * reference, so the verdict is computed both ways and the stronger one
 * wins: a veto is produced only when both directions conflict, and
 * both sides store identical bands (the cross-side dedupe holds).
 */
async function symmetricAuthorVerdict(
  run: QueryRunner,
  aAuthor: string,
  aAliases: AliasAuthor[],
  bAuthor: string,
): Promise<string> {
  const forward = authorVerdict(aAuthor, bAuthor, aAliases, await displayPinyinKey(run, bAuthor));
  const backward = authorVerdict(
    bAuthor,
    aAuthor,
    await aliasAuthorNames(run, bAuthor),
    await displayPinyinKey(run, aAuthor),
  );
  return (VERDICT_STRENGTH[backward] ?? 0) > (VERDICT_STRENGTH[forward] ?? 0)
    ? backward
    : forward;
}

/**
 * Scores one listing against other listings, WITHOUT writing. Outcomes
 * follow rankCandidates: a work veto, a work-level 'not_same' on the
 * pair (either direction) or a score below the lower threshold
 * rejects; otherwise the pair is proposed for the review band. The
 * bands carry LISTING_BANDS_RECIPE. The fitted weights are the
 * listing↔edition ones (no listing↔listing fit exists), so the score
 * only orders and gates the band; the binding part for the residue is
 * the work veto, which is model-free. Only a pair's NEWEST row binds
 * (item 42), so these fresh bands, once written, are the pair's
 * standing ones: an older stored veto no longer rejects here.
 */
async function scoreListingPairs(
  run: QueryRunner,
  listing: ListingForPathB,
  candidates: ListingCandidate[],
  model: PathBModel,
): Promise<RankedListingCandidate[]> {
  if (candidates.length === 0) return [];
  const aliases = await aliasAuthorNames(run, listing.author);
  const pairRows = await run(
    `SELECT left_id, right_id FROM public.assertions
     WHERE left_kind = 'listing' AND right_kind = 'listing'
       AND relation = 'not_same' AND level = 'work'
       AND (left_id = $1 OR right_id = $1)`,
    [listing.id],
  );
  const vetoedByAssertion = new Set<string>();
  for (const row of pairRows) {
    const l = toBigIntOrNull(row["left_id"]);
    const r = toBigIntOrNull(row["right_id"]);
    if (l === null || r === null) continue;
    vetoedByAssertion.add((l === listing.id ? r : l).toString());
  }
  const ranked: RankedListingCandidate[] = [];
  for (const c of candidates) {
    const verdict = await symmetricAuthorVerdict(run, listing.author, aliases, c.author);
    const bands: Bands = {
      ...(await bandsFor(run, listing, c.row, aliases, verdict)),
      bands_recipe: LISTING_BANDS_RECIPE,
    };
    const score = scoreBands(model.weights, bands);
    let outcome: "proposed" | "rejected" = "proposed";
    let rejectReason: string | null = null;
    if (vetoedByAssertion.has(c.listingId.toString())) {
      outcome = "rejected";
      rejectReason = "not_same_assertion";
    } else if (bands.work_veto.length > 0) {
      outcome = "rejected";
      rejectReason = `work_veto:${bands.work_veto.join(",")}`;
    } else if (score < model.lowerThreshold) {
      outcome = "rejected";
      rejectReason = "below_lower_threshold";
    }
    ranked.push({
      candidateListingId: c.listingId,
      title: c.title,
      author: c.author,
      score,
      bands,
      outcome,
      rejectReason,
    });
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked;
}

/** The resolving listing against its residue blocking candidates
 * (scoreListingPairs), WITHOUT writing. */
export async function rankResidueCandidates(
  deps: PathBDeps,
  listing: ListingForPathB,
  model: PathBModel,
): Promise<RankedListingCandidate[]> {
  if (!deps.enabled) return [];
  if (!(await residueBlockingEligible(deps.run, listing.id))) return [];
  const candidates = await residueCandidateRows(deps.run, listing);
  return scoreListingPairs(deps.run, listing, candidates, model);
}

/** Newest stored bands per pair involving the listing, keyed by the
 * other listing's id (item 42: only the newest row binds, so a fresh
 * row is skipped only when it matches THAT row). */
async function newestPairBands(
  run: QueryRunner,
  listingId: bigint,
): Promise<Map<string, Bands>> {
  const rows = await run(
    `SELECT n.listing_id, n.candidate_listing_id, n.bands
     FROM (${NEWEST_LISTING_PAIR_SQL}) n
     WHERE n.listing_id = $1 OR n.candidate_listing_id = $1`,
    [listingId],
  );
  const out = new Map<string, Bands>();
  for (const row of rows) {
    const a = toBigIntOrNull(row["listing_id"]);
    const b = toBigIntOrNull(row["candidate_listing_id"]);
    const bands = row["bands"] as Bands | null;
    if (a === null || b === null || bands === null || typeof bands !== "object") continue;
    out.set((a === listingId ? b : a).toString(), bands);
  }
  return out;
}

async function insertListingPair(
  tx: QueryRunner,
  listingId: bigint,
  pair: RankedListingCandidate,
  model: PathBModel,
): Promise<void> {
  await tx(
    `INSERT INTO public.evidence
       (listing_id, candidate_listing_id, bands, weights, total_score, model_version_id, outcome)
     VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6, $7)`,
    [
      listingId,
      pair.candidateListingId,
      pair.bands as unknown as Record<string, unknown>,
      model.weights,
      pair.score,
      model.id,
      pair.outcome,
    ],
  );
}

/**
 * One Path B resolution pass over a persisted listing: ranks, then
 * writes the evidence rows (proposed + rejected = negative lineage)
 * in one transaction with its ai_runs pair. A listing with no
 * reference link is also scored against its residue blocking
 * candidates (rankResidueCandidates), and those listing↔listing rows
 * are written in the same transaction (§16.6 item 11). A pair already rejected
 * with IDENTICAL bands is not re-proposed and not re-written
 * (§3.6: a rejected pair is never re-proposed unchanged). No link is
 * written here — links come only from assertions via re-derivation.
 */
export async function resolveListingPathB(
  deps: PathBDeps,
  listing: ListingForPathB,
): Promise<{
  status: "disabled" | "resolved";
  ranked: RankedCandidate[];
  listingRanked: RankedListingCandidate[];
}> {
  if (!deps.enabled) return { status: "disabled", ranked: [], listingRanked: [] };
  const ranked = await rankCandidates(deps, listing);
  const model = await loadPathBModel(deps.run);
  const listingRanked = await rankResidueCandidates(deps, listing, model);

  const existingRows = await deps.run(
    `SELECT candidate_edition_id, bands FROM public.evidence WHERE listing_id = $1`,
    [listing.id],
  );
  const seen = new Set<string>();
  for (const row of existingRows) {
    const bands = row["bands"] as Bands | null;
    if (bands !== null && typeof bands === "object") {
      seen.add(
        `${toBigIntOrNull(row["candidate_edition_id"]) ?? 0n}|${bandsKey(bands)}`,
      );
    }
  }
  const fresh = ranked.filter(
    (c) => !seen.has(`${c.editionId}|${bandsKey(c.bands)}`),
  );
  // A listing pair whose NEWEST row, from either side, already holds
  // identical bands is not re-written (the negative-lineage rule). A
  // match with an older row is no match: only the newest row binds
  // (item 42), so the fresh bands must supersede it.
  const newest =
    listingRanked.length > 0 ? await newestPairBands(deps.run, listing.id) : new Map<string, Bands>();
  const freshPairs = listingRanked.filter((c) => {
    const stored = newest.get(c.candidateListingId.toString());
    return stored === undefined || bandsKey(stored) !== bandsKey(c.bands);
  });
  if (fresh.length === 0 && freshPairs.length === 0) {
    return { status: "resolved", ranked, listingRanked };
  }

  await deps.begin(async (tx) => {
    const txDb: Db = { run: tx, begin: deps.begin, close: async () => {} };
    const runId = await startRun(txDb, {
      kind: "pathb_resolve",
      provider: "worker",
      listingId: listing.id,
      input: { path: "b", model: MODEL_NAME },
    });
    for (const candidate of fresh) {
      await tx(
        `INSERT INTO public.evidence
           (listing_id, candidate_edition_id, bands, weights, total_score, model_version_id, outcome)
         VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6, $7)`,
        [
          listing.id,
          candidate.editionId,
          candidate.bands as unknown as Record<string, unknown>,
          model.weights,
          candidate.score,
          model.id,
          candidate.outcome,
        ],
      );
    }
    for (const pair of freshPairs) {
      await insertListingPair(tx, listing.id, pair, model);
    }
    await finishRun(txDb, runId, {
      output: {
        proposed: fresh.filter((c) => c.outcome === "proposed").length,
        rejected: fresh.filter((c) => c.outcome === "rejected").length,
        listing_proposed: freshPairs.filter((c) => c.outcome === "proposed").length,
        listing_rejected: freshPairs.filter((c) => c.outcome === "rejected").length,
      },
    });
  });
  return { status: "resolved", ranked, listingRanked };
}

export interface RescoreSummary {
  /** Pairs read (stale ones, or every pair with `all`). */
  scanned: number;
  /** New newest rows written. */
  written: number;
}

/**
 * Re-scores stored listing↔listing pairs (§16.6 item 42, owner
 * 2026-11-28). By default it takes the pairs whose NEWEST row carries a
 * band recipe other than LISTING_BANDS_RECIPE (the sweep's
 * 'residue_rescore' task, after the comparison changed), up to `limit`.
 * With `all` it takes every pair (9B, after a reference refresh changed
 * the alias data). Each pair is scored again from its stored
 * direction, through the same scoreListingPairs as the resolve; a new
 * row is written when the bands (recipe included) differ from the
 * newest row. That row becomes the pair's binding one: a veto the
 * corrected inputs no longer produce stops binding, and one they still
 * produce keeps binding. The residue regroup (sweep step 1c) picks the
 * new rows up. A pair with a deleted side has no rows (cascade).
 */
export async function rescoreResiduePairs(
  deps: PathBDeps,
  opts: { all?: boolean; limit?: number | null; listingId?: bigint } = {},
): Promise<RescoreSummary> {
  if (!deps.enabled) return { scanned: 0, written: 0 };
  // `listingId`: every pair with this listing on either side (§16.6 item
  // 43, after the merchant edits the listing), whatever its recipe.
  const listingId = opts.listingId ?? null;
  const all = opts.all === true || listingId !== null;
  const limit = opts.limit === undefined ? (all ? null : RESCORE_BATCH) : opts.limit;
  const rows = await deps.run(
    `SELECT n.listing_id, n.candidate_listing_id, n.bands
     FROM (${NEWEST_LISTING_PAIR_SQL}) n
     WHERE ($1::boolean OR coalesce(n.bands->>'bands_recipe', '') <> $2)
       AND ($4::bigint IS NULL OR n.listing_id = $4 OR n.candidate_listing_id = $4)
     ORDER BY n.id ASC
     LIMIT $3`,
    [all, LISTING_BANDS_RECIPE, limit, listingId],
  );
  if (rows.length === 0) return { scanned: 0, written: 0 };
  const model = await loadPathBModel(deps.run);
  const fresh: { listingId: bigint; pair: RankedListingCandidate }[] = [];
  for (const row of rows) {
    const a = toBigIntOrNull(row["listing_id"]);
    const b = toBigIntOrNull(row["candidate_listing_id"]);
    const stored = row["bands"] as Bands | null;
    if (a === null || b === null) continue;
    const listing = await loadListingForPathB(deps.run, a);
    const other = await loadListingForPathB(deps.run, b);
    if (listing === null || other === null) continue;
    const candidates = await asListingCandidates(deps.run, listing, [other]);
    const [pair] = await scoreListingPairs(deps.run, listing, candidates, model);
    if (pair === undefined) continue;
    if (stored !== null && typeof stored === "object" && bandsKey(stored) === bandsKey(pair.bands)) {
      continue;
    }
    fresh.push({ listingId: a, pair });
  }
  if (fresh.length > 0) {
    await deps.begin(async (tx) => {
      const txDb: Db = { run: tx, begin: deps.begin, close: async () => {} };
      const runId = await startRun(txDb, {
        kind: "residue_rescore",
        provider: "worker",
        input: { path: "b", model: MODEL_NAME, recipe: LISTING_BANDS_RECIPE, all },
      });
      for (const f of fresh) await insertListingPair(tx, f.listingId, f.pair, model);
      await finishRun(txDb, runId, {
        output: {
          scanned: rows.length,
          written: fresh.length,
          vetoed: fresh.filter((f) => f.pair.bands.work_veto.length > 0).length,
        },
      });
    });
  }
  return { scanned: rows.length, written: fresh.length };
}

// ---------------------------------------------------------------------------
// Assertions — the ONE write path, shared by assisted entry and the
// review screen (§3.6/§3.5). Plus re-derivation with receipts.
// ---------------------------------------------------------------------------

export interface AssertionInput {
  listingId: bigint;
  /** 'listing' (§16.6 item 7): a listing↔listing assertion, the input
   * residue.ts groups from. deriveResidueGroups applies it in the same
   * transaction; deriveListingInTx never does. */
  candidateKind: "ref_work" | "ref_edition" | "local_work" | "listing";
  candidateId: bigint;
  relation: "same" | "not_same";
  level: "work" | "edition";
  assertedBy: string;
  reason?: string | null;
}

export interface DerivationSummary {
  listingId: bigint;
  linkStatus: "linked" | "unlinked" | "unchanged";
  workRefId: bigint | null;
  editionRefId: bigint | null;
  localWorkId: bigint | null;
  suppressedProposals: number;
  recoveredIsbn13: string | null;
}

interface LinkState {
  editionRefId: bigint | null;
  workRefId: bigint | null;
  localWorkId: bigint | null;
  status: string | null;
}

async function getLink(
  run: QueryRunner,
  listingId: bigint,
): Promise<LinkState | null> {
  const rows = await run(
    `SELECT edition_ref_id, work_ref_id, local_work_id, status
     FROM public.listing_links WHERE listing_id = $1`,
    [listingId],
  );
  if (rows.length === 0) return null;
  return {
    editionRefId: toBigIntOrNull(rows[0]["edition_ref_id"]),
    workRefId: toBigIntOrNull(rows[0]["work_ref_id"]),
    localWorkId: toBigIntOrNull(rows[0]["local_work_id"]),
    status: toTextOrNull(rows[0]["status"]),
  };
}

function linkStateJson(link: LinkState | null): Record<string, unknown> {
  if (link === null) return { link: null };
  return {
    edition_ref_id: link.editionRefId?.toString() ?? null,
    work_ref_id: link.workRefId?.toString() ?? null,
    local_work_id: link.localWorkId?.toString() ?? null,
    status: link.status,
  };
}

/** The right-hand kinds deriveListingInTx links a listing to. */
const DERIVED_KINDS: ReadonlySet<string> = new Set([
  "ref_edition",
  "ref_work",
  "local_work",
]);

/**
 * Re-derives one listing's link from its assertions + evidence, in
 * the caller's transaction. Rules (deterministic, receipt-logged):
 *  - the latest assertion per (kind, id) pair wins (§16.6 item 41,
 *    owner 2026-11-28): a 'same' followed by a 'not_same' on the same
 *    target counts as the 'not_same' alone, and the reverse.
 *  - the newest standing 'same' at work/edition level links the
 *    listing to that candidate (status 'confirmed'); an edition
 *    candidate resolves its work through ref_editions. A newer
 *    'not_same' naming that target's edition, work or local work
 *    overrides it, and the next older 'same' is tried.
 *  - with no standing 'same', a 'not_same' naming the current link's
 *    target unlinks.
 *  - proposed evidence naming a not_same-asserted candidate is
 *    suppressed: outcome -> 'rejected' (the proposal never returns
 *    while the assertion stands).
 *  - no assertion, no change: Path A's automatic links and the
 *    singleton-by-default resting state are left exactly as they are.
 * Every change appends an identity_events receipt carrying the
 * evidence ids, assertion ids, model version and prior state (§3.6).
 */
export async function deriveListingInTx(
  tx: QueryRunner,
  listingId: bigint,
  actor: string,
): Promise<DerivationSummary> {
  const assertionRows = await tx(
    `SELECT id, right_kind, right_id, relation, level FROM public.assertions
     WHERE left_kind = 'listing' AND left_id = $1 ORDER BY id ASC`,
    [listingId],
  );
  const assertions = assertionRows.map((row) => ({
    id: toBigIntOrNull(row["id"]) ?? 0n,
    rightKind: String(row["right_kind"] ?? ""),
    rightId: toBigIntOrNull(row["right_id"]) ?? 0n,
    relation: String(row["relation"] ?? ""),
    level: String(row["level"] ?? ""),
  }));
  const existing = await getLink(tx, listingId);

  // Latest assertion per pair wins (item 41). Rows arrive in id order,
  // so the last one written for a pair is its standing decision.
  const latestPerPair = new Map<string, (typeof assertions)[number]>();
  for (const a of assertions) latestPerPair.set(`${a.rightKind}|${a.rightId}`, a);
  const standing = assertions.filter(
    (a) => latestPerPair.get(`${a.rightKind}|${a.rightId}`) === a,
  );

  // Suppression first: it holds whether or not a link changes.
  let suppressed = 0;
  const notSame = standing.filter((a) => a.relation === "not_same");
  if (notSame.length > 0) {
    // Evidence rows name the candidate edition (candidate_work_id is
    // also honoured when present); the work is reached through the
    // edition, so work-level assertions suppress edition-named rows.
    const evidenceRows = await tx(
      `SELECT ev.id AS id, ev.candidate_edition_id AS edition_id,
              coalesce(ev.candidate_work_id, e.work_ref_id) AS work_id
       FROM public.evidence ev
       LEFT JOIN public.ref_editions e ON e.id = ev.candidate_edition_id
       WHERE ev.listing_id = $1 AND ev.outcome = 'proposed'`,
      [listingId],
    );
    for (const row of evidenceRows) {
      const editionId = toBigIntOrNull(row["edition_id"]);
      const workId = toBigIntOrNull(row["work_id"]);
      const hit = notSame.some(
        (a) =>
          (a.rightKind === "ref_edition" && a.rightId === editionId) ||
          (a.rightKind === "ref_work" && a.rightId === workId),
      );
      if (hit) {
        await tx(
          `UPDATE public.evidence SET outcome = 'rejected' WHERE id = $1`,
          [toBigIntOrNull(row["id"]) ?? 0n],
        );
        suppressed += 1;
      }
    }
  }

  // Only the three kinds this function derives from (§16.6 item 6). A
  // listing↔listing 'same' belongs to residue.ts's group derivation;
  // left in this list, a later one would become `chosen`, match no
  // branch below, and shadow an earlier ref-work 'same'.
  const same = standing.filter(
    (a) => a.relation === "same" && DERIVED_KINDS.has(a.rightKind),
  );
  let target: LinkState | null = existing;
  let recoveredIsbn13: string | null = null;

  // Decision 40 (ref-linked half): once a routed listing↔listing 'same'
  // has moved this listing onto a residue local work, an OLDER
  // ref/local 'same' must not pull it back. The residue owns the link
  // while the newest 'same' of any kind is listing-kind and the listing
  // sits on a residue local work. A listing-kind 'same' on a listing
  // that is not residue was ignored by the residue derivation, so there
  // the older ref 'same' still governs (item 6, unchanged).
  const allSame = assertions.filter((a) => a.relation === "same");
  const newestSame = allSame.length > 0 ? allSame[allSame.length - 1] : null;
  let residueOwned = false;
  if (
    newestSame !== null &&
    newestSame.rightKind === "listing" &&
    existing !== null &&
    existing.localWorkId !== null &&
    existing.editionRefId === null &&
    existing.workRefId === null
  ) {
    const rows = await tx(
      `SELECT created_from FROM public.local_works WHERE id = $1`,
      [existing.localWorkId],
    );
    residueOwned = toTextOrNull(rows[0]?.["created_from"]) === "residue";
  }

  // A newer standing not_same naming a candidate target's edition,
  // work or local work overrides that 'same' (item 41: e.g. 'same'
  // edition 11, then 'not_same' its work 21).
  const overriddenAfter = (cand: LinkState, after: bigint): boolean =>
    notSame.some(
      (a) =>
        a.id > after &&
        ((a.rightKind === "ref_work" && a.rightId === cand.workRefId) ||
          (a.rightKind === "ref_edition" && a.rightId === cand.editionRefId) ||
          (a.rightKind === "local_work" && a.rightId === cand.localWorkId)),
    );

  if (same.length > 0 && !residueOwned) {
    for (let i = same.length - 1; i >= 0; i -= 1) {
      const chosen = same[i];
      let cand: LinkState | null = null;
      let candIsbn: string | null = null;
      if (chosen.rightKind === "ref_edition") {
        const rows = await tx(
          `SELECT work_ref_id, isbn13 FROM public.ref_editions WHERE id = $1`,
          [chosen.rightId],
        );
        const workId = toBigIntOrNull(rows[0]?.["work_ref_id"]);
        if (workId !== null) {
          cand = {
            editionRefId: chosen.rightId,
            workRefId: workId,
            localWorkId: null,
            status: "confirmed",
          };
          candIsbn = toTextOrNull(rows[0]?.["isbn13"]);
        }
      } else if (chosen.rightKind === "ref_work") {
        cand = {
          editionRefId: null,
          workRefId: chosen.rightId,
          localWorkId: null,
          status: "confirmed",
        };
      } else if (chosen.rightKind === "local_work") {
        cand = {
          editionRefId: null,
          workRefId: null,
          localWorkId: chosen.rightId,
          status: "confirmed",
        };
      }
      // An unresolvable newest 'same' changes nothing, as before.
      if (cand === null) break;
      if (overriddenAfter(cand, chosen.id)) continue;
      target = cand;
      if (chosen.rightKind === "ref_work") {
        const rows = await tx(
          `SELECT isbn13 FROM public.ref_editions WHERE work_ref_id = $1 AND isbn13 IS NOT NULL ORDER BY id ASC LIMIT 1`,
          [chosen.rightId],
        );
        candIsbn = toTextOrNull(rows[0]?.["isbn13"]);
      }
      recoveredIsbn13 = candIsbn;
      break;
    }
  }

  // A not_same assertion against the CURRENT target unlinks, unless a
  // same assertion (above) just re-established a different target.
  // While the residue owns the link, only a not_same NEWER than the
  // listing-kind 'same' that placed the listing there unlinks: an
  // older one is superseded by that 'same', as in overriddenAfter.
  if (target !== null && existing !== null && target === existing) {
    const hit = notSame.some(
      (a) =>
        (!residueOwned || (newestSame !== null && a.id > newestSame.id)) &&
        ((a.rightKind === "ref_work" && a.rightId === existing.workRefId) ||
          (a.rightKind === "ref_edition" &&
            a.rightId === existing.editionRefId) ||
          (a.rightKind === "local_work" && a.rightId === existing.localWorkId)),
    );
    if (hit) target = null;
  }

  const changed =
    (target === null) !== (existing === null) ||
    (target !== null &&
      existing !== null &&
      (target.editionRefId !== existing.editionRefId ||
        target.workRefId !== existing.workRefId ||
        target.localWorkId !== existing.localWorkId));

  if (!changed) {
    return {
      listingId,
      linkStatus: "unchanged",
      workRefId: existing?.workRefId ?? null,
      editionRefId: existing?.editionRefId ?? null,
      localWorkId: existing?.localWorkId ?? null,
      suppressedProposals: suppressed,
      recoveredIsbn13,
    };
  }

  const evidenceRows = await tx(
    `SELECT id FROM public.evidence WHERE listing_id = $1 ORDER BY id ASC`,
    [listingId],
  );
  const evidenceIds = evidenceRows.map(
    (row) => toBigIntOrNull(row["id"]) ?? 0n,
  );
  const modelRows = await tx(
    `SELECT id FROM public.model_versions WHERE name = $1`,
    [MODEL_NAME],
  );
  const modelId = toBigIntOrNull(modelRows[0]?.["id"]);

  if (target === null) {
    await tx(`DELETE FROM public.listing_links WHERE listing_id = $1`, [
      listingId,
    ]);
  } else {
    // Ensure a works projection row exists for a ref-work target
    // (seeded for the slice; this covers works linked outside it).
    // author_display stays NULL here, deliberately: the seed loader
    // (scripts/seed/load_slice.py) fills it from the Open Library
    // author_keys carried in the source dump, but the reference
    // schema stores NO work→author linkage (ref_works and
    // ref_editions have no author column or join table), so at
    // derivation time there is no reference author data to copy —
    // the listing's merchant-typed author would be a fabrication,
    // not the reference author. Rows the loader seeded already carry
    // author_display and are untouched (ON CONFLICT DO NOTHING).
    if (target.workRefId !== null) {
      await tx(
        `INSERT INTO public.works (work_ref_id, local_work_id, title, author_display)
         SELECT w.id, NULL, w.title, NULL FROM public.ref_works w WHERE w.id = $1
         ON CONFLICT (work_ref_id) DO NOTHING`,
        [target.workRefId],
      );
    }
    await tx(
      `INSERT INTO public.listing_links
         (listing_id, edition_ref_id, work_ref_id, local_work_id, status)
       VALUES ($1, $2, $3, $4, 'confirmed')
       ON CONFLICT (listing_id) DO UPDATE SET
         edition_ref_id = EXCLUDED.edition_ref_id,
         work_ref_id = EXCLUDED.work_ref_id,
         local_work_id = EXCLUDED.local_work_id,
         status = 'confirmed',
         updated_at = now()`,
      [listingId, target.editionRefId, target.workRefId, target.localWorkId],
    );
  }
  await appendIdentityEvent(tx, {
    listingId,
    eventType: target === null ? "unlink" : existing === null ? "link" : "relink",
    actor,
    fromState: linkStateJson(existing),
    toState: linkStateJson(target),
    evidenceIds,
    manifest: {
      path: "b",
      assertion_ids: assertions.map((a) => a.id.toString()),
      suppressed_proposals: suppressed,
    },
    modelVersionId: modelId,
  });
  return {
    listingId,
    linkStatus: target === null ? "unlinked" : "linked",
    workRefId: target?.workRefId ?? null,
    editionRefId: target?.editionRefId ?? null,
    localWorkId: target?.localWorkId ?? null,
    suppressedProposals: suppressed,
    recoveredIsbn13,
  };
}

/** Standalone re-derivation (its own transaction + ai_runs pair). */
export async function rederiveListing(
  deps: PathBDeps,
  listingId: bigint,
  actor = "rederive",
): Promise<DerivationSummary> {
  let summary: DerivationSummary | null = null;
  await deps.begin(async (tx) => {
    const txDb: Db = { run: tx, begin: deps.begin, close: async () => {} };
    const runId = await startRun(txDb, {
      kind: "derive_listing_links",
      provider: "worker",
      listingId,
      input: { path: "b", actor },
    });
    const derived = await deriveListingInTx(tx, listingId, actor);
    summary = derived;
    await finishRun(txDb, runId, {
      output: {
        link_status: derived.linkStatus,
        suppressed_proposals: derived.suppressedProposals,
      },
    });
  });
  if (summary === null) throw new Error("rederiveListing: no summary");
  return summary;
}

/** What assertIdentity returns: the listing's derived link afterwards,
 * the assertion written, and, when the residue derivation ran in the
 * same transaction, its summary (refused merges included). */
export type AssertionResult = DerivationSummary & {
  assertionId: bigint;
  residue: ResidueSummary | null;
  /** Set when a 'same' on a local work was written as a
   * listing↔listing assertion against a member of that local work. */
  routedVia: { localWorkId: bigint; memberListingId: bigint } | null;
  /** Set when decision 40 minted a singleton residue local work for an
   * unlinked or ref-linked asserting listing before the routed
   * derivation ran (and the mint stood). */
  mintedLocalWorkId: bigint | null;
  /** Set when a ref-linked listing's routed 'same' was refused by the
   * group check: the routed transaction rolled back, the listing keeps
   * its reference link, and only the listing↔listing assertion was
   * written. The refusal names that persisted assertion. */
  refLinkKept: RefusedMerge | null;
};

/** Thrown inside the routed transaction to roll it back when the
 * residue derivation would not apply the translated assertion. */
class NotResidueRoutable extends Error {}

/** Thrown inside the routed transaction to roll it back when a
 * ref-linked listing's merge was refused: the reference link stays. */
class RefLinkRefused extends Error {
  constructor(
    readonly refusal: RefusedMerge,
    readonly attemptAssertionId: bigint,
    readonly member: bigint,
    readonly reason: string,
  ) {
    super("decision 40: ref-linked merge refused");
  }
}

/** Runs deriveResidueGroups inside the caller's transaction: its
 * `begin` reuses `tx` instead of opening a second transaction. */
function residueInTx(tx: QueryRunner): Promise<ResidueSummary> {
  return deriveResidueGroups({ run: tx, begin: async (fn) => fn(tx) });
}

/** The lowest-id OTHER residue member of a residue local work, or null.
 * Same population shape as residue.ts's readInputs: a "local alone"
 * link with a membership status on a local work created_from
 * 'residue'. */
async function residueMemberOf(
  tx: QueryRunner,
  localWorkId: bigint,
  exceptListingId: bigint,
): Promise<bigint | null> {
  const rows = await tx(
    `SELECT ll.listing_id AS listing_id
     FROM public.listing_links ll
     JOIN public.local_works lw ON lw.id = ll.local_work_id
     WHERE ll.local_work_id = $1 AND ll.listing_id <> $2
       AND ll.edition_ref_id IS NULL AND ll.work_ref_id IS NULL
       AND ${MEMBER_STATUS_SQL}
       AND lw.created_from = 'residue'
     ORDER BY ll.listing_id ASC
     LIMIT 1`,
    [localWorkId, exceptListingId],
  );
  return toBigIntOrNull(rows[0]?.["listing_id"]);
}

/** Decision 40's unlinked half: a listing with no link target at all. */
function isUnlinked(link: LinkState | null): boolean {
  return (
    link === null ||
    // A stored row with all three target ids NULL cannot exist:
    // listing_links_one_target_shape (migration 20261111130200)
    // requires exactly one target shape. Dead defense, kept harmless.
    (link.editionRefId === null &&
      link.workRefId === null &&
      link.localWorkId === null)
  );
}

/** Decision 40's ref-linked half: a listing linked to a reference
 * edition or work (any status) and not to a local work. A listing
 * already on a local work keeps the direct path. */
function isRefLinked(link: LinkState | null): boolean {
  return (
    link !== null &&
    link.localWorkId === null &&
    (link.editionRefId !== null || link.workRefId !== null)
  );
}

/** Mints the singleton residue local work decision 40 routes an
 * unlinked or ref-linked listing through. The link is 'automatic': the singleton is
 * system scaffolding, while the human judgement remains the assertion
 * itself. The works projection mirrors residue.ts's new-host write. */
async function mintResidueSingleton(
  tx: QueryRunner,
  listingId: bigint,
  before: LinkState | null,
): Promise<bigint> {
  const bookRows = await tx(
    `SELECT title, author FROM public.books WHERE id = $1`,
    [listingId],
  );
  if (bookRows.length === 0) {
    throw new Error(`assertIdentity: listing ${listingId} does not exist`);
  }
  const title = toTextOrNull(bookRows[0]["title"]);
  const author = toTextOrNull(bookRows[0]["author"]);
  const rows = await tx(
    `INSERT INTO public.local_works (title, created_from)
     VALUES ($1, 'residue') RETURNING id`,
    [title],
  );
  const localWorkId = toBigIntOrNull(rows[0]?.["id"]);
  if (localWorkId === null) {
    throw new Error("assertIdentity: local_works insert returned no id");
  }
  await tx(
    `INSERT INTO public.works (work_ref_id, local_work_id, title, author_display)
     VALUES (NULL, $1, $2, $3)
     ON CONFLICT (local_work_id) DO NOTHING`,
    [localWorkId, title ?? "", author],
  );
  const linkRows = await tx(
    `INSERT INTO public.listing_links
       (listing_id, edition_ref_id, work_ref_id, local_work_id, status)
     VALUES ($1, $2, $3, $4, 'automatic')
     ON CONFLICT (listing_id) DO UPDATE SET
       edition_ref_id = EXCLUDED.edition_ref_id,
       work_ref_id = EXCLUDED.work_ref_id,
       local_work_id = EXCLUDED.local_work_id,
       status = 'automatic',
       updated_at = now()
     WHERE public.listing_links.edition_ref_id IS NOT DISTINCT FROM $5
       AND public.listing_links.work_ref_id IS NOT DISTINCT FROM $6
       AND public.listing_links.local_work_id IS NULL
     RETURNING listing_id`,
    // The guard is the link read before the mint: an unlinked row (or
    // none) for the unlinked half, the same reference target for the
    // ref-linked half. A link that moved underneath is not routed.
    [listingId, null, null, localWorkId, before?.editionRefId ?? null, before?.workRefId ?? null],
  );
  if (linkRows.length !== 1) throw new NotResidueRoutable();
  return localWorkId;
}

/** The one INSERT INTO assertions (left side is always the listing). */
async function insertAssertion(
  tx: QueryRunner,
  input: AssertionInput,
  right: { kind: string; id: bigint; reason: string | null },
): Promise<bigint> {
  const rows = await tx(
    `INSERT INTO public.assertions
       (left_kind, left_id, right_kind, right_id, relation, level, asserted_by, reason)
     VALUES ('listing', $1, $2, $3, $4, $5, $6, $7)
     RETURNING id`,
    [
      input.listingId,
      right.kind,
      right.id,
      input.relation,
      input.level,
      input.assertedBy,
      right.reason,
    ],
  );
  return toBigIntOrNull(rows[0]?.["id"]) ?? 0n;
}

/** The summary for an assertion that only the residue derivation acts
 * on: the listing's link before and after. */
function residueSummaryFor(
  listingId: bigint,
  before: LinkState | null,
  after: LinkState | null,
): DerivationSummary {
  const moved =
    (before === null) !== (after === null) ||
    (before !== null &&
      after !== null &&
      (before.localWorkId !== after.localWorkId ||
        before.workRefId !== after.workRefId ||
        before.editionRefId !== after.editionRefId));
  return {
    listingId,
    linkStatus: !moved ? "unchanged" : after === null ? "unlinked" : "linked",
    workRefId: after?.workRefId ?? null,
    editionRefId: after?.editionRefId ?? null,
    localWorkId: after?.localWorkId ?? null,
    suppressedProposals: 0,
    recoveredIsbn13: null,
  };
}

/**
 * A residue listing's 'same' on a local work L, routed through the
 * group check (§3.2 rule 5; §16.6 item 7). It is written as a
 * listing↔listing 'same' against L's lowest-id other residue member (a
 * stable id, chosen at write time), then deriveResidueGroups runs in
 * the same transaction, so the listing moves only if no cannot-link
 * pair spans the two groups. Decision 40 extends the same route to an
 * unlinked or ref-linked asserting listing: it is first minted a
 * singleton residue local work ('automatic', replacing a reference
 * link), so it is in the derivation's population before the pair is
 * judged. A refused ref-linked listing rolls back to its reference
 * link (keepRefLink); a refused unlinked one stays on its singleton. Returns null when it cannot be routed: L
 * has no other residue member, or the derivation would ignore the pair
 * because an endpoint is not residue or is pinned. In that case the
 * routed transaction has rolled back (mint included) and the caller
 * takes the direct path, which is where pinned and non-residue links
 * already live.
 */
async function assertLocalWorkViaResidue(
  deps: PathBDeps,
  input: AssertionInput,
): Promise<AssertionResult | null> {
  try {
    return await deps.begin(async (tx) => {
      const member = await residueMemberOf(tx, input.candidateId, input.listingId);
      if (member === null) return null;
      const before = await getLink(tx, input.listingId);
      const refLinked = isRefLinked(before);
      const mintedLocalWorkId =
        isUnlinked(before) || refLinked
          ? await mintResidueSingleton(tx, input.listingId, before)
          : null;
      const note = `[local_work ${input.candidateId} via listing ${member}]`;
      const given = input.reason ?? "";
      const reason = given === "" ? note : `${given} ${note}`;
      const assertionId = await insertAssertion(tx, input, {
        kind: "listing",
        id: member,
        reason,
      });
      const residue = await residueInTx(tx);
      if (
        residue.ignored.some(
          (i) => i.id === assertionId && i.reason === "endpoint_not_residue",
        )
      ) {
        throw new NotResidueRoutable();
      }
      if (mintedLocalWorkId !== null) {
        const refusal = residue.refused.find((r) =>
          r.assertionIds.includes(assertionId),
        );
        const refused = refusal !== undefined;
        // Ref-linked and refused: roll the mint back so the listing
        // keeps its reference link (the caller writes the assertion).
        if (refusal !== undefined && refLinked) {
          throw new RefLinkRefused(refusal, assertionId, member, reason);
        }
        await appendIdentityEvent(tx, {
          listingId: input.listingId,
          localWorkId: mintedLocalWorkId,
          eventType: refLinked ? "relink" : "link",
          actor: input.assertedBy,
          fromState: linkStateJson(before),
          toState: {
            edition_ref_id: null,
            work_ref_id: null,
            local_work_id: mintedLocalWorkId.toString(),
            status: "automatic",
          },
          manifest: {
            path: "c",
            decision: "40",
            scope: refLinked ? "ref_linked" : "unlinked",
            minted_local_work_id: mintedLocalWorkId.toString(),
            target_local_work_id: input.candidateId.toString(),
            member_listing_id: member.toString(),
            assertion_id: assertionId.toString(),
            routing_outcome: refused ? "refused" : "applied",
          },
        });
      }
      const after = await getLink(tx, input.listingId);
      return {
        ...residueSummaryFor(input.listingId, before, after),
        assertionId,
        residue,
        routedVia: { localWorkId: input.candidateId, memberListingId: member },
        mintedLocalWorkId,
        refLinkKept: null,
      };
    });
  } catch (err) {
    if (err instanceof NotResidueRoutable) return null;
    if (err instanceof RefLinkRefused) return keepRefLink(deps, input, err);
    throw err;
  }
}

/**
 * Decision 40, ref-linked and refused: the routed transaction rolled
 * back (mint included), so the listing keeps its reference link. The
 * human judgement is still recorded: the same listing↔listing 'same'
 * is written on its own. The residue derivation ignores it while the
 * listing is not residue (endpoint_not_residue), and deriveListingInTx
 * never acts on a listing-kind row, so it moves nothing. No receipt:
 * the link did not change, and identity_events has no event type for
 * a refusal.
 */
async function keepRefLink(
  deps: PathBDeps,
  input: AssertionInput,
  refused: RefLinkRefused,
): Promise<AssertionResult> {
  return deps.begin(async (tx) => {
    const before = await getLink(tx, input.listingId);
    const assertionId = await insertAssertion(tx, input, {
      kind: "listing",
      id: refused.member,
      reason: refused.reason,
    });
    return {
      ...residueSummaryFor(input.listingId, before, before),
      assertionId,
      residue: null,
      routedVia: { localWorkId: input.candidateId, memberListingId: refused.member },
      mintedLocalWorkId: null,
      refLinkKept: {
        ...refused.refusal,
        assertionIds: refused.refusal.assertionIds.map((id) =>
          id === refused.attemptAssertionId ? assertionId : id,
        ),
      },
    };
  });
}

/**
 * One listing↔listing assertion in the caller's transaction, with the
 * residue derivation run after it. With `mint`, each UNLINKED endpoint
 * of a 'same' is first minted decision 40's singleton (item 38); a mint
 * that would leave the pair ignored throws NotResidueRoutable so the
 * caller can roll back and record the assertion alone. A work-level 'not_same'
 * rejects the pair's proposed listing evidence (bands untouched).
 */
async function listingAssertionInTx(
  tx: QueryRunner,
  input: AssertionInput,
  mint: boolean,
): Promise<AssertionResult> {
  const before = await getLink(tx, input.listingId);
  // Item 38: a listing↔listing 'same' between listings that are
  // not yet in the residue would be ignored (endpoint_not_residue),
  // so the review band's confirm would do nothing. Decision 40's
  // automatic mint is applied to each UNLINKED endpoint first; a
  // ref-linked endpoint is left alone and the pair is reported
  // ignored, as before.
  const minted: { listingId: bigint; localWorkId: bigint; before: LinkState | null }[] = [];
  if (mint) {
    for (const id of [input.listingId, input.candidateId]) {
      const link = id === input.listingId ? before : await getLink(tx, id);
      if (isUnlinked(link)) {
        minted.push({
          listingId: id,
          localWorkId: await mintResidueSingleton(tx, id, link),
          before: link,
        });
      }
    }
  }
  const assertionId = await insertAssertion(tx, input, {
    kind: "listing",
    id: input.candidateId,
    reason: input.reason ?? null,
  });
  if (input.relation === "not_same" && input.level === "work") {
    // Two editions can still be one book (residue.ts ignores an
    // edition-level 'not_same' too), so only a work-level one counts.
    // Suppression, as deriveListingInTx does for ref kinds: the
    // pair's proposed listing↔listing evidence (either direction)
    // leaves the review band. Bands are untouched, so any work
    // veto in them still binds the residue.
    await tx(
      `UPDATE public.evidence SET outcome = 'rejected'
       WHERE outcome = 'proposed'
         AND ((listing_id = $1 AND candidate_listing_id = $2)
           OR (listing_id = $2 AND candidate_listing_id = $1))`,
      [input.listingId, input.candidateId],
    );
  }
  const residue = await residueInTx(tx);
  // A pinned or ref-linked endpoint makes the pair ignored: then
  // the mint would only strand a singleton, so roll it back and
  // let the caller record the assertion alone.
  if (
    minted.length > 0 &&
    residue.ignored.some(
      (i) => i.id === assertionId && i.reason === "endpoint_not_residue",
    )
  ) {
    throw new NotResidueRoutable();
  }
  const refused = residue.refused.some((r) => r.assertionIds.includes(assertionId));
  for (const m of minted) {
    await appendIdentityEvent(tx, {
      listingId: m.listingId,
      localWorkId: m.localWorkId,
      eventType: "link",
      actor: input.assertedBy,
      fromState: linkStateJson(m.before),
      toState: {
        edition_ref_id: null,
        work_ref_id: null,
        local_work_id: m.localWorkId.toString(),
        status: "automatic",
      },
      manifest: {
        path: "c",
        decision: "40",
        scope: "unlinked",
        via: "listing_same",
        minted_local_work_id: m.localWorkId.toString(),
        assertion_id: assertionId.toString(),
        routing_outcome: refused ? "refused" : "applied",
      },
    });
  }
  const after = await getLink(tx, input.listingId);
  return {
    ...residueSummaryFor(input.listingId, before, after),
    assertionId,
    residue,
    routedVia: null,
    mintedLocalWorkId:
      minted.find((m) => m.listingId === input.listingId)?.localWorkId ?? null,
    refLinkKept: null,
  };
}

/**
 * THE assertions write path — one implementation used by both the
 * assisted-entry flow and the review screen. Writes the assertion,
 * re-derives the listing's link in the same transaction (receipt
 * included), and — for a 'same' assertion on an edition/work —
 * recovers an omitted ISBN into the listing's CANONICAL FACET only:
 * listing_facets.isbn13 is set; books.isbn (the stored ISBN and the
 * (store_id, isbn) upsert key) is never touched.
 *
 * Residue (§16.6 item 7): a 'listing' candidate writes a listing↔listing
 * assertion and re-derives the residue groups in the same transaction
 * (a 'same' first mints any unlinked endpoint a singleton, item 38; a
 * 'not_same' rejects the pair's proposed listing evidence).
 * A residue listing's 'same' on a local work is routed the same way
 * (assertLocalWorkViaResidue), so it passes the group check instead of
 * moving the listing pairwise. Decision 40 routes an unlinked or
 * ref-linked listing the same way after minting it a singleton residue
 * local work; a refused ref-linked listing keeps its reference link.
 */
export async function assertIdentity(
  deps: PathBDeps,
  input: AssertionInput,
): Promise<AssertionResult> {
  if (input.candidateKind === "listing") {
    if (input.candidateId === input.listingId) {
      throw new Error("assertIdentity: a listing cannot be asserted against itself");
    }
    // A 'same' first tries the minting route (item 38); if the mint
    // cannot stand (the link moved under its guard, or the pair would
    // be ignored), that transaction rolls back and the assertion is
    // recorded alone, exactly as before item 38.
    if (input.relation === "same") {
      try {
        return await deps.begin((tx) => listingAssertionInTx(tx, input, true));
      } catch (err) {
        if (!(err instanceof NotResidueRoutable)) throw err;
      }
    }
    return deps.begin((tx) => listingAssertionInTx(tx, input, false));
  }
  if (input.candidateKind === "local_work" && input.relation === "same") {
    const routed = await assertLocalWorkViaResidue(deps, input);
    if (routed !== null) return routed;
  }

  let assertionId = 0n;
  // Holder object: a plain `let` assigned inside the transaction
  // callback defeats TS control-flow narrowing at the return site.
  const holder: { summary: DerivationSummary | null } = { summary: null };
  await deps.begin(async (tx) => {
    assertionId = await insertAssertion(tx, input, {
      kind: input.candidateKind,
      id: input.candidateId,
      reason: input.reason ?? null,
    });
    const derived = await deriveListingInTx(tx, input.listingId, input.assertedBy);
    holder.summary = derived;
    if (
      input.relation === "same" &&
      derived.recoveredIsbn13 !== null &&
      derived.recoveredIsbn13 !== ""
    ) {
      // Omitted-ISBN recovery, facet only (see header). The facet row
      // may not exist yet for a Path B listing — create it minimally.
      await tx(
        `INSERT INTO public.listing_facets (listing_id, isbn13)
         VALUES ($1, $2)
         ON CONFLICT (listing_id) DO UPDATE SET isbn13 = EXCLUDED.isbn13, updated_at = now()`,
        [input.listingId, derived.recoveredIsbn13],
      );
    }
  });
  const result: DerivationSummary | null = holder.summary;
  if (result === null) throw new Error("assertIdentity: no summary");
  return {
    listingId: result.listingId,
    linkStatus: result.linkStatus,
    workRefId: result.workRefId,
    editionRefId: result.editionRefId,
    localWorkId: result.localWorkId,
    suppressedProposals: result.suppressedProposals,
    recoveredIsbn13: result.recoveredIsbn13,
    assertionId,
    residue: null,
    routedVia: null,
    mintedLocalWorkId: null,
    refLinkKept: null,
  };
}

/** The review band: proposed evidence, best score first, with bands.
 * Only the newest row of a pair is shown: an edit or a reference
 * refresh re-scores a pair by adding a row, and the older one stays as
 * history. Path A rows (no model version) and Path B rows are separate
 * series, so a lying-ISBN rejection does not hide a scored proposal.
 * A pair a person has answered is not asked again: the answer is the
 * assertion, and evidence keeps its 'proposed' outcome after a 'same'
 * (only a 'not_same' rejects it), so the outcome alone cannot say so.
 * Two listings already on one book (A = B and B = C settle A and C)
 * need no answer either, nor does a listing already linked to the book
 * suggested for it. The band asks about the book, so "a different
 * edition" between two listings leaves the question open, as it does in
 * residue.ts. */
export interface ReviewProposal {
  evidenceId: bigint;
  listingId: bigint;
  listingTitle: string;
  listingAuthor: string;
  editionId: bigint | null;
  workId: bigint | null;
  workTitle: string | null;
  score: number | null;
  bands: Bands | null;
  createdAt: string | null;
  /** Set for listing↔listing residue evidence (§16.6 item 11). */
  candidateListingId: bigint | null;
  candidateListingTitle: string | null;
  candidateListingAuthor: string | null;
}

export async function listReviewBand(
  run: QueryRunner,
  limit = 50,
): Promise<ReviewProposal[]> {
  const rows = await run(
    `SELECT ev.id AS evidence_id, ev.listing_id AS listing_id,
            b.title AS listing_title, b.author AS listing_author,
            ev.candidate_edition_id AS edition_id,
            e.work_ref_id AS work_id, w.title AS work_title,
            ev.total_score AS total_score, ev.bands AS bands,
            ev.created_at AS created_at,
            ev.candidate_listing_id AS candidate_listing_id,
            cb.title AS candidate_listing_title, cb.author AS candidate_listing_author
     FROM public.evidence ev
     JOIN public.books b ON b.id = ev.listing_id
     LEFT JOIN public.ref_editions e ON e.id = ev.candidate_edition_id
     LEFT JOIN public.ref_works w ON w.id = e.work_ref_id
     LEFT JOIN public.books cb ON cb.id = ev.candidate_listing_id
     WHERE ev.outcome = 'proposed'
       AND NOT EXISTS (
         SELECT 1 FROM public.evidence newer
         WHERE newer.listing_id = ev.listing_id
           AND newer.candidate_edition_id = ev.candidate_edition_id
           AND (newer.model_version_id IS NULL) = (ev.model_version_id IS NULL)
           AND newer.id > ev.id)
       AND (ev.candidate_listing_id IS NULL
            OR ev.id IN (SELECT n.id FROM (${NEWEST_LISTING_PAIR_SQL}) n))
       AND NOT EXISTS (
         SELECT 1 FROM public.assertions a
         WHERE a.left_kind = 'listing'
           AND ((a.left_id = ev.listing_id
                 AND ((a.right_kind = 'ref_work' AND a.right_id = e.work_ref_id)
                   OR (a.right_kind = 'ref_edition' AND a.right_id = ev.candidate_edition_id)
                   OR (a.right_kind = 'listing' AND a.right_id = ev.candidate_listing_id
                       AND (a.relation = 'same' OR a.level = 'work'))))
             OR (a.left_id = ev.candidate_listing_id
                 AND a.right_kind = 'listing' AND a.right_id = ev.listing_id
                 AND (a.relation = 'same' OR a.level = 'work'))))
       AND NOT EXISTS (
         SELECT 1 FROM public.listing_links x
         WHERE x.listing_id = ev.listing_id
           AND x.work_ref_id = e.work_ref_id
           AND x.status IN ('automatic', 'confirmed'))
       AND NOT EXISTS (
         SELECT 1 FROM public.listing_links x
         JOIN public.listing_links y
           ON y.work_ref_id = x.work_ref_id OR y.local_work_id = x.local_work_id
         WHERE x.listing_id = ev.listing_id
           AND y.listing_id = ev.candidate_listing_id
           AND x.status IN ('automatic', 'confirmed')
           AND y.status IN ('automatic', 'confirmed'))
     ORDER BY ev.total_score DESC NULLS LAST, ev.id ASC
     LIMIT $1`,
    [limit],
  );
  return rows.map((row) => ({
    evidenceId: toBigIntOrNull(row["evidence_id"]) ?? 0n,
    listingId: toBigIntOrNull(row["listing_id"]) ?? 0n,
    listingTitle: String(row["listing_title"] ?? ""),
    listingAuthor: String(row["listing_author"] ?? ""),
    editionId: toBigIntOrNull(row["edition_id"]),
    workId: toBigIntOrNull(row["work_id"]),
    workTitle: toTextOrNull(row["work_title"]),
    score: toNumberOrNull(row["total_score"]),
    bands:
      row["bands"] !== null && typeof row["bands"] === "object"
        ? (row["bands"] as Bands)
        : null,
    createdAt:
      row["created_at"] instanceof Date
        ? (row["created_at"] as Date).toISOString()
        : toTextOrNull(row["created_at"]),
    candidateListingId: toBigIntOrNull(row["candidate_listing_id"]),
    candidateListingTitle: toTextOrNull(row["candidate_listing_title"]),
    candidateListingAuthor: toTextOrNull(row["candidate_listing_author"]),
  }));
}
