"""B-photo scorer (WP-8A; plan §7.1, §7.3, §7.4, §3.4).

Implements, and only implements, the rules fixed in
``research/b-photo/PREREGISTRATION.md``. Every constant below that
carries a number mirrors a numbered rule there (``PR-x`` tags); a
change here without the matching dated amendment there is a
pre-registration violation.

Inputs
------
* Truth: the shared capture CSV owned by WP-S1. Its column list,
  ``box_*`` parsing, ``captured_at`` parsing and re-shoot pattern are
  imported from ``scripts/enzh/capture_to_cases.py``, so this module
  defines no other format. Only rows with a non-empty ``photo_file``
  and a ``captured_at`` passing PR-10 are B-photo cases. The template's
  ``EXAMPLE*`` rows (S1's ``is_example_case_id``) are skipped, never
  cases, and counted in the output. Re-shoot rows
  ``<base>-R<n>`` are their own cases. The ``box_*`` columns are the
  Box targets (PR-5, amendment A1); a Box answer row uses the column
  name as its ``field``.
* Answers: JSONL, one object per line::

      {"system": "jev", "flow": "a", "case_id": "c001",
       "field": "isbn13", "value": "978-7-02-000220-7", "attempt": 1}

  ``field`` is a scored field (``SCORED_FIELDS``) or a measurement
  field (``MEASURE_FIELDS``, §7.3 candidate counts). ``attempt`` is a
  1-based integer: only attempt 1 is scored; later attempts (re-asks,
  re-runs) are counted and never scored (PR-4).

Reuse (plan §16.5): ISBN canonicalisation / check digit is
``build_isbn_map.canonicalise``; Wilson intervals are
``enzh_eval.wilson``; text normalisation (NFKC + OpenCC t2s +
casefold), edition keys, UBN canonical form and language tags come
from ``facets``; the capture contract from WP-S1's ``capture_to_cases``.
Importing ``enzh_eval`` pulls numpy, pyarrow,
opencc, pypinyin and ``pathb`` (about 0.3 s cold); that cost is
accepted rather than copying a 9-line function. The only new parser
here is the printing-line key: nothing in the repo parses one.

Usage::

    python score.py score --truth capture.csv --answers answers.jsonl \
        [--out results.json] [--candidate jev] [--fallback workers_ai_vision] \
        [--not-before 2026-11-26]
    python score.py selfgrade-check --parquet slice_editions.parquet [--n 1000]
    python score.py n-table
"""

from __future__ import annotations

import argparse
import csv
import json
import math
import random
import re
import sys
import unicodedata
from collections import defaultdict
from dataclasses import asdict, dataclass, field
from datetime import date
from pathlib import Path

_SCRIPTS = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SCRIPTS / "catalogue"))
sys.path.insert(0, str(_SCRIPTS / "enzh"))

import facets  # noqa: E402
from build_isbn_map import canonicalise  # noqa: E402
from capture_to_cases import (  # noqa: E402  (WP-S1: the capture contract)
    BOX_FIELDS, COLUMNS, RESHOOT_RE, is_example_case_id, parse_box,
    parse_captured_at,
)
from enzh_eval import wilson  # noqa: E402

# ---------------------------------------------------------------------------
# Pre-registered constants (mirror PREREGISTRATION.md)
# ---------------------------------------------------------------------------

SCORED_FIELDS = (
    "isbn13", "publisher", "year", "edition_statement", "printing_line",
    "unified_book_number", "edition_key", "work_key",
)
MEASURE_FIELDS = ("candidates_raw", "candidates_sent", "subrequests")

# PR-5 Box targets: capture box column -> the scored field whose printed
# line it boxes. A Box answer row uses the capture column name as its
# ``field`` (e.g. "box_isbn13").
_CAPTURE_TO_FIELD = {"isbn13_printed": "isbn13",
                     "unified_book_number": "unified_book_number",
                     "edition_statement": "edition_statement",
                     "printing_line": "printing_line"}
BOX_TARGETS = {col: _CAPTURE_TO_FIELD[src] for col, src in BOX_FIELDS.items()}
BOX_ANSWER_FIELDS = tuple(BOX_TARGETS)

# PR-2: the only spellings that mean "not printed / no answer value".
ABSENT_TOKENS = frozenset({"", "none", "null", "n/a", "absent", "无"})

OUTCOMES = ("exact", "partial", "wrong", "miss", "hallucination", "no_answer")

# PR-6 strata (overlapping tags; "all" is every case in the universe).
STRATA = ("all", "en", "zh", "other_lang", "adverse",
          "no_isbn", "no_isbn_ubn", "no_isbn_no_ubn")
PLAN_STRATA = ("en", "zh", "adverse", "no_isbn")
ADVERSE_CONDITIONS = frozenset({"sideways", "low_light"})

# PR-5 Locate/Box.
IOU_HIT = 0.5
IOU_PARTIAL = 0.3
BOX_ADMIT_LOWER = 0.80
BOX_ADMIT_MIN_N = 60

# PR-10 (amendment 1): a photo counts only if dated strictly after the
# day the pre-registration was committed (f37a8ff, 2026-11-25).
NOT_BEFORE = "2026-11-26"

# PR-9 §7.3 call budget.
SUBREQUEST_LIMIT = 50
SUBREQUEST_HEADROOM = 10

# PR-8 flow universes: which photographed cases each flow is scored on.
FLOW_UNIVERSE = {"a": "photographed", "b": "answered", "c": "zh"}

REQUIRED_COLUMNS = COLUMNS  # WP-S1's contract, imported; never redefined here


@dataclass(frozen=True)
class DecisionParams:
    """PR-7 keep/replace rule. Every number: proposed, owner's nod
    before WP-8D runs."""

    candidate_system: str = "jev"
    fallback_system: str = "workers_ai_vision"
    margin: float = 0.10
    stratum_margin: float = 0.10
    min_total_n: dict = field(default_factory=lambda: {"a": 150, "b": 60, "c": 60})
    min_stratum_n: dict = field(default_factory=lambda: {
        "en": 60, "zh": 60, "adverse": 40, "no_isbn": 30})
    required_strata: dict = field(default_factory=lambda: {
        "a": ("en", "zh", "adverse", "no_isbn"), "b": (), "c": ("zh",)})
    primary_field: dict = field(default_factory=lambda: {
        "a": "edition_key", "b": "edition_key", "c": "work_key"})


# ---------------------------------------------------------------------------
# Normalisation (PR-1)
# ---------------------------------------------------------------------------

def is_absent(value) -> bool:
    if value is None:
        return True
    return unicodedata.normalize("NFKC", str(value)).strip().casefold() in ABSENT_TOKENS


def strip_punct(text: str) -> str:
    """Drop every Unicode punctuation (P*) and whitespace character."""
    return "".join(ch for ch in text
                   if not unicodedata.category(ch).startswith("P")
                   and not ch.isspace())


def norm_text(value) -> str:
    """facets.normalize_text (NFKC, OpenCC t2s, casefold, ws) then
    strip punctuation and whitespace."""
    return strip_punct(facets.normalize_text(value))


def publisher_set(value) -> frozenset:
    parts = facets.normalize_text(value).split(";")
    return frozenset(p for p in (strip_punct(x) for x in parts) if p)


_YEAR_RE = re.compile(r"(?<!\d)(1\d{3}|20\d{2})(?!\d)")


def parse_year(value):
    text = unicodedata.normalize("NFKC", str(value)).strip()
    if re.fullmatch(r"-?\d+", text):
        return int(text)
    m = _YEAR_RE.search(text)
    return int(m.group(1)) if m else None


_ZH_PRINTING_RE = re.compile(r"第\s*([0-9一二三四五六七八九十百千零〇两]+)\s*次\s*印")
_ZH_DATE_RE = re.compile(r"(\d{4})\s*年\s*(\d{1,2})\s*月")
_NUMBER_LINE_RESIDUE_RE = re.compile(r"[\d\s,/\-·.]")


def printing_key(value) -> dict:
    """PR-1 printing-line rule. Returns ``number`` (the printing,
    int or None), ``date`` ((year, month) or None) and ``ints`` (the
    number-line tokens kept, frozenset)."""
    text = facets.normalize_text(value)
    out = {"number": None, "date": None, "ints": frozenset()}
    if not text:
        return out
    d = _ZH_DATE_RE.search(text)
    if d:
        out["date"] = (int(d.group(1)), int(d.group(2)))
    m = _ZH_PRINTING_RE.search(text)
    if m:
        out["number"] = facets.chinese_numeral_to_int(m.group(1))
        return out
    if not _NUMBER_LINE_RESIDUE_RE.sub("", text) and re.search(r"\d", text):
        tokens = re.findall(r"\d+", text)
        # Year group: 4-digit tokens and zero-padded 2-digit tokens.
        kept = [int(t) for t in tokens
                if not (len(t) == 4 or (len(t) == 2 and t[0] == "0"))]
        out["ints"] = frozenset(kept)
        out["number"] = min(kept) if kept else None
    return out


def key_tail(value) -> str:
    return str(value).strip().rstrip("/").rsplit("/", 1)[-1].casefold()


_NO_ROW = object()

# ---------------------------------------------------------------------------
# Per-field comparison (PR-1, PR-3)
# ---------------------------------------------------------------------------

def _cmp_isbn13(truth, answer) -> str:
    got, _ = canonicalise(str(answer))
    return "exact" if got is not None and got == truth else "wrong"


def _cmp_publisher(truth, answer) -> str:
    t, a = publisher_set(truth), publisher_set(answer)
    if a and a == t:
        return "exact"
    if any(x in y or y in x for x in a for y in t):
        return "partial"
    return "wrong"


def _cmp_year(truth, answer) -> str:
    got = parse_year(answer)
    return "exact" if got is not None and got == int(truth) else "wrong"


def _cmp_edition(truth, answer) -> str:
    t, a = norm_text(truth), norm_text(answer)
    if a and a == t:
        return "exact"
    kt = facets.extract_edition_statement(truth)
    if kt is not None and kt == facets.extract_edition_statement(answer):
        return "exact"
    if a and t and (a in t or t in a):
        return "partial"
    return "wrong"


def _cmp_printing(truth, answer) -> str:
    kt, ka = printing_key(truth), printing_key(answer)
    if kt["number"] is not None and ka["number"] is not None:
        if kt["number"] == ka["number"]:
            return "exact"
    elif norm_text(truth) and norm_text(truth) == norm_text(answer):
        return "exact"
    if kt["ints"] and ka["ints"] and (kt["ints"] < ka["ints"] or ka["ints"] < kt["ints"]):
        return "partial"
    if kt["date"] is not None and kt["date"] == ka["date"]:
        return "partial"
    return "wrong"


def _cmp_ubn(truth, answer) -> str:
    t, a = facets.normalize_ubn(truth), facets.normalize_ubn(answer)
    if a is None:
        return "wrong"
    if a == t:
        return "exact"
    if a.split(".")[0] == t.split(".")[0]:
        return "partial"
    return "wrong"


def _cmp_key(truth, answer) -> str:
    return "exact" if key_tail(answer) == key_tail(truth) else "wrong"


_COMPARE = {
    "isbn13": _cmp_isbn13, "publisher": _cmp_publisher, "year": _cmp_year,
    "edition_statement": _cmp_edition, "printing_line": _cmp_printing,
    "unified_book_number": _cmp_ubn, "edition_key": _cmp_key, "work_key": _cmp_key,
}

def score_field(field_name: str, truth, answer=_NO_ROW) -> str:
    """Outcome for one (case, field). ``truth`` is None when the field
    is not printed / decided absent; ``answer`` defaults to "no row"."""
    if answer is _NO_ROW:
        return "no_answer"
    t_abs, a_abs = truth is None, is_absent(answer)
    if t_abs and a_abs:
        return "exact"
    if t_abs:
        return "hallucination"
    if a_abs:
        return "miss"
    return _COMPARE[field_name](truth, answer)


# ---------------------------------------------------------------------------
# ISBN self-grader (§7.1 free grader)
# ---------------------------------------------------------------------------

def isbn_self_grade(value) -> dict:
    """Is a read ISBN internally valid? Delegates to canonicalise
    (check digit for ISBN-13; ISBN-10 check then conversion). Valid
    means "passes its own check digit", never "is the right ISBN"."""
    if is_absent(value):
        return {"valid": False, "isbn13": None, "reason": "absent"}
    got, reason = canonicalise(str(value))
    return {"valid": got is not None, "isbn13": got, "reason": reason}


def iou(box_a, box_b) -> float:
    """Intersection over union of two [x0, y0, x1, y1] boxes."""
    ax0, ay0, ax1, ay1 = box_a
    bx0, by0, bx1, by1 = box_b
    iw = max(0.0, min(ax1, bx1) - max(ax0, bx0))
    ih = max(0.0, min(ay1, by1) - max(ay0, by0))
    inter = iw * ih
    union = (ax1 - ax0) * (ay1 - ay0) + (bx1 - bx0) * (by1 - by0) - inter
    return inter / union if union > 0 else 0.0


def parse_box_answer(value):
    """A Box answer: a 4-number list or an 'x0 y0 x1 y1' string, in the
    capture columns' frame (fractions of the upright image). None when
    it cannot be read as a box (WP-S1's ``parse_box`` rules)."""
    if isinstance(value, (list, tuple)):
        value = " ".join(str(v) for v in value)
    box, _why = parse_box(str(value))
    return box


def score_box(truth_box, answer=_NO_ROW) -> str:
    """Outcome for one Box target. Truth is always present: a target
    exists only where the capture row carries a box."""
    if answer is _NO_ROW:
        return "no_answer"
    if is_absent(answer):
        return "miss"
    box = parse_box_answer(answer)
    return "wrong" if box is None else box_outcome(box, truth_box)


def box_outcome(box_answer, box_truth) -> str:
    v = iou(box_answer, box_truth)
    if v >= IOU_HIT:
        return "exact"
    if v >= IOU_PARTIAL:
        return "partial"
    return "wrong"


# ---------------------------------------------------------------------------
# Loading
# ---------------------------------------------------------------------------

@dataclass
class Case:
    case_id: str
    photographed: bool
    strata: frozenset
    truth: dict          # field -> canonical truth string, or None (absent)
    capture_errors: dict  # field -> reason (field excluded from n)
    boxes: dict = field(default_factory=dict)  # box column -> [x0, y0, x1, y1]
    captured_at: object = None                  # datetime.date or None
    base_case_id: str = ""                      # re-shoot rows: the book's case_id


def load_box_targets(cases: dict) -> list:
    """Box targets from the capture's box_* columns, photographed cases
    only: [(case_id, box column, scored field, [x0, y0, x1, y1])]."""
    return [(c.case_id, col, BOX_TARGETS[col], box)
            for c in cases.values() if c.photographed
            for col, box in sorted(c.boxes.items())]


def _split(value: str) -> list:
    return [p.strip() for p in (value or "").split(";") if p.strip()]


def case_from_row(row: dict) -> Case:
    errors: dict = {}
    truth: dict = {}

    raw = (row.get("isbn13_printed") or "").strip()
    if raw:
        canon, reason = canonicalise(raw)
        if canon is None:
            errors["isbn13"] = f"isbn13_printed invalid: {reason}"
        truth["isbn13"] = canon
    else:
        truth["isbn13"] = None

    pubs = _split(row.get("publishers", ""))
    truth["publisher"] = ";".join(pubs) if pubs else None

    yraw = (row.get("publish_year") or "").strip()
    if yraw:
        try:
            truth["year"] = str(int(yraw))
        except ValueError:
            errors["year"] = f"publish_year not an int: {yraw!r}"
            truth["year"] = None
    else:
        truth["year"] = None

    for fld, col in (("edition_statement", "edition_statement"),
                     ("printing_line", "printing_line"),
                     ("edition_key", "true_edition_key"),
                     ("work_key", "true_work_key")):
        v = (row.get(col) or "").strip()
        truth[fld] = v or None

    ubn = (row.get("unified_book_number") or "").strip()
    if ubn and facets.normalize_ubn(ubn) is None:
        errors["unified_book_number"] = f"unified_book_number not UBN-shaped: {ubn!r}"
    truth["unified_book_number"] = ubn or None

    boxes = {}
    for col in BOX_TARGETS:
        braw = (row.get(col) or "").strip()
        if braw:
            box, why = parse_box(braw)
            if box is None:
                errors[col] = f"{col} invalid: {why}"
            else:
                boxes[col] = box

    craw = (row.get("captured_at") or "").strip()
    captured = parse_captured_at(craw) if craw else None
    if craw and captured is None:
        errors["captured_at"] = f"captured_at not an ISO date: {craw!r}"

    cid = row["case_id"].strip()
    reshoot = RESHOOT_RE.match(cid)

    langs = facets.language_tags(_split(row.get("languages", "")))
    strata = {"all"}
    if "zho" in langs:
        strata.add("zh")
    elif "eng" in langs:
        strata.add("en")
    else:
        strata.add("other_lang")
    if (row.get("photo_condition") or "").strip() in ADVERSE_CONDITIONS:
        strata.add("adverse")
    if not raw:
        strata.add("no_isbn")
        strata.add("no_isbn_ubn" if ubn else "no_isbn_no_ubn")

    return Case(case_id=cid,
                photographed=bool((row.get("photo_file") or "").strip()),
                strata=frozenset(strata), truth=truth, capture_errors=errors,
                boxes=boxes, captured_at=captured,
                base_case_id=reshoot.group("base") if reshoot else cid)


def apply_date_proof(cases: dict, not_before=NOT_BEFORE) -> dict:
    """PR-10: a photographed case with no readable captured_at, or one
    dated before ``not_before``, cannot be shown to postdate the
    pre-registration. It is demoted to unphotographed (never scored)
    and listed. Returns the proof summary."""
    nb = not_before if isinstance(not_before, date) else date.fromisoformat(str(not_before))
    excluded, dates = {}, []
    for c in cases.values():
        if not c.photographed:
            continue
        if c.captured_at is None:
            excluded[c.case_id] = "no readable captured_at"
        elif c.captured_at < nb:
            excluded[c.case_id] = f"captured_at {c.captured_at.isoformat()} < {nb.isoformat()}"
        else:
            dates.append(c.captured_at)
            continue
        c.photographed = False
    return {"not_before": nb.isoformat(), "photos_dated_ok": len(dates),
            "earliest": min(dates).isoformat() if dates else None,
            "latest": max(dates).isoformat() if dates else None,
            "excluded": excluded}


def load_truth(path, not_before=NOT_BEFORE) -> tuple:
    """Read the capture CSV -> (cases, date_proof, examples_skipped).
    The template's ``EXAMPLE*`` rows (S1's rule, ``is_example_case_id``)
    are not cases: they are skipped and counted. With ``not_before``
    set (the default) PR-10 is applied: undated or early photos are
    demoted to unphotographed and listed in ``date_proof``.
    ``not_before=None`` skips it (tests of other rules only)."""
    with open(path, newline="", encoding="utf-8-sig") as fh:
        reader = csv.DictReader(fh)
        missing = [c for c in REQUIRED_COLUMNS if c not in (reader.fieldnames or [])]
        if missing:
            raise ValueError(f"capture CSV missing columns: {missing}")
        cases: dict = {}
        examples_skipped = 0
        for row in reader:
            if is_example_case_id((row.get("case_id") or "").strip()):
                examples_skipped += 1
                continue
            case = case_from_row(row)
            if not case.case_id:
                raise ValueError("capture CSV row with empty case_id")
            if case.case_id in cases:
                raise ValueError(f"duplicate case_id {case.case_id!r}")
            cases[case.case_id] = case
    proof = apply_date_proof(cases, not_before) if not_before is not None else None
    return cases, proof, examples_skipped


def load_answers(path) -> list:
    rows = []
    with open(path, encoding="utf-8") as fh:
        for lineno, line in enumerate(fh, 1):
            if not line.strip():
                continue
            obj = json.loads(line)
            for key in ("system", "flow", "case_id", "field", "attempt"):
                if key not in obj:
                    raise ValueError(f"answers line {lineno}: missing {key!r}")
            if "value" not in obj:
                raise ValueError(f"answers line {lineno}: missing 'value'")
            att = obj["attempt"]
            if not isinstance(att, int) or isinstance(att, bool) or att < 1:
                raise ValueError(f"answers line {lineno}: attempt must be an int >= 1")
            rows.append(obj)
    return rows


# ---------------------------------------------------------------------------
# Scoring
# ---------------------------------------------------------------------------

def _cell(outcomes: list) -> dict:
    counts = {o: outcomes.count(o) for o in OUTCOMES}
    n, k = len(outcomes), counts["exact"]
    return {"k": k, "n": n, "value": round(k / n, 4) if n else None,
            "wilson95": wilson(k, n), **counts}


def _nearest_rank(values: list, q: float):
    if not values:
        return None
    s = sorted(values)
    idx = max(0, min(len(s) - 1, math.ceil(q * len(s)) - 1))
    return s[idx]


def flow_universe(flow: str, cases: dict, first: dict) -> list:
    photographed = [c for c in cases.values() if c.photographed]
    rule = FLOW_UNIVERSE.get(flow, "answered")
    if rule == "photographed":
        return photographed
    if rule == "zh":
        return [c for c in photographed if "zh" in c.strata]
    # PR-8 (A2): any first-attempt *scored-field* row. A (b) run that
    # asked nothing (measurement rows only) is not a (b) case.
    answered = {cid for (_s, f, cid, fld) in first if f == flow and fld in SCORED_FIELDS}
    return [c for c in photographed if c.case_id in answered]


def score(cases: dict, answers: list, params: DecisionParams | None = None,
          date_proof: dict | None = None, examples_skipped: int = 0) -> dict:
    params = params or DecisionParams()
    first: dict = {}
    attempts = defaultdict(lambda: defaultdict(lambda: {"first": 0, "reasks": 0}))
    unknown = defaultdict(lambda: defaultdict(int))
    ignored_fields = defaultdict(int)
    for row in answers:
        s, f, cid, fld = str(row["system"]), str(row["flow"]), str(row["case_id"]), str(row["field"])
        if fld not in SCORED_FIELDS + MEASURE_FIELDS + BOX_ANSWER_FIELDS:
            ignored_fields[fld] += 1
            continue
        if row["attempt"] > 1:
            attempts[s][f]["reasks"] += 1
            continue
        attempts[s][f]["first"] += 1
        key = (s, f, cid, fld)
        if key in first:
            raise ValueError(f"duplicate first-attempt answer for {key}")
        first[key] = row["value"]
        if cid not in cases and fld in SCORED_FIELDS + BOX_ANSWER_FIELDS:
            unknown[s][f] += 1

    systems = sorted({k[0] for k in first} | set(attempts))
    flows = sorted({k[1] for k in first})
    cells: dict = {}
    paired: dict = {}
    for f in flows:
        universe = flow_universe(f, cases, first)
        fields = [fld for fld in SCORED_FIELDS
                  if any(k[1] == f and k[3] == fld for k in first)]
        per_case = {}  # (system, field) -> {case_id: outcome}
        for s in systems:
            for fld in fields:
                strata_out = defaultdict(list)
                oc_by_case = {}
                for c in universe:
                    if fld in c.capture_errors:
                        continue
                    ans = first.get((s, f, c.case_id, fld), _NO_ROW)
                    oc = score_field(fld, c.truth[fld], ans)
                    oc_by_case[c.case_id] = oc
                    for st in c.strata:
                        strata_out[st].append(oc)
                per_case[(s, fld)] = oc_by_case
                cells.setdefault(s, {}).setdefault(f, {})[fld] = {
                    st: _cell(strata_out.get(st, [])) for st in STRATA}
        pf = params.primary_field.get(f)
        cs, fs = params.candidate_system, params.fallback_system
        if pf in fields and (cs, pf) in per_case and (fs, pf) in per_case:
            a, b = per_case[(cs, pf)], per_case[(fs, pf)]
            tbl = {"both": 0, "candidate_only": 0, "fallback_only": 0, "neither": 0}
            for cid in a:
                ea, eb = a[cid] == "exact", b[cid] == "exact"
                tbl["both" if ea and eb else "candidate_only" if ea
                    else "fallback_only" if eb else "neither"] += 1
            paired[f] = {"field": pf, **tbl}

    return {
        "inputs": {
            "cases_total": len(cases),
            "example_rows_skipped": examples_skipped,
            "cases_photographed": sum(c.photographed for c in cases.values()),
            "cases_unphotographed": sum(not c.photographed for c in cases.values()),
            "distinct_books_photographed": len({c.base_case_id for c in cases.values()
                                                if c.photographed}),
            "reshoot_rows_photographed": sum(c.photographed and c.base_case_id != c.case_id
                                             for c in cases.values()),
            "capture_errors": {cid: c.capture_errors for cid, c in cases.items()
                               if c.capture_errors},
            "ignored_fields": dict(ignored_fields),
        },
        "attempts": {s: dict(v) for s, v in attempts.items()},
        "unknown_case_ids": {s: dict(v) for s, v in unknown.items()},
        "cells": cells,
        "paired_primary": paired,
        "date_proof": date_proof,
        "box": score_boxes(cases, first),
        "isbn_self_grade": summarise_self_grade(cases, first),
        "candidate_counts": summarise_candidate_counts(first),
        "decisions": {f: decide(f, cells, params) for f in flows},
        "params": asdict(params),
    }


def score_boxes(cases: dict, first: dict) -> dict:
    """PR-5: per system/flow, Box outcomes over the flow's Box targets
    (A2: targets on cases in the flow's PR-8 universe only), per box
    column and pooled, and the admission verdict: pooled Wilson lower
    bound >= BOX_ADMIT_LOWER on >= BOX_ADMIT_MIN_N targets."""
    targets = load_box_targets(cases)
    pairs = sorted({(s, f) for (s, f, _cid, fld) in first if fld in BOX_ANSWER_FIELDS})
    universes = {f: {c.case_id for c in flow_universe(f, cases, first)}
                 for f in {f for _s, f in pairs}}
    out: dict = {}
    for s, f in pairs:
        per_col = defaultdict(list)
        for cid, col, _fld, box in targets:
            if cid not in universes[f]:
                continue
            oc = score_box(box, first.get((s, f, cid, col), _NO_ROW))
            per_col[col].append(oc)
            per_col["pooled"].append(oc)
        cells = {col: _cell(v) for col, v in per_col.items()}
        pooled = cells.get("pooled", _cell([]))
        lo = pooled["wilson95"][0]
        admitted = (pooled["n"] >= BOX_ADMIT_MIN_N and lo is not None
                    and lo >= BOX_ADMIT_LOWER)
        out.setdefault(s, {})[f] = {
            "cells": cells, "admitted": admitted,
            "admission": {"n": pooled["n"], "min_n": BOX_ADMIT_MIN_N,
                          "wilson_lo": lo, "min_lo": BOX_ADMIT_LOWER}}
    return out


def summarise_self_grade(cases: dict, first: dict) -> dict:
    out: dict = {}
    for (s, f, cid, fld), value in first.items():
        if fld != "isbn13" or is_absent(value):
            continue
        cell = out.setdefault(s, {}).setdefault(f, {
            "read": 0, "valid": 0, "invalid": 0, "labelled": 0,
            "valid_correct": 0, "valid_wrong": 0, "invalid_caught": 0})
        g = isbn_self_grade(value)
        cell["read"] += 1
        cell["valid" if g["valid"] else "invalid"] += 1
        case = cases.get(cid)
        if case and case.photographed and case.truth["isbn13"] and "isbn13" not in case.capture_errors:
            cell["labelled"] += 1
            if not g["valid"]:
                cell["invalid_caught"] += 1
            elif g["isbn13"] == case.truth["isbn13"]:
                cell["valid_correct"] += 1
            else:
                cell["valid_wrong"] += 1
    for flows in out.values():
        for cell in flows.values():
            cell["valid_rate_wilson95"] = wilson(cell["valid"], cell["read"])
    return out


def summarise_candidate_counts(first: dict) -> dict:
    vals = defaultdict(list)
    for (s, f, _cid, fld), value in first.items():
        if fld in MEASURE_FIELDS and not is_absent(value):
            vals[(s, f, fld)].append(int(value))
    out: dict = {}
    for (s, f, fld), v in sorted(vals.items()):
        entry = {"n": len(v), "median": _nearest_rank(v, 0.5),
                 "p90": _nearest_rank(v, 0.9), "p99": _nearest_rank(v, 0.99),
                 "max": max(v)}
        if fld == "subrequests":
            budget = SUBREQUEST_LIMIT - SUBREQUEST_HEADROOM
            entry["over_limit"] = sum(x > SUBREQUEST_LIMIT for x in v)
            entry["over_budget"] = sum(x > budget for x in v)
            entry["move_client_side"] = entry["p99"] > budget or entry["over_limit"] > 0
        out.setdefault(s, {}).setdefault(f, {})[fld] = entry
    # Cap binding: raw > sent on the same case is derivable only per case.
    for (s, f, cid, fld), value in first.items():
        if fld == "candidates_raw" and not is_absent(value):
            sent = first.get((s, f, cid, "candidates_sent"))
            if sent is not None and not is_absent(sent):
                e = out[s][f].setdefault("cap_binding", {"cases": 0, "binding": 0})
                e["cases"] += 1
                e["binding"] += int(value) > int(sent)
    return out


def decide(flow: str, cells: dict, params: DecisionParams) -> dict:
    """PR-7: keep the candidate (Jev) for this flow only if every
    check passes; otherwise the fallback ships."""
    pf = params.primary_field.get(flow)
    cs, fs = params.candidate_system, params.fallback_system
    c = cells.get(cs, {}).get(flow, {}).get(pf)
    b = cells.get(fs, {}).get(flow, {}).get(pf)
    if c is None or b is None:
        return {"verdict": "replace", "ships": fs, "field": pf,
                "reasons": ["not_comparable: candidate or fallback has no rows "
                            f"for primary field {pf!r}"]}
    reasons, checks = [], {}
    n = c["all"]["n"]
    pc, pb = c["all"]["value"] or 0.0, b["all"]["value"] or 0.0
    min_n = params.min_total_n.get(flow, 0)
    checks["total_n"] = {"n": n, "min": min_n, "pass": n >= min_n}
    for st in params.required_strata.get(flow, ()):
        sn = c[st]["n"]
        ok = sn >= params.min_stratum_n[st]
        checks[f"n_{st}"] = {"n": sn, "min": params.min_stratum_n[st], "pass": ok}
    diff = round(pc - pb, 4)
    checks["margin"] = {"candidate": pc, "fallback": pb, "diff": diff,
                        "margin": params.margin, "pass": diff >= params.margin - 1e-9}
    lo = c["all"]["wilson95"][0]
    checks["interval"] = {"candidate_wilson_lo": lo, "fallback_point": pb,
                          "pass": lo is not None and lo > pb}
    for st in PLAN_STRATA:
        sn = c[st]["n"]
        if sn >= params.min_stratum_n[st]:
            sc, sb = c[st]["value"] or 0.0, b[st]["value"] or 0.0
            checks[f"guard_{st}"] = {"candidate": sc, "fallback": sb,
                                     "pass": sc >= sb - params.stratum_margin - 1e-9}
        elif sn > 0:
            checks[f"guard_{st}"] = {"n": sn, "underpowered": True, "pass": True}
    for name, chk in checks.items():
        if not chk["pass"]:
            reasons.append(name)
    keep = not reasons
    return {"verdict": "keep" if keep else "replace", "ships": cs if keep else fs,
            "field": pf, "checks": checks, "reasons": reasons}


# ---------------------------------------------------------------------------
# Reports and one-off checks
# ---------------------------------------------------------------------------

def render(result: dict) -> str:
    lines = []
    inp = result["inputs"]
    lines.append(f"cases: {inp['cases_total']} total, {inp['cases_photographed']} photographed, "
                 f"{len(inp['capture_errors'])} with capture errors; "
                 f"{inp.get('example_rows_skipped', 0)} template EXAMPLE rows skipped")
    dp = result.get("date_proof")
    if dp:
        lines.append(f"date proof: {dp['photos_dated_ok']} photos dated >= {dp['not_before']} "
                     f"({dp['earliest']}..{dp['latest']}); {len(dp['excluded'])} excluded")
    for s, flows in sorted(result["attempts"].items()):
        for f, a in sorted(flows.items()):
            lines.append(f"attempts {s}/{f}: first={a['first']} reasks={a['reasks']} (reasks not scored)")
    cols = ("all", "en", "zh", "adverse", "no_isbn")
    for s, flows in sorted(result["cells"].items()):
        for f, flds in sorted(flows.items()):
            for fld, st in flds.items():
                parts = []
                for col in cols:
                    cl = st[col]
                    if cl["n"]:
                        lo, hi = cl["wilson95"]
                        parts.append(f"{col} {cl['k']}/{cl['n']} [{lo:.2f},{hi:.2f}]")
                lines.append(f"{s:>18} flow {f} {fld:<20} " + "  ".join(parts))
    for s, flows in sorted(result.get("box", {}).items()):
        for f, b in sorted(flows.items()):
            a = b["admission"]
            lines.append(f"BOX {s}/{f}: pooled n={a['n']} wilson_lo={a['wilson_lo']} -> "
                         + ("admitted" if b["admitted"] else "not admitted"))
    for f, d in sorted(result["decisions"].items()):
        lines.append(f"DECISION flow {f} ({d['field']}): {d['verdict']} -> ships {d['ships']}"
                     + (f"  failed: {', '.join(d['reasons'])}" if d["reasons"] else ""))
    return "\n".join(lines)


def selfgrade_check(parquet_path, n: int = 1000, seed: int = 8) -> dict:
    import pyarrow.parquet as pq

    col = pq.read_table(parquet_path, columns=["isbn_13"]).column("isbn_13").to_pylist()
    valid = set()
    for lst in col:
        for raw in lst or []:
            got, _ = canonicalise(raw)
            if got is not None and len(raw.replace("-", "").strip()) == 13:
                valid.add(got)
    pool = sorted(valid)
    sample = random.Random(seed).sample(pool, min(n, len(pool)))
    total = rejected = originals_ok = 0
    escaped = []
    for isbn in sample:
        originals_ok += isbn_self_grade(isbn)["valid"]
        for pos in range(13):
            for d in "0123456789":
                if d == isbn[pos]:
                    continue
                bad = isbn[:pos] + d + isbn[pos + 1:]
                total += 1
                if isbn_self_grade(bad)["valid"]:
                    escaped.append(bad)
                else:
                    rejected += 1
    return {"pool_valid_isbn13": len(pool), "sample": len(sample), "seed": seed,
            "originals_accepted": originals_ok, "corruptions": total,
            "rejected": rejected, "escaped": escaped[:10],
            "prefix_978": sum(s.startswith("978") for s in sample),
            "prefix_979": sum(s.startswith("979") for s in sample),
            "prefix_9787": sum(s.startswith("9787") for s in sample)}


def n_table(ns=(20, 30, 40, 50, 60, 80, 100, 150, 200),
            ps=(0.5, 0.7, 0.8, 0.9, 0.95)) -> list:
    rows = []
    for n in ns:
        row = {"n": n}
        for p in ps:
            lo, hi = wilson(round(p * n), n)
            row[p] = round(hi - lo, 3)
        rows.append(row)
    return rows


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="B-photo scorer (WP-8A)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sc = sub.add_parser("score")
    sc.add_argument("--truth", required=True)
    sc.add_argument("--answers", required=True)
    sc.add_argument("--out")
    sc.add_argument("--candidate", default="jev")
    sc.add_argument("--fallback", default="workers_ai_vision")
    sc.add_argument("--not-before", default=NOT_BEFORE,
                    help="PR-10 earliest allowed captured_at (default: the day "
                         "after the pre-registration commit)")
    sg = sub.add_parser("selfgrade-check")
    sg.add_argument("--parquet", required=True)
    sg.add_argument("--n", type=int, default=1000)
    sg.add_argument("--seed", type=int, default=8)
    sub.add_parser("n-table")
    args = ap.parse_args(argv)

    if args.cmd == "score":
        params = DecisionParams(candidate_system=args.candidate, fallback_system=args.fallback)
        cases, proof, skipped = load_truth(args.truth, not_before=args.not_before)
        result = score(cases, load_answers(args.answers), params, date_proof=proof,
                       examples_skipped=skipped)
        if args.out:
            Path(args.out).write_text(json.dumps(result, ensure_ascii=False, indent=2),
                                      encoding="utf-8")
        print(render(result))
    elif args.cmd == "selfgrade-check":
        print(json.dumps(selfgrade_check(args.parquet, args.n, args.seed), indent=2))
    else:
        rows = n_table()
        ps = [k for k in rows[0] if k != "n"]
        print("n    " + "  ".join(f"p={p:<5}" for p in ps) + "   (Wilson 95% full width)")
        for r in rows:
            print(f"{r['n']:<4} " + "  ".join(f"{r[p]:<7.3f}" for p in ps))
    return 0


if __name__ == "__main__":
    sys.exit(main())
