// OpenCC traditional→simplified conversion for the TS serving path
// (plan §3.7, PR 7). This is the TS counterpart of the Python
// fitting path's facets.normalize_text (NFKC + OpenCC "t2s"): every
// comparison-facing string in Path B is simplified BEFORE trigram
// similarity, facet extraction, or author comparison, on BOTH sides
// of the fit/serve pair, so the two implementations cannot drift
// apart on traditional characters — the PR 5 sanctioned divergence
// (修訂版/增訂版 and friends) closes here.
//
// The converter configuration is from:"t" (generic traditional, the
// analogue of OpenCC's t2s) to:"cn". Verified against the Python
// OpenCC output on the PR 7 probe set (16 traditional strings incl.
// 紅樓夢, 修訂版, 增訂版, 錢鍾書): byte-identical results; the probe
// expectations are pinned as tests in pathb.test.ts /
// agreement.test.ts, produced by running facets.py first.

import * as OpenCC from "opencc-js";

// Built on FIRST CALL, not at module load (plan §16.4 item 10, §16.6
// item 10, risk 6). Building the converter walks the opencc-js
// dictionaries into lookup tries, which is the expensive part. At
// module scope that cost landed on every isolate start, including
// requests that never compare a string (auth, cart, static assets).
// The configuration is unchanged, so outputs are unchanged.
type Convert = (text: string) => string;
let converter: Convert | null = null;
let builds = 0;

function getConverter(): Convert {
  if (converter === null) {
    converter = OpenCC.Converter({ from: "t", to: "cn" });
    builds += 1;
  }
  return converter;
}

/** How many times the converter has been built in this isolate: 0
 * before the first conversion, 1 after. For the laziness test. */
export function converterBuildCount(): number {
  return builds;
}

/** Traditional→simplified conversion (no NFKC/case handling here —
 * callers compose it exactly as facets.normalize_text does:
 * NFKC first, then OpenCC, then case-folding). */
export function toSimplified(text: string): string {
  return getConverter()(text);
}

/** NFKC + OpenCC, the shared first two steps of every comparison
 * normalisation in this codebase (facets.normalize_text's order). */
export function normalizeScript(text: string): string {
  return toSimplified(text.normalize("NFKC"));
}
