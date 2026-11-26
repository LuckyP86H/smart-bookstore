"""ISBN cleaning, validation and ISBN-13 canonicalisation (PR 1 rules).

The one Python implementation (WP-H1). ``build_isbn_map.py`` re-exports
every name here, so ``from build_isbn_map import canonicalise`` keeps
working; the seed scripts (``scripts/seed/load_slice.py``,
``scripts/seed/generate_synthetic.py``) import this module directly
because it is standard-library only (no duckdb / pyarrow), which keeps
their dependency set unchanged.

The Worker's ``worker/src/identity/isbn13.ts`` ``canonicalISBN13`` is a
deliberate cross-language serving mirror, held equal by parity tests;
it is not a copy of this module.

Canonicalisation rules:
    * Cleaning: Unicode NFKC normalisation, then hyphens and
      whitespace removed, letters upper-cased.
    * A valid ISBN-13 (13 digits, mod-10 check digit with 1/3 weights)
      is its own canonical form.
    * A valid ISBN-10 (9 digits + digit-or-X check, mod-11 checksum) is
      converted to ISBN-13 as ``978`` + the ISBN-10's first nine digits
      + a recomputed ISBN-13 check digit.
    * Anything else (bad length, bad characters, bad checksum) is
      rejected with the specific reason.

``nfkc=False`` (keyword-only, on ``clean_isbn`` and ``canonicalise``)
skips the NFKC step. It exists only so the seed scripts keep their
pre-WP-H1 behaviour exactly: their copies were ported from PR 1 before
the NFKC fix (PR 1 v3, #72 R1) and never received it. Whether the seed
path should adopt NFKC is an owner decision recorded in
``docs/WP-H1-BUILD-LOG.md``; on the loaded slice it changes nothing.
"""

from __future__ import annotations

import re
import unicodedata

_CLEAN_RE = re.compile(r"[\s\-]+")


def clean_isbn(raw: str, *, nfkc: bool = True) -> str:
    """NFKC-normalise, strip hyphens/whitespace and upper-case.

    NFKC first, so full-width digits and hyphens (common in CJK
    catalogue data) become their ASCII forms before cleaning and
    validation; without it a full-width ISBN survived cleaning
    with its non-ASCII digits intact.
    """
    text = unicodedata.normalize("NFKC", raw) if nfkc else raw
    return _CLEAN_RE.sub("", text).upper()


def _isbn13_check_digit(first_twelve: str) -> int:
    total = sum(int(d) * (1 if i % 2 == 0 else 3)
                for i, d in enumerate(first_twelve))
    return (10 - (total % 10)) % 10


def is_valid_isbn13(cleaned: str) -> bool:
    return (len(cleaned) == 13 and cleaned.isdigit()
            and _isbn13_check_digit(cleaned[:12]) == int(cleaned[12]))


def is_valid_isbn10(cleaned: str) -> bool:
    if len(cleaned) != 10 or not cleaned[:9].isdigit():
        return False
    last = cleaned[9]
    if not (last.isdigit() or last == "X"):
        return False
    total = 0
    for i, char in enumerate(cleaned):
        value = 10 if char == "X" else int(char)
        total += (10 - i) * value
    return total % 11 == 0


def isbn10_to_isbn13(cleaned: str) -> str:
    """978 prefix + first nine digits + recomputed ISBN-13 check digit."""
    core = "978" + cleaned[:9]
    return core + str(_isbn13_check_digit(core))


def canonicalise(raw: str, *, nfkc: bool = True
                 ) -> tuple[str | None, str | None]:
    """Return ``(canonical_isbn13, None)`` or ``(None, reason)``."""
    cleaned = clean_isbn(raw, nfkc=nfkc)
    if not cleaned:
        return None, "empty_after_cleaning"
    if len(cleaned) == 13:
        if not cleaned.isdigit():
            return None, "bad_characters: ISBN-13 must be all digits"
        if not is_valid_isbn13(cleaned):
            return None, "bad_checksum_isbn13"
        return cleaned, None
    if len(cleaned) == 10:
        if not cleaned[:9].isdigit() or not (
                cleaned[9].isdigit() or cleaned[9] == "X"):
            return None, "bad_characters: malformed ISBN-10"
        if not is_valid_isbn10(cleaned):
            return None, "bad_checksum_isbn10"
        return isbn10_to_isbn13(cleaned), None
    return None, f"bad_length: {len(cleaned)} after cleaning"
