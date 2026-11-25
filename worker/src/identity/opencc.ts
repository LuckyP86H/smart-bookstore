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

const converter = OpenCC.Converter({ from: "t", to: "cn" });

/** Traditional→simplified conversion (no NFKC/case handling here —
 * callers compose it exactly as facets.normalize_text does:
 * NFKC first, then OpenCC, then case-folding). */
export function toSimplified(text: string): string {
  return converter(text);
}

/** NFKC + OpenCC, the shared first two steps of every comparison
 * normalisation in this codebase (facets.normalize_text's order). */
export function normalizeScript(text: string): string {
  return toSimplified(text.normalize("NFKC"));
}
