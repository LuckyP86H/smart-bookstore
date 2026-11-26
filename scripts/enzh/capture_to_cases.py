"""B-shelf capture CSV -> benchmark case file (WP-S1, plan §3.4, §7.1,
§9 Step 8, §16.4 item 5).

One shelf pass, two gold sets: the owner fills ``capture_template.csv``
(one row per physical book) while hand-checking each book and
photographing its copyright page. This script validates that CSV and
converts it to ``$DATA_DIR/parquet/benchmarks/b_shelf.parquet`` with
the benchmark case schema ``enzh_eval.py`` reads
(``benchmarks.CASE_SCHEMA`` plus ``unified_book_number``). The same
CSV is the B-photo truth file that WP-8A's scorer reads directly; this
script never rewrites it.

The column contract (fixed; WP-8A depends on it) is ``COLUMNS`` below.
Rows whose ``case_id`` starts with ``EXAMPLE`` are the template's
synthetic examples and are always rejected.

Conversions (reuse, never copy):

* ``author_keys``  -- ``facets.author_name_key`` of each printed
  author (';'-separated), de-duplicated in order. These are
  printed-name keys, not OL author keys: the shelf, like a merchant
  listing, has none. ``enzh_eval.register_listing_authors`` registers
  them before scoring.
* ``isbn13_printed`` -- validated with ``build_isbn_map.canonicalise``
  (ISBN-10 accepted, check digit enforced). The value is never written
  to the case file: as in ``benchmarks.py``, cases carry no ISBN, and
  ``isbn_masked`` is true when the book has one (withheld) and false
  when the book genuinely has none.
* ``unified_book_number`` -- validated with ``facets.normalize_ubn``;
  written as printed (``Catalogue.case_record`` canonicalises it).
* ``true_edition_key`` / ``true_work_key`` -- accepted as ``OL…M`` /
  ``/books/OL…M`` / an openlibrary.org URL, written in the dump's
  ``/books/…`` / ``/works/…`` form. An empty ``true_work_key`` is the
  decided answer "no reference work" (scored B-open-style); an empty
  ``true_edition_key`` is likewise the DECIDED answer "no reference
  edition" (never "not looked up") -- WP-8A scores it that way.
* ``captured_at`` -- ISO date, required with a photo; the only record
  that a photo post-dates the B-photo pre-registration (WP-8B strips
  EXIF). ``--not-before DATE`` rejects earlier photos.
* ``box_*`` -- optional Box truth for WP-8A (PR-5): ``x0 y0 x1 y1`` as
  fractions of the upright image, one per located printed field.
* Re-shoots -- each photo row has one ``photo_condition``, so a second
  photo of a book is its own row, ``case_id`` = ``<base>-R<n>``, with
  the book-truth columns repeated exactly. Re-shoots are B-photo
  cases only and are not written to the B-shelf case file.

Rejected rows go to ``out/b_shelf_rejected.jsonl`` with every reason
(§4.2 step 5). By default nothing is written when any row is rejected
(a gold set must not silently lose books); ``--allow-rejects`` writes
the valid rows. A summary goes to ``out/b_shelf_capture.json``.

Usage:
    python capture_to_cases.py CAPTURE.csv [--data-dir DIR]
        [--capture-dir DIR] [--skip-photo-check] [--not-before DATE]
        [--allow-rejects]
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath

import pyarrow as pa

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "catalogue"))

import facets  # noqa: E402
from benchmarks import CASE_SCHEMA, write_cases  # noqa: E402
from build_isbn_map import canonicalise  # noqa: E402

COLUMNS = (
    "case_id", "title", "subtitle", "authors", "publish_year",
    "publishers", "number_of_pages", "languages", "isbn13_printed",
    "unified_book_number", "edition_statement", "printing_line",
    "list_price", "true_edition_key", "true_work_key", "photo_file",
    "photo_condition", "captured_at", "box_isbn13",
    "box_unified_book_number", "box_edition_statement",
    "box_printing_line", "notes",
)
# Box truth (WP-8A PR-5): one optional box per located field, in the
# [x0, y0, x1, y1] order score.iou/box_outcome take, written as four
# space-separated fractions of the image width/height (0..1, origin
# top-left, the image as displayed upright -- the frame WP-8B bakes).
BOX_FIELDS = {"box_isbn13": "isbn13_printed",
              "box_unified_book_number": "unified_book_number",
              "box_edition_statement": "edition_statement",
              "box_printing_line": "printing_line"}
# Columns that may differ between a book's row and its re-shoot rows;
# every other column is book truth and must match the base row.
PER_PHOTO_COLUMNS = frozenset(
    {"case_id", "photo_file", "photo_condition", "captured_at", "notes"}
    | set(BOX_FIELDS))
RESHOOT_RE = re.compile(r"^(?P<base>.+)-R(?P<n>[1-9]\d?)$")
PHOTO_CONDITIONS = ("clean", "sideways", "low_light", "other")
PHOTO_EXTENSIONS = (".jpg", ".jpeg", ".png", ".heic", ".webp")
SHELF_SCHEMA = pa.schema(
    list(CASE_SCHEMA) + [("unified_book_number", pa.string())])

_CASE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")


def is_example_case_id(case_id: str) -> bool:
    """The template's synthetic rows: ``case_id`` starts with
    ``EXAMPLE`` (any case). Never a real case; WP-8A's scorer skips
    them by this same rule."""
    return case_id.upper().startswith("EXAMPLE")
_LANG_RE = re.compile(r"^[a-z]{3}$")
_OL_RE = {
    "edition": re.compile(
        r"^(?:https?://(?:www\.)?openlibrary\.org)?(?:/books/)?"
        r"(OL\d+M)(?:/.*)?$"),
    "work": re.compile(
        r"^(?:https?://(?:www\.)?openlibrary\.org)?(?:/works/)?"
        r"(OL\d+W)(?:/.*)?$"),
}
_OL_PREFIX = {"edition": "/books/", "work": "/works/"}
YEAR_MIN = 1400


def split_list(value: str) -> list:
    """';'-separated field -> stripped non-empty items (full-width ；
    accepted, since a Chinese keyboard produces it)."""
    return [p.strip() for p in re.split(r"[;；]", value or "") if p.strip()]


def ol_key(raw: str, kind: str):
    """Canonical OL key (``/books/OL1M`` / ``/works/OL1W``) or None."""
    m = _OL_RE[kind].match(raw.strip())
    return _OL_PREFIX[kind] + m.group(1) if m else None


def parse_int(raw: str, field: str, errors: list, lo=None, hi=None):
    raw = (raw or "").strip()
    if not raw:
        return None
    if not re.fullmatch(r"\d+", raw):
        errors.append(f"{field}: not a whole number: {raw!r}")
        return None
    v = int(raw)
    if (lo is not None and v < lo) or (hi is not None and v > hi):
        errors.append(f"{field}: {v} outside {lo}..{hi}")
        return None
    return v


def parse_box(raw: str):
    """'x0 y0 x1 y1' (fractions 0..1) -> [x0, y0, x1, y1], or a reason."""
    parts = raw.replace(",", " ").split()
    if len(parts) != 4:
        return None, "needs four numbers 'x0 y0 x1 y1'"
    try:
        x0, y0, x1, y1 = (float(p) for p in parts)
    except ValueError:
        return None, "not numbers"
    if not all(0.0 <= v <= 1.0 for v in (x0, y0, x1, y1)):
        return None, "values must be fractions of the image, 0..1"
    if not (x0 < x1 and y0 < y1):
        return None, "needs x0 < x1 and y0 < y1 (top-left, bottom-right)"
    return [x0, y0, x1, y1], None


def parse_captured_at(raw: str):
    """ISO 8601 date or date-time -> date, or None."""
    try:
        return datetime.fromisoformat(raw.replace("Z", "+00:00")).date()
    except ValueError:
        return None


def validate_row(row: dict, capture_dir: Path | None,
                 this_year: int, not_before=None,
                 today=None) -> tuple[dict | None, list]:
    """One CSV row -> (case dict, []) or (None, [reasons])."""
    errors: list = []
    get = {k: (row.get(k) or "").strip() for k in COLUMNS}
    case_id = get["case_id"]
    if is_example_case_id(case_id):
        return None, ["example row: delete the template's EXAMPLE rows "
                      "before converting"]
    if not _CASE_ID_RE.match(case_id):
        errors.append("case_id: required; letters, digits, '_', '-', "
                      "'.' only, at most 64 characters")
    if not get["title"]:
        errors.append("title: required")
    authors = split_list(get["authors"])
    author_keys: list = []
    for a in authors:
        k = facets.author_name_key(a)
        if not k:
            errors.append(f"authors: {a!r} has no letters after "
                          "normalisation")
        elif k not in author_keys:
            author_keys.append(k)
    year = parse_int(get["publish_year"], "publish_year", errors,
                     YEAR_MIN, this_year + 1)
    pages = parse_int(get["number_of_pages"], "number_of_pages", errors,
                      1, 20000)
    languages = [lang.lower() for lang in split_list(get["languages"])]
    if not languages:
        errors.append("languages: required (ISO 639 three-letter "
                      "codes, e.g. eng or chi)")
    for lang in languages:
        if not _LANG_RE.match(lang):
            errors.append(f"languages: {lang!r} is not a three-letter "
                          "code")
    isbn_raw = get["isbn13_printed"]
    if isbn_raw:
        canonical, reason = canonicalise(isbn_raw)
        if canonical is None:
            errors.append(f"isbn13_printed: {isbn_raw!r} invalid "
                          f"({reason}); re-check the page")
    ubn = get["unified_book_number"]
    if ubn and facets.normalize_ubn(ubn) is None:
        errors.append(f"unified_book_number: {ubn!r} is not 统一书号-"
                      "shaped (class·serial, e.g. 10019·3050)")
    edition_key = work_key = None
    if get["true_edition_key"]:
        edition_key = ol_key(get["true_edition_key"], "edition")
        if edition_key is None:
            errors.append(f"true_edition_key: {get['true_edition_key']!r} "
                          "is not an OL edition key (OL…M)")
    if get["true_work_key"]:
        work_key = ol_key(get["true_work_key"], "work")
        if work_key is None:
            errors.append(f"true_work_key: {get['true_work_key']!r} is "
                          "not an OL work key (OL…W)")
    elif get["true_edition_key"]:
        errors.append("true_work_key: empty while true_edition_key is "
                      "set; give the edition's work, or clear both for "
                      "'no reference work'")
    photo, cond = get["photo_file"], get["photo_condition"]
    if photo:
        pp = PurePosixPath(photo.replace("\\", "/"))
        if pp.is_absolute() or ".." in pp.parts:
            errors.append("photo_file: must be a path inside the "
                          "capture folder (no absolute path, no '..')")
        elif pp.suffix.lower() not in PHOTO_EXTENSIONS:
            errors.append(f"photo_file: extension {pp.suffix!r} not one "
                          f"of {', '.join(PHOTO_EXTENSIONS)}")
        elif capture_dir is not None and not (capture_dir / pp).is_file():
            errors.append(f"photo_file: {photo!r} not found under "
                          f"{capture_dir}")
        if cond not in PHOTO_CONDITIONS:
            errors.append("photo_condition: required when photo_file is "
                          f"set; one of {'|'.join(PHOTO_CONDITIONS)}")
    elif cond:
        errors.append("photo_condition: set but photo_file is empty")
    captured = get["captured_at"]
    if captured:
        day = parse_captured_at(captured)
        today = today or datetime.now(timezone.utc).date()
        if day is None:
            errors.append(f"captured_at: {captured!r} is not an ISO date "
                          "(YYYY-MM-DD, optionally with a time)")
        elif day > today:
            errors.append(f"captured_at: {captured!r} is in the future")
        elif not_before is not None and day < not_before:
            errors.append(f"captured_at: {captured!r} is before "
                          f"{not_before.isoformat()} (the B-photo "
                          "pre-registration must come first)")
    elif photo:
        errors.append("captured_at: required when photo_file is set (it "
                      "is the only record that the photo post-dates the "
                      "B-photo pre-registration; EXIF is stripped)")
    for box_col, field in BOX_FIELDS.items():
        if not get[box_col]:
            continue
        if not photo:
            errors.append(f"{box_col}: set but photo_file is empty")
            continue
        if not get[field]:
            errors.append(f"{box_col}: set but {field} is empty (a box "
                          "marks where that printed value is)")
            continue
        _box, why = parse_box(get[box_col])
        if why:
            errors.append(f"{box_col}: {get[box_col]!r} {why}")
    if get["list_price"] and not re.fullmatch(
            r"[^\d]{0,4}\d+(?:\.\d{1,2})?[^\d]{0,4}", get["list_price"]):
        errors.append(f"list_price: {get['list_price']!r} not a price")
    if errors:
        return None, errors
    return {
        "case_id": case_id,
        "title": get["title"],
        "subtitle": get["subtitle"] or None,
        "author_keys": author_keys,
        "publish_year": year,
        "publishers": split_list(get["publishers"]),
        "number_of_pages": pages,
        "languages": languages,
        "true_edition_key": edition_key,
        "true_work_key": work_key,
        "isbn_masked": bool(isbn_raw),
        "unified_book_number": ubn or None,
    }, []


def read_capture(path: Path) -> tuple[list, list]:
    """Return (rows as (line_no, dict), file-level errors)."""
    with open(path, encoding="utf-8-sig", newline="") as fh:
        reader = csv.DictReader(fh)
        header = [h.strip() for h in (reader.fieldnames or [])]
        missing = [c for c in COLUMNS if c not in header]
        unknown = [h for h in header if h not in COLUMNS]
        if missing or unknown or len(set(header)) != len(header):
            return [], [f"header must be exactly the contract columns; "
                        f"missing={missing} unknown={unknown}"]
        reader.fieldnames = header
        rows = []
        for row in reader:
            if None in row:
                rows.append((reader.line_num, {"__extra__": row[None]}))
                continue
            if not any((v or "").strip() for v in row.values()):
                continue  # blank line
            rows.append((reader.line_num, row))
        return rows, []


def convert(csv_path: Path, capture_dir: Path | None,
            this_year: int | None = None, not_before=None,
            today=None) -> dict:
    """Validate every row.

    Returns {cases, reshoots, rejected, file_errors}. A re-shoot row
    (``case_id`` = ``<base case_id>-R<n>``) is a second photo of a book
    already in the file: it must carry a photo, and every book-truth
    column must equal its base row's. It is a B-photo case only; it is
    never written to b_shelf.parquet (one physical book = one B-shelf
    case)."""
    this_year = this_year or datetime.now(timezone.utc).year
    rows, file_errors = read_capture(csv_path)
    cases, reshoots, rejected, seen = [], [], [], {}
    valid_raw: dict = {}
    pending_reshoots = []
    for line, row in rows:
        if "__extra__" in row:
            rejected.append({"line": line, "case_id": None,
                             "reasons": ["more fields than the header "
                                         "(an unquoted comma?)"],
                             "row": row})
            continue
        case, errors = validate_row(row, capture_dir, this_year,
                                    not_before, today)
        cid = (row.get("case_id") or "").strip()
        if case is not None and cid in seen:
            case, errors = None, [f"case_id: duplicate of line {seen[cid]}"]
        if case is None:
            rejected.append({"line": line, "case_id": cid or None,
                             "reasons": errors, "row": row})
            continue
        seen[cid] = line
        if RESHOOT_RE.match(cid):
            pending_reshoots.append((line, row, case))
            continue
        valid_raw[cid] = row
        cases.append(case)
    for line, row, case in pending_reshoots:
        cid = case["case_id"]
        base_id = RESHOOT_RE.match(cid).group("base")
        errors = []
        base = valid_raw.get(base_id)
        if base is None:
            errors.append(f"case_id: re-shoot of {base_id!r}, which is "
                          "not a valid row in this file")
        else:
            for col in COLUMNS:
                if col in PER_PHOTO_COLUMNS:
                    continue
                if (row.get(col) or "").strip() != \
                        (base.get(col) or "").strip():
                    errors.append(f"{col}: re-shoot must repeat the "
                                  f"base row {base_id!r} exactly")
        if not (row.get("photo_file") or "").strip():
            errors.append("photo_file: a re-shoot row needs its photo")
        if errors:
            rejected.append({"line": line, "case_id": cid,
                             "reasons": errors, "row": row})
            continue
        reshoots.append(cid)
    return {"cases": cases, "reshoots": reshoots, "rejected": rejected,
            "file_errors": file_errors}


def default_data_dir() -> Path:
    env = os.environ.get("DATA_DIR")
    if env:
        return Path(env).expanduser()
    return (Path.home() / "workspace" / "review-scratch"
            / "smart-bookstore-p4-data")


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("csv", type=Path)
    parser.add_argument("--data-dir", type=Path, default=None)
    parser.add_argument("--capture-dir", type=Path, default=None,
                        help="folder photo_file paths are relative to "
                             "(default: the CSV's folder)")
    parser.add_argument("--skip-photo-check", action="store_true",
                        help="do not require photo files to exist here")
    parser.add_argument("--not-before", default=None,
                        help="reject photos whose captured_at is before "
                             "this ISO date (the B-photo "
                             "pre-registration's commit date)")
    parser.add_argument("--allow-rejects", action="store_true",
                        help="write the valid rows even if some rows "
                             "are rejected")
    args = parser.parse_args(argv)
    data_dir = (args.data_dir or default_data_dir()).expanduser()
    capture_dir = None if args.skip_photo_check else (
        args.capture_dir or args.csv.resolve().parent)
    not_before = None
    if args.not_before:
        not_before = parse_captured_at(args.not_before)
        if not_before is None:
            print(f"error: --not-before {args.not_before!r} is not an "
                  "ISO date", file=sys.stderr)
            return 2
    result = convert(args.csv, capture_dir, not_before=not_before)
    if result["file_errors"]:
        for e in result["file_errors"]:
            print(f"error: {e}", file=sys.stderr)
        return 2
    out_dir = data_dir / "out"
    out_dir.mkdir(parents=True, exist_ok=True)
    rej_path = out_dir / "b_shelf_rejected.jsonl"
    with open(rej_path, "w", encoding="utf-8") as fh:
        for r in result["rejected"]:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")
    cases = result["cases"]
    n_rej = len(result["rejected"])
    for r in result["rejected"]:
        print(f"rejected line {r['line']} ({r['case_id']}): "
              + "; ".join(r["reasons"]), file=sys.stderr)
    written = None
    if cases and (n_rej == 0 or args.allow_rejects):
        bench_dir = data_dir / "parquet" / "benchmarks"
        bench_dir.mkdir(parents=True, exist_ok=True)
        written = bench_dir / "b_shelf.parquet"
        write_cases(cases, SHELF_SCHEMA, written)
    summary = {
        "generated_at": datetime.now(timezone.utc).strftime(
            "%Y-%m-%dT%H:%M:%SZ"),
        "capture_csv": str(args.csv),
        "capture_csv_sha256": hashlib.sha256(
            args.csv.read_bytes()).hexdigest(),
        "rows_accepted": len(cases),
        "rows_rejected": n_rej,
        "present_answer_cases": sum(1 for c in cases if c["true_work_key"]),
        "reshoot_rows_photo_only": len(result["reshoots"]),
        "not_before": args.not_before,
        "absent_answer_cases": sum(1 for c in cases
                                   if not c["true_work_key"]),
        "with_isbn": sum(1 for c in cases if c["isbn_masked"]),
        "with_ubn": sum(1 for c in cases if c["unified_book_number"]),
        "photo_check": capture_dir is not None,
        "written": str(written) if written else None,
        "rejected_file": str(rej_path),
    }
    (out_dir / "b_shelf_capture.json").write_text(
        json.dumps(summary, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8")
    print(json.dumps(summary, indent=2, ensure_ascii=False))
    if written is None:
        print("b_shelf.parquet NOT written"
              + (" (rows rejected; fix them or pass --allow-rejects)"
                 if n_rej else " (no valid rows)"), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
