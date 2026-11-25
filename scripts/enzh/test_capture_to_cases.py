"""Tests for the B-shelf capture converter (WP-S1).

Every row here is a SYNTHETIC TEST FIXTURE: invented titles, invented
OL keys, written to pytest's tmp_path only. None of it is B-shelf
data and none of it is ever written to a data dir.

    $VENV/bin/python -m pytest scripts/enzh -q
"""

from __future__ import annotations

import csv
from datetime import date
import json
import sys
from pathlib import Path

import pyarrow.parquet as pq

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "catalogue"))

import capture_to_cases as cc  # noqa: E402
import facets  # noqa: E402
from benchmarks import CASE_SCHEMA  # noqa: E402

TEMPLATE = HERE / "capture_template.csv"


TODAY = date(2027, 1, 1)


def _row(**over) -> dict:
    base = {c: "" for c in cc.COLUMNS}
    base.update({"case_id": "S-001", "title": "Synthetic Fixture Title",
                 "authors": "Ann Example", "languages": "eng",
                 "true_work_key": "OL1W"})
    base.update(over)
    return base


def _write(path: Path, rows: list, header=cc.COLUMNS) -> Path:
    with open(path, "w", encoding="utf-8", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=list(header))
        w.writeheader()
        for r in rows:
            w.writerow(r)
    return path


# -- the contract ----------------------------------------------------------

def test_template_header_is_the_contract() -> None:
    with open(TEMPLATE, encoding="utf-8") as fh:
        header = next(csv.reader(fh))
    assert tuple(header) == cc.COLUMNS
    assert len(cc.COLUMNS) == 23
    # WP-8A's REQUIRED_COLUMNS (the original 18) are all still present
    for col in ("case_id", "isbn13_printed", "unified_book_number",
                "edition_statement", "printing_line", "true_edition_key",
                "true_work_key", "photo_file", "photo_condition"):
        assert col in cc.COLUMNS


def test_template_example_rows_always_rejected(tmp_path) -> None:
    res = cc.convert(TEMPLATE, None)
    assert res["file_errors"] == []
    assert res["cases"] == []
    assert len(res["rejected"]) == 4
    assert all("example row" in r["reasons"][0] for r in res["rejected"])


def test_template_examples_are_otherwise_valid(tmp_path) -> None:
    """The examples model the shapes (EN+ISBN with boxes, ZH 统一书号
    no ISBN, its re-shoot, no reference work); renamed, each passes."""
    with open(TEMPLATE, encoding="utf-8") as fh:
        rows = list(csv.DictReader(fh))
    for r in rows:
        r["case_id"] = r["case_id"].replace("EXAMPLE", "T")
    res = cc.convert(_write(tmp_path / "c.csv", rows), None, today=TODAY)
    assert res["rejected"] == [], res["rejected"]
    en, zh, local = res["cases"]
    assert res["reshoots"] == ["T-002-R1"]  # photo-only, not a case
    assert en["isbn_masked"] is True and en["unified_book_number"] is None
    assert zh["isbn_masked"] is False
    assert facets.normalize_ubn(zh["unified_book_number"]) == "10019.3050"
    assert zh["true_edition_key"] is None
    assert zh["author_keys"] == ["张三", "李四"]
    assert local["true_work_key"] is None and local["true_edition_key"] is None


# -- conversion ------------------------------------------------------------

def test_converted_fields_and_keys(tmp_path) -> None:
    rows = [_row(case_id="S-1", authors="Ann  Example; ann example;曹雪芹",
                 publish_year="1999", number_of_pages="320",
                 publishers="Pub A；Pub B", languages="ENG;chi",
                 isbn13_printed="0-306-40615-2",
                 true_edition_key="https://openlibrary.org/books/OL7M/x",
                 true_work_key="/works/OL9W")]
    res = cc.convert(_write(tmp_path / "c.csv", rows), None)
    (c,) = res["cases"]
    # author keys via facets, de-duplicated after normalisation
    assert c["author_keys"] == [facets.author_name_key("Ann Example"),
                                "曹雪芹"]
    assert c["publishers"] == ["Pub A", "Pub B"]
    assert c["languages"] == ["eng", "chi"]
    assert c["true_edition_key"] == "/books/OL7M"
    assert c["true_work_key"] == "/works/OL9W"
    # the ISBN is validated but never carried into the case
    assert c["isbn_masked"] is True
    assert "0306406152" not in json.dumps(c)


def test_rejections_with_reasons(tmp_path) -> None:
    rows = [
        _row(case_id="bad-isbn", isbn13_printed="978-0-306-40615-8"),
        _row(case_id="bad-ubn", unified_book_number="12345"),
        _row(case_id="bad-year", publish_year="19x9"),
        _row(case_id="bad-lang", languages="english"),
        _row(case_id="no-title", title=""),
        _row(case_id="ed-no-work", true_edition_key="OL1M",
             true_work_key=""),
        _row(case_id="bad-work", true_work_key="OL1M"),
        _row(case_id="photo-no-cond", photo_file="photos/a.jpg"),
        _row(case_id="cond-no-photo", photo_condition="clean"),
        _row(case_id="photo-escape", photo_file="../a.jpg",
             photo_condition="clean"),
        _row(case_id="bad-cond", photo_file="photos/a.jpg",
             photo_condition="blurry"),
        _row(case_id="ok"),
        _row(case_id="ok"),  # duplicate
    ]
    res = cc.convert(_write(tmp_path / "c.csv", rows), None)
    by_id = {r["case_id"]: " ".join(r["reasons"]) for r in res["rejected"]}
    assert "bad_checksum" in by_id["bad-isbn"]
    assert "统一书号" in by_id["bad-ubn"]
    assert "publish_year" in by_id["bad-year"]
    assert "languages" in by_id["bad-lang"]
    assert "title" in by_id["no-title"]
    assert "true_work_key" in by_id["ed-no-work"]
    assert "OL work key" in by_id["bad-work"]
    assert "photo_condition" in by_id["photo-no-cond"]
    assert "photo_file is empty" in by_id["cond-no-photo"]
    assert "inside the capture folder" in by_id["photo-escape"]
    assert "photo_condition" in by_id["bad-cond"]
    assert "duplicate" in by_id["ok"]
    assert [c["case_id"] for c in res["cases"]] == ["ok"]


def test_photo_existence_checked_against_capture_dir(tmp_path) -> None:
    (tmp_path / "photos").mkdir()
    (tmp_path / "photos" / "S-1.jpg").write_bytes(b"\xff\xd8synthetic")
    rows = [_row(case_id="S-1", photo_file="photos/S-1.jpg",
                 photo_condition="low_light", captured_at="2026-11-20"),
            _row(case_id="S-2", photo_file="photos/S-2.jpg",
                 photo_condition="clean")]
    res = cc.convert(_write(tmp_path / "c.csv", rows), tmp_path)
    assert [c["case_id"] for c in res["cases"]] == ["S-1"]
    assert "not found" in res["rejected"][0]["reasons"][0]


def test_bad_header_is_a_file_error(tmp_path) -> None:
    hdr = [c for c in cc.COLUMNS if c != "printing_line"] + ["extra"]
    path = _write(tmp_path / "c.csv", [], header=hdr)
    res = cc.convert(path, None)
    assert res["file_errors"] and "printing_line" in res["file_errors"][0]


def test_main_writes_schema_and_refuses_on_rejects(tmp_path) -> None:
    data = tmp_path / "data"
    good = _write(tmp_path / "good.csv", [
        _row(case_id="S-1", unified_book_number="10019·3050",
             true_work_key=""),
        _row(case_id="S-2", isbn13_printed="9780306406157")])
    assert cc.main([str(good), "--data-dir", str(data),
                    "--skip-photo-check"]) == 0
    table = pq.read_table(data / "parquet" / "benchmarks" / "b_shelf.parquet")
    assert table.schema.equals(cc.SHELF_SCHEMA)
    # exactly the benchmark case schema enzh_eval reads, + UBN
    assert list(table.schema.names) == list(CASE_SCHEMA.names) + [
        "unified_book_number"]
    for f in CASE_SCHEMA:
        assert table.schema.field(f.name).type == f.type
    rows = table.to_pylist()
    assert rows[0]["true_work_key"] is None
    assert rows[1]["isbn_masked"] is True
    summary = json.loads((data / "out" / "b_shelf_capture.json").read_text())
    assert summary["absent_answer_cases"] == 1
    assert summary["present_answer_cases"] == 1

    data2 = tmp_path / "data2"
    bad = _write(tmp_path / "bad.csv", [_row(case_id="S-1"),
                                        _row(case_id="S-2", title="")])
    assert cc.main([str(bad), "--data-dir", str(data2),
                    "--skip-photo-check"]) == 1
    assert not (data2 / "parquet" / "benchmarks" / "b_shelf.parquet").exists()
    rej = [json.loads(line) for line in
           (data2 / "out" / "b_shelf_rejected.jsonl").read_text().splitlines()]
    assert rej[0]["case_id"] == "S-2" and "title" in rej[0]["reasons"][0]
    assert cc.main([str(bad), "--data-dir", str(data2),
                    "--skip-photo-check", "--allow-rejects"]) == 0
    assert pq.read_table(data2 / "parquet" / "benchmarks"
                         / "b_shelf.parquet").num_rows == 1


def test_utf8_bom_accepted(tmp_path) -> None:
    path = _write(tmp_path / "c.csv", [_row()])
    path.write_bytes(b"\xef\xbb\xbf" + path.read_bytes())
    assert len(cc.convert(path, None)["cases"]) == 1


# -- WP-8A follow-up: captured_at, Box truth, re-shoots, edition key -------

def _photo(**over) -> dict:
    base = dict(photo_file="photos/S-1.jpg", photo_condition="clean",
                captured_at="2026-12-02")
    base.update(over)
    return _row(**base)


def test_captured_at_rules(tmp_path) -> None:
    rows = [_photo(case_id="ok"),
            _photo(case_id="ok-time", captured_at="2026-12-02T10:15:00Z"),
            _photo(case_id="missing", captured_at=""),
            _photo(case_id="bad", captured_at="02/12/2026"),
            _photo(case_id="future", captured_at="2027-06-01"),
            _photo(case_id="early", captured_at="2026-11-01"),
            _row(case_id="no-photo-date", captured_at="2026-12-02")]
    res = cc.convert(_write(tmp_path / "c.csv", rows), None, today=TODAY,
                     not_before=date(2026, 11, 26))
    by_id = {r["case_id"]: " ".join(r["reasons"]) for r in res["rejected"]}
    assert set(by_id) == {"missing", "bad", "future", "early"}
    assert "required when photo_file" in by_id["missing"]
    assert "ISO date" in by_id["bad"]
    assert "future" in by_id["future"]
    assert "pre-registration" in by_id["early"]
    assert {c["case_id"] for c in res["cases"]} == {"ok", "ok-time",
                                                    "no-photo-date"}


def test_box_truth_rules(tmp_path) -> None:
    isbn = "9780306406157"
    rows = [_photo(case_id="ok", isbn13_printed=isbn,
                   box_isbn13="0.1 0.7 0.6 0.76",
                   printing_line="1 2 3", box_printing_line="0,0.8,1,0.9"),
            _photo(case_id="three", isbn13_printed=isbn,
                   box_isbn13="0.1 0.7 0.6"),
            _photo(case_id="range", isbn13_printed=isbn,
                   box_isbn13="0.1 0.7 1.6 0.8"),
            _photo(case_id="order", isbn13_printed=isbn,
                   box_isbn13="0.6 0.7 0.1 0.8"),
            _photo(case_id="no-value", box_edition_statement="0 0 1 1"),
            _row(case_id="no-photo", unified_book_number="10019·3050",
                 box_unified_book_number="0 0 1 1")]
    res = cc.convert(_write(tmp_path / "c.csv", rows), None, today=TODAY)
    by_id = {r["case_id"]: " ".join(r["reasons"]) for r in res["rejected"]}
    assert set(by_id) == {"three", "range", "order", "no-value", "no-photo"}
    assert "four numbers" in by_id["three"]
    assert "0..1" in by_id["range"]
    assert "x0 < x1" in by_id["order"]
    assert "edition_statement is empty" in by_id["no-value"]
    assert "photo_file is empty" in by_id["no-photo"]
    # parsed boxes are in score.iou's [x0, y0, x1, y1] order
    assert cc.parse_box("0,0.8,1,0.9") == ([0.0, 0.8, 1.0, 0.9], None)


def test_reshoot_rows(tmp_path) -> None:
    isbn = "9780306406157"
    rows = [_photo(case_id="S-1", isbn13_printed=isbn),
            _photo(case_id="S-1-R1", isbn13_printed=isbn,
                   photo_file="photos/S-1-R1.jpg",
                   photo_condition="low_light", notes="dim lamp"),
            _photo(case_id="S-1-R2", isbn13_printed="0306406152",
                   photo_file="photos/S-1-R2.jpg"),  # truth text differs
            _photo(case_id="S-1-R3", isbn13_printed=isbn,
                   photo_file="", photo_condition="", captured_at=""),
            _photo(case_id="S-9-R1", photo_file="photos/x.jpg")]
    res = cc.convert(_write(tmp_path / "c.csv", rows), None, today=TODAY)
    assert [c["case_id"] for c in res["cases"]] == ["S-1"]
    assert res["reshoots"] == ["S-1-R1"]
    by_id = {r["case_id"]: " ".join(r["reasons"]) for r in res["rejected"]}
    assert set(by_id) == {"S-1-R2", "S-1-R3", "S-9-R1"}
    assert "isbn13_printed" in by_id["S-1-R2"]
    assert "needs its photo" in by_id["S-1-R3"]
    assert "not a valid row" in by_id["S-9-R1"]


def test_empty_edition_key_is_decided_no_reference_edition(tmp_path) -> None:
    res = cc.convert(_write(tmp_path / "c.csv", [
        _row(case_id="S-1", true_edition_key="", true_work_key="OL5W")]),
        None)
    (c,) = res["cases"]
    assert c["true_edition_key"] is None
    assert c["true_work_key"] == "/works/OL5W"
    assert "no reference edition" in " ".join(cc.__doc__.split())
