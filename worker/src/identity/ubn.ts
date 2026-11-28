// Unified Book Number (统一书号) normalisation — the TS mirror of
// scripts/catalogue/facets.py's normalize_ubn / ubn_identifier
// (PR 7, plan §3.1/§3.2). Pre-1987 mainland Chinese books carry a
// UBN instead of an ISBN: two numeric groups (subject class +
// serial) printed with a middle-dot / period / hyphen separator
// ("10047·123"). A UBN is a WITNESS identifier — agreement on it is
// evidence about a link; it is never a key or a Path A join.

/** Canonical UBN ("10047·123" / "10047.123" → "10047.123"), or null
 * when the string is not UBN-shaped. Conservative, exactly as in
 * Python: a bare digit string is NOT a UBN — the separator is part
 * of the printed form. */
export function normalizeUbn(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const text = raw.normalize("NFKC");
  const m = /^\s*(\d{1,6})\s*[·.\-—/]\s*(\d{1,7})\s*$/.exec(text);
  if (m === null) return null;
  return `${m[1]}.${m[2]}`;
}

/** The identifier-set entry ("ubn:10047.123"), matching the Python
 * facets.ubn_identifier and the isbn:/lccn:/oclc: convention. */
export function ubnIdentifier(raw: string | null | undefined): string | null {
  const canon = normalizeUbn(raw);
  return canon === null ? null : `ubn:${canon}`;
}
