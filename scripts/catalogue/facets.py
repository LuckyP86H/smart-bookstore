"""Facet parsing and normalisation for Path B (PR 4, plan §3.2/§3.7).

The normalisation carry-in (§3.7, audit C-e / issue #72 R1): every
comparison-facing string in Path B passes through Unicode NFKC and
OpenCC traditional->simplified conversion FROM THE START, before
tokenisation, trigram indexing, or any similarity is computed. The
original string is always kept alongside for display; only the
normalised form is compared.

This module is deliberately rules-first and dependency-light (stdlib +
``opencc``): it parses a title/subtitle/edition statement into the
discriminating facets the comparison SQL (``pathb_compare.sql``)
consumes:

* ``title_key`` / ``base_title_key`` -- canonical title key, and the
  same key with volume/part and companion markers removed (the key two
  records must roughly share before companion/part vetoes are judged).
* ``tokens`` -- blocking tokens (words + CJK character bigrams) over
  the normalised title.
* ``part_key`` -- canonical volume/part identity (``vol:2``,
  ``pos:upper`` / ``pos:middle`` / ``pos:lower``, ``marker`` when a
  volume marker exists but no specific part can be read), extracted
  with the merged ``VOLUME_RE`` behaviour from ``benchmarks.py``
  imported AS-IS (its semantics are not changed here).
* ``edition_statement`` -- normalised edition statement (``ed:2``,
  ``ed:revised``, ...) when one is stated.
* ``is_companion`` / ``companion_kind`` -- companion markers
  (§3.3: a companion is NOT the parent work -- a hard work-level veto).
* ``is_abridged`` -- abridgement marker (§3.3: an abridgement is a
  separate sibling work, not the full text).
* ``qualifiers`` -- bracketed segments lifted out of the title
  instead of being discarded (§3.7).

Veto logic also lives here as pure functions over facet dicts, in two
sets mirroring §3.2/§3.3 -- work-level vetoes and edition-level
vetoes. ``pathb_compare.sql`` encodes the same rules over band
columns for the serving path; the harness cross-checks the two on
every fitted run and ``test_pathb.py`` tests both.

Language tags: Open Library codes are normalised so ``chi`` and
``zho`` collapse to one tag; a language difference vetoes "same
edition" and never "same work" (§3.2 rule 5).
"""

from __future__ import annotations

import re
import unicodedata

from benchmarks import COMPANION_RE, VOLUME_RE

try:
    from opencc import OpenCC

    _T2S = OpenCC("t2s")
except Exception as exc:
    raise RuntimeError(
        "facets.py requires opencc (pip install opencc-python-reimplemented)"
    ) from exc

try:
    from pypinyin import lazy_pinyin

    _lazy_pinyin = lazy_pinyin
except Exception as exc:
    raise RuntimeError(
        "facets.py requires pypinyin (pip install pypinyin)"
    ) from exc


def normalize_text(text) -> str:
    """NFKC + OpenCC traditional->simplified, case-folded, ws-collapsed.

    This is THE comparison normalisation for Path B. Every tokeniser,
    trigram set and canonical key in this package's Path B code starts
    from this function, so fit and serve cannot drift apart on
    full-width forms or traditional characters.
    """
    if not text:
        return ""
    out = unicodedata.normalize("NFKC", str(text))
    out = _T2S.convert(out)
    out = out.casefold()
    return re.sub(r"\s+", " ", out).strip()


WORD_RE = re.compile(r"[^\W_]+", re.UNICODE)
CJK_RUN_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+")


def title_tokens(text) -> set:
    """Blocking tokens over the NORMALISED text: words + CJK bigrams."""
    if not text:
        return set()
    lowered = normalize_text(text)
    tokens = set(WORD_RE.findall(lowered))
    for run in CJK_RUN_RE.findall(lowered):
        if len(run) == 1:
            tokens.add(run)
        for i in range(len(run) - 1):
            tokens.add(run[i : i + 2])
    return tokens


def trigram_set(text) -> frozenset:
    """pg_trgm-style trigram set over the NORMALISED text (§3.7:
    OpenCC runs before trigram indexing, so simplified/traditional
    spellings of the same title share trigrams)."""
    if not text:
        return frozenset()
    trigrams = set()
    for word in WORD_RE.findall(normalize_text(text)):
        padded = "  " + word + " "
        for i in range(len(padded) - 2):
            trigrams.add(padded[i : i + 3])
    return frozenset(trigrams)


def trigram_similarity(set_a: frozenset, set_b: frozenset) -> float:
    if not set_a or not set_b:
        return 0.0
    return 2.0 * len(set_a & set_b) / (len(set_a) + len(set_b))


def canonical_title_key(title, subtitle=None) -> str:
    """Canonical comparison key: normalised title (+ subtitle), with
    punctuation folded to spaces. Discriminating tokens are KEPT --
    part/companion extraction happens into separate fields, never by
    deleting information from this key."""
    parts = [normalize_text(title), normalize_text(subtitle)]
    joined = " ".join(p for p in parts if p)
    joined = re.sub(r"[^\w ]+", " ", joined, flags=re.UNICODE)
    return re.sub(r"\s+", " ", joined).strip()


_CN_DIGITS = {
    "零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4,
    "五": 5, "六": 6, "七": 7, "八": 8, "九": 9,
}
_CN_UNITS = {"十": 10, "百": 100, "千": 1000}


def chinese_numeral_to_int(text: str):
    """Parse a Chinese/Arabic numeral string to int, or None."""
    if not text:
        return None
    text = unicodedata.normalize("NFKC", text).strip()
    if text.isdigit():
        return int(text)
    if not all(ch in _CN_DIGITS or ch in _CN_UNITS for ch in text):
        return None
    total = 0
    current = 0
    seen = False
    for ch in text:
        if ch in _CN_DIGITS:
            current = _CN_DIGITS[ch]
            seen = True
        elif ch in _CN_UNITS:
            unit = _CN_UNITS[ch]
            total += (current if current else 1) * unit
            current = 0
            seen = True
    if not seen:
        return None
    return total + current


# Coverage notes for _PART_NUM_RE — every gap below fails SAFE:
# a missed part reads as no part info (None / "marker"), never as a
# wrong part, so no part veto can fire wrongly. Verified against
# VOLUME_RE + extract_part by execution (Lily round 1, PR #75):
# * The 部 alternative in the 第X… branch can never fire: VOLUME_RE
#   (the gate in extract_part) has no 部 branch, so a 第X部 title
#   returns None before this regex is consulted. The alternative is
#   kept for symmetry with 册/卷/篇; it is NOT a claim that 部 marks
#   a volume — VOLUME_RE is unchanged and the v3 分册 position is
#   the owner's parked decision.
# * Period-less "Vol 2" is likewise unreachable: VOLUME_RE needs
#   "vol." (with the period) or the full word "volume(s)", so the
#   vol branch's period-less form never gets a chance to fire.
# * Roman numerals after "Vol." are a gap: "Vol. II" passes the
#   VOLUME_RE gate but the vol branch takes digits only, so it
#   falls through to "marker" instead of "vol:2". (The part branch
#   does read roman numerals: "Part II" -> "vol:2".)
_PART_NUM_RE = re.compile(
    r"第([0-9一二三四五六七八九十百千零〇两]+)\s*[册卷篇部]"
    r"|\bvol(?:ume)?\.?\s*([0-9]+)"
    r"|\bpart\s*([0-9]+|[ivx]+)\b",
    re.IGNORECASE,
)
_POSITIONAL = (
    ("上", "pos:upper"),
    ("中", "pos:middle"),
    ("下", "pos:lower"),
)
_ROMAN = {"i": 1, "ii": 2, "iii": 3, "iv": 4, "v": 5, "vi": 6,
          "vii": 7, "viii": 8, "ix": 9, "x": 10}


def extract_part(title, subtitle=None) -> str | None:
    """Canonical part identity, or None when no volume marker exists.

    Returns ``vol:<n>`` for a numbered part, ``pos:upper|middle|lower``
    for the positional compounds, and ``marker`` when VOLUME_RE fires
    but no specific part can be read. VOLUME_RE itself is the merged
    v3 pattern, used unchanged.
    """
    text = " ".join(p for p in (title, subtitle) if p)
    if not text:
        return None
    norm = normalize_text(text)
    # The VOLUME_RE gate runs over the NORMALISED text as well as the
    # raw text (PR 7, §3.7: OpenCC before any comparison step). The
    # regex itself is unchanged, but its CJK alternatives are written
    # in simplified characters (上册/第X册), so a traditional-only
    # title (上冊) could never pass the raw-text gate even though the
    # part number is then read from the normalised text. Searching
    # the normalised form closes exactly that gap; the raw search is
    # kept so no previously-firing case can stop firing.
    if not (VOLUME_RE.search(text) or VOLUME_RE.search(norm)):
        return None
    m = _PART_NUM_RE.search(norm)
    if m:
        raw = m.group(1) or m.group(2) or m.group(3)
        if raw:
            if raw.lower() in _ROMAN:
                return f"vol:{_ROMAN[raw.lower()]}"
            n = chinese_numeral_to_int(raw)
            if n is not None:
                return f"vol:{n}"
    for unit in ("册", "卷", "篇"):
        for char, key in _POSITIONAL:
            if char + unit in norm:
                return key
    return "marker"


_EDITION_NUM_RE = re.compile(
    r"第([0-9一二三四五六七八九十百千零〇两]+)版"
    r"|\b([0-9]+)(?:st|nd|rd|th)\s+edition\b"
    r"|\bedition\s*([0-9]+)\b",
    re.IGNORECASE,
)
_EDITION_WORDS = (
    ("revised", "ed:revised"),
    ("修订", "ed:revised"),
    ("expanded", "ed:expanded"),
    ("增订", "ed:expanded"),
    ("annotated", "ed:annotated"),
    ("注释", "ed:annotated"),
    ("illustrated", "ed:illustrated"),
    ("插图", "ed:illustrated"),
)


def extract_edition_statement(*texts) -> str | None:
    """Normalised edition statement (``ed:<n>`` / ``ed:revised`` / ...)."""
    joined = " ".join(t for t in texts if t)
    if not joined:
        return None
    norm = normalize_text(joined)
    m = _EDITION_NUM_RE.search(norm)
    if m:
        raw = next(g for g in m.groups() if g)
        n = chinese_numeral_to_int(raw)
        if n is not None:
            return f"ed:{n}"
    for needle, key in _EDITION_WORDS:
        if normalize_text(needle) in norm:
            return key
    return None


_COMPANION_KINDS = (
    ("导读", "companion:daodu"),
    ("解读", "companion:jiedu"),
    ("study guide", "companion:study-guide"),
    ("summary", "companion:summary"),
    ("workbook", "companion:workbook"),
    ("companion", "companion:companion"),
    ("学习指导", "companion:study-guide"),
    ("学习辅导", "companion:study-guide"),
)


def extract_companion(*texts) -> str | None:
    """Companion kind when a companion marker is present, else None.

    The marker test itself is benchmarks.py's COMPANION_RE (merged
    behaviour); this function only classifies which marker fired.
    """
    joined = " ".join(t for t in texts if t)
    if not joined:
        return None
    norm = normalize_text(joined)
    # Same PR 7 gate fix as extract_part: COMPANION_RE's CJK
    # alternatives are simplified (导读/解读), so the gate must also
    # see the OpenCC-normalised text or a traditional companion
    # marker (導讀) is missed entirely.
    if not (COMPANION_RE.search(joined) or COMPANION_RE.search(norm)):
        return None
    for needle, kind in _COMPANION_KINDS:
        if normalize_text(needle) in norm:
            return kind
    return "companion:other"


_ABRIDGED_RE = re.compile(
    r"abridged|condensed|缩写|节选|删节|简写本",
    re.IGNORECASE,
)


def is_abridged(*texts) -> bool:
    joined = " ".join(t for t in texts if t)
    return bool(joined and _ABRIDGED_RE.search(normalize_text(joined)))


_BRACKET_RE = re.compile(r"[《〈【\[（(]([^《》〈〉【】\[\]（）()]{1,80})[》〉】\]）)]")


def extract_qualifiers(title) -> list:
    """Bracketed qualifier segments of the ORIGINAL title (§3.7:
    parsed into a facet field, not discarded)."""
    if not title:
        return []
    return [m.group(1).strip() for m in _BRACKET_RE.finditer(str(title))
            if m.group(1).strip()]


_LANG_ALIASES = {"chi": "zho", "cmn": "zho", "yue": "zho"}


def language_tags(languages) -> frozenset:
    """Normalised language tag set (chi/zho collapse to ``zho``)."""
    out = set()
    for lang in languages or []:
        tag = str(lang).strip().lower().rsplit("/", 1)[-1]
        if tag:
            out.add(_LANG_ALIASES.get(tag, tag))
    return frozenset(out)


def language_relation(langs_a, langs_b) -> str:
    """same | overlap | disjoint | missing -- edition-level evidence."""
    a, b = language_tags(langs_a), language_tags(langs_b)
    if not a or not b:
        return "missing"
    if a == b:
        return "same"
    if a & b:
        return "overlap"
    return "disjoint"


def _base_title_key(title_key: str, part_key, companion_kind) -> str:
    """Title key with volume/companion marker tokens removed, so two
    records about the same underlying text share a base even when one
    is a volume or a companion of it."""
    tokens = title_key.split()
    drop = set()
    if part_key:
        drop |= {"vol", "volume", "volumes", "part", "parts",
                 "上册", "中册", "下册", "上卷", "中卷", "下卷",
                 "上篇", "中篇", "下篇"}
        drop |= {t for t in tokens if re.fullmatch(
            r"第[0-9一二三四五六七八九十百千零〇两]+[册卷篇]", t)}
    if companion_kind:
        drop |= {"导读", "解读", "summary", "workbook", "companion",
                 "study", "guide"}
    kept = [t for t in tokens if t not in drop]
    return " ".join(kept)


def parse_facets(title, subtitle=None, edition_name=None,
                 languages=None) -> dict:
    """Parse one record's facets from its title-side fields."""
    title_key = canonical_title_key(title, subtitle)
    companion = extract_companion(title, subtitle, edition_name)
    part = extract_part(title, subtitle)
    return {
        "title_key": title_key,
        "base_title_key": _base_title_key(title_key, part, companion),
        "tokens": title_tokens(" ".join(
            p for p in (title, subtitle) if p)),
        "part_key": part,
        "edition_statement": extract_edition_statement(
            title, subtitle, edition_name),
        "companion_kind": companion,
        "is_companion": companion is not None,
        "is_abridged": is_abridged(title, subtitle, edition_name),
        "qualifiers": extract_qualifiers(title),
        "languages": language_tags(languages),
    }


def author_name_key(name) -> str:
    """Canonical author-name comparison key (NFKC + OpenCC + fold)."""
    key = normalize_text(name)
    key = re.sub(r"[^\w ]+", " ", key, flags=re.UNICODE)
    return re.sub(r"\s+", " ", key).strip()


_CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")


def pinyin_key(name) -> str:
    """Pinyin comparison key for a Chinese personal name (§3.7).

    Returns the toneless pinyin of the (OpenCC-normalised) name with
    syllables joined by single spaces -- ``曹雪芹`` -> ``"cao xue
    qin"`` -- or "" when the name carries no CJK characters (a Latin
    name's key is its author_name_key, not a pinyin form). Romanised
    forms in the wild space the syllables inconsistently ("Cao
    Xueqin" vs "Cao Xue Qin"), so callers comparing against a Latin
    string should use :func:`pinyin_keys`, which also yields the
    space-free compact form both sides can meet on. Wade-Giles forms
    ("Tsao Hsueh-chin") are NOT derivable by rule and never produced
    here -- they arrive only as alias data (§3.7).
    """
    if not name or not _CJK_RE.search(str(name)):
        return ""
    syllables = _lazy_pinyin(normalize_text(name))
    cleaned = [s for s in (re.sub(r"[^a-z]", "", s) for s in syllables) if s]
    return " ".join(cleaned)


def pinyin_keys(name) -> set:
    """All pinyin comparison forms for *name*: the syllable-spaced
    key and its space-free compact form. Empty for non-CJK names."""
    key = pinyin_key(name)
    if not key:
        return set()
    return {key, key.replace(" ", "")}


def compact_latin_key(name) -> str:
    """Space-free form of a Latin author key ("Cao Xueqin" ->
    "caoxueqin"): the form a romanised name meets a pinyin key on."""
    return author_name_key(name).replace(" ", "")


# ---------------------------------------------------------------------------
# Unified Book Number (统一书号) -- §3.1/§3.2: a witness identifier for
# pre-1987 mainland Chinese books, which carry a UBN instead of an
# ISBN. A UBN is two numeric groups -- a subject-class number and a
# serial number within the class -- printed with a middle-dot /
# period / hyphen separator (e.g. "10047·123", "11001.25"). It is
# evidence about a link, never a key: two records sharing a canonical
# UBN agree on an identifier; it joins nothing by itself.
# ---------------------------------------------------------------------------

_UBN_RE = re.compile(
    r"^\s*(\d{1,6})\s*[·.\-—/]\s*(\d{1,7})\s*$")


def normalize_ubn(raw) -> str | None:
    """Canonical UBN ("10047·123" / "10047.123" -> "10047.123"), or
    None when the string is not UBN-shaped. Conservative by design:
    a bare digit string (which could be anything, including a
    truncated ISBN) is NOT a UBN -- the separator is part of the
    printed form."""
    if not raw:
        return None
    text = unicodedata.normalize("NFKC", str(raw))
    m = _UBN_RE.match(text)
    if not m:
        return None
    return f"{m.group(1)}.{m.group(2)}"


def ubn_identifier(raw) -> str | None:
    """The identifier-set entry for a UBN ("ubn:10047.123"), matching
    the isbn:/lccn:/oclc: prefix convention of the identifier sets in
    pathb.py, or None."""
    canon = normalize_ubn(raw)
    return f"ubn:{canon}" if canon else None


def work_vetoes(fa: dict, fb: dict, author_verdict: str = "unknown") -> list:
    """Work-level vetoes: reasons this pair can NEVER be the same work.

    * companion_vs_parent -- exactly one side is a companion/study
      guide of the other (§3.3: NOT the same work, hard veto).
    * abridgement_mismatch -- exactly one side is abridged (§3.3:
      an abridgement is a separate sibling work).
    * author_conflict -- author evidence conflicts with no alias
      evidence (§3.2 hard veto). ``author_verdict`` comes from the
      comparison bands: 'conflict' only when both sides state authors
      and no key/name/alias path agrees.
    """
    out = []
    if bool(fa.get("is_companion")) != bool(fb.get("is_companion")):
        out.append("companion_vs_parent")
    if bool(fa.get("is_abridged")) != bool(fb.get("is_abridged")):
        out.append("abridgement_mismatch")
    if author_verdict == "conflict":
        out.append("author_conflict")
    return out


def edition_vetoes(fa: dict, fb: dict) -> list:
    """Edition-level vetoes: reasons this pair can never be the same
    EDITION (they may still be the same work -- §3.2 rule 5).

    * part_conflict -- both sides state a specific part and they
      differ (volumes of one work are the same work, §3.3, but never
      the same edition).
    * language_disjoint -- both sides state languages and they are
      disjoint (a translation is the same work, never the same
      edition).
    * edition_statement_conflict -- both sides state an edition
      statement and they differ.
    """
    out = []
    pa, pb = fa.get("part_key"), fb.get("part_key")
    if pa and pb and pa != "marker" and pb != "marker" and pa != pb:
        out.append("part_conflict")
    if language_relation(fa.get("languages"), fb.get("languages")) == "disjoint":
        out.append("language_disjoint")
    ea, eb = fa.get("edition_statement"), fb.get("edition_statement")
    if ea and eb and ea != eb:
        out.append("edition_statement_conflict")
    return out
