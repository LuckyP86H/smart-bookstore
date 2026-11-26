"""pytest suite for score.py (WP-8A). Synthetic fixtures only; no
dependency on the data directory."""

from __future__ import annotations

import csv
import json
import random
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import score  # noqa: E402
from score import (  # noqa: E402
    DecisionParams, canonicalise, isbn_self_grade, score_field, wilson,
)

# ---------------------------------------------------------------------------
# Fixture helpers
# ---------------------------------------------------------------------------


def make_row(case_id, **kw):
    row = {c: "" for c in score.REQUIRED_COLUMNS}
    row.update(case_id=case_id, title="T", languages="eng", photo_file=f"{case_id}.jpg",
               photo_condition="clean", captured_at="2026-12-01")
    row.update(kw)
    return row


def write_csv(path, rows):
    with open(path, "w", newline="", encoding="utf-8") as fh:
        w = csv.DictWriter(fh, fieldnames=list(score.REQUIRED_COLUMNS))
        w.writeheader()
        w.writerows(rows)


def write_jsonl(path, rows):
    with open(path, "w", encoding="utf-8") as fh:
        for r in rows:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")


def ans(system, flow, case_id, field, value, attempt=1):
    return {"system": system, "flow": flow, "case_id": case_id, "field": field,
            "value": value, "attempt": attempt}


def valid_isbn13s(count, seed=13):
    """Generate valid ISBN-13s without a local check-digit function:
    try every final digit and keep the one canonicalise accepts."""
    rng = random.Random(seed)
    out = []
    while len(out) < count:
        prefix = rng.choice(["978", "979"]) + "".join(rng.choice("0123456789") for _ in range(9))
        good = [prefix + d for d in "0123456789" if canonicalise(prefix + d)[0]]
        assert len(good) == 1
        out.append(good[0])
    return out


# ---------------------------------------------------------------------------
# Normalisation and per-field rules
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("truth,answer,expected", [
    ("人民文学出版社", "人民文學出版社", "exact"),          # OpenCC t2s
    ("Penguin Books", "ＰＥＮＧＵＩＮ　ＢＯＯＫＳ", "exact"),   # NFKC full-width
    ("Penguin Books", "penguin books.", "exact"),          # case + punctuation
    ("Penguin Books", "Penguin", "partial"),
    ("生活·读书·新知三联书店", "生活读书新知三联书店", "exact"),  # P* stripped
    ("A Press;B Press", "B Press; A Press", "exact"),      # co-publisher set
    ("A Press;B Press", "A Press", "partial"),
    ("Penguin Books", "Faber", "wrong"),
])
def test_publisher(truth, answer, expected):
    assert score_field("publisher", truth, answer) == expected


@pytest.mark.parametrize("truth,answer,expected", [
    ("第2版", "第二版", "exact"),
    ("第二版", "第貳版", "wrong"),  # 貳 is not a numeral facets reads -> no key
    ("修订版", "修訂版", "exact"),
    ("2005年1月第1版", "第1版", "exact"),     # same facets key ed:1
    ("第2版", "第3版", "wrong"),
    ("Second edition", "second edition", "exact"),
    ("Second edition", "2nd edition", "wrong"),  # transcription, not interpretation
    ("Revised and expanded", "Revised", "exact"),  # both key ed:revised
])
def test_edition_statement(truth, answer, expected):
    assert score_field("edition_statement", truth, answer) == expected


@pytest.mark.parametrize("truth,answer,expected", [
    ("10 9 8 7 6", "6", "exact"),
    ("10 9 8 7 6", "10 9 8 7 6", "exact"),
    ("10 9 8 7 6", "10 9 8 7", "partial"),     # partial read, min differs
    ("1 3 5 7 9 10 8 6 4 2", "1", "exact"),
    ("08 07 06 05 04 5 4 3 2 1", "1", "exact"),  # year group dropped
    ("2001年5月第3次印刷", "2001年5月第三次印刷", "exact"),
    ("2001年5月第3次印刷", "第3次印刷", "exact"),
    ("2001年5月第3次印刷", "2001年5月第4次印刷", "partial"),  # same date
    ("2001年5月北京第3次印刷", "2001年5月北京第3次印刷", "exact"),
    ("2001年5月第3次印刷", "2002年6月第4次印刷", "wrong"),
    ("First printing", "first printing", "exact"),  # string fallback
    ("First printing", "1", "wrong"),
])
def test_printing_line(truth, answer, expected):
    assert score_field("printing_line", truth, answer) == expected


def test_isbn_year_ubn_keys():
    assert score_field("isbn13", "9787020002207", "978-7-02-000220-7") == "exact"
    assert score_field("isbn13", "9780306406157", "0-306-40615-2") == "exact"  # ISBN-10 read
    assert score_field("isbn13", "9787020002207", "9787020002208") == "wrong"
    assert score_field("year", "2001", "2001年") == "exact"
    assert score_field("year", "2001", "２００１") == "exact"
    assert score_field("year", "2001", "2002") == "wrong"
    assert score_field("year", "2001", "民国九十年") == "wrong"
    assert score_field("unified_book_number", "10019·2891", "10019.2891") == "exact"
    assert score_field("unified_book_number", "10019·2891", "10019.2892") == "partial"
    assert score_field("unified_book_number", "10019·2891", "1001928") == "wrong"
    assert score_field("edition_key", "/books/OL1M", "OL1M") == "exact"
    assert score_field("work_key", "/works/OL1W", "/works/OL2W") == "wrong"


def test_absent_rules():
    assert score_field("isbn13", None, None) == "exact"
    assert score_field("isbn13", None, "none") == "exact"
    assert score_field("isbn13", None, "无") == "exact"
    assert score_field("isbn13", None, "9787020002207") == "hallucination"
    assert score_field("isbn13", "9787020002207", "") == "miss"
    assert score_field("isbn13", "9787020002207") == "no_answer"
    assert score_field("isbn13", None) == "no_answer"  # no row is never exact


# ---------------------------------------------------------------------------
# Loading, first-attempt rule, strata
# ---------------------------------------------------------------------------


def test_truth_loading_and_strata(tmp_path):
    rows = [
        make_row("en1", isbn13_printed="978-7-02-000220-7"),
        make_row("zh1", languages="chi", isbn13_printed="", unified_book_number="10019·2891",
                 photo_condition="sideways"),
        make_row("zh2", languages="zho;eng", isbn13_printed="", photo_condition="low_light"),
        make_row("bad", isbn13_printed="9787020002208", publish_year="二〇〇一"),
        make_row("nophoto", photo_file=""),
    ]
    p = tmp_path / "cap.csv"
    write_csv(p, rows)
    cases = score.load_truth(p)[0]
    assert cases["en1"].strata == {"all", "en"}
    assert cases["zh1"].strata == {"all", "zh", "adverse", "no_isbn", "no_isbn_ubn"}
    assert cases["zh2"].strata == {"all", "zh", "adverse", "no_isbn", "no_isbn_no_ubn"}
    assert set(cases["bad"].capture_errors) == {"isbn13", "year"}
    assert not cases["nophoto"].photographed
    assert cases["en1"].truth["isbn13"] == "9787020002207"


def test_truth_missing_column(tmp_path):
    p = tmp_path / "cap.csv"
    p.write_text("case_id,title\nx,y\n", encoding="utf-8")
    with pytest.raises(ValueError, match="missing columns"):
        score.load_truth(p)


def test_first_attempt_only(tmp_path):
    p = tmp_path / "cap.csv"
    write_csv(p, [make_row("c1", isbn13_printed="9787020002207")])
    cases = score.load_truth(p)[0]
    answers = [
        ans("jev", "a", "c1", "isbn13", "9787020002208", attempt=1),  # wrong
        ans("jev", "a", "c1", "isbn13", "9787020002207", attempt=2),  # right, re-ask
        ans("jev", "a", "c1", "isbn13", "9787020002207", attempt=3),
    ]
    res = score.score(cases, answers)
    cell = res["cells"]["jev"]["a"]["isbn13"]["all"]
    assert (cell["k"], cell["n"], cell["wrong"]) == (0, 1, 1)
    assert res["attempts"]["jev"]["a"] == {"first": 1, "reasks": 2}
    with pytest.raises(ValueError, match="duplicate first-attempt"):
        score.score(cases, answers + [ans("jev", "a", "c1", "isbn13", "x")])


def test_attempt_validation(tmp_path):
    p = tmp_path / "a.jsonl"
    write_jsonl(p, [ans("jev", "a", "c1", "isbn13", "x", attempt=0)])
    with pytest.raises(ValueError, match="attempt"):
        score.load_answers(p)


def test_per_stratum_math(tmp_path):
    rows, answers = [], []
    # 6 EN cases, 4 correct; 4 ZH cases, 1 correct; cases en0/zh0 sideways.
    for i in range(6):
        rows.append(make_row(f"en{i}", publishers="Penguin Books",
                             photo_condition="sideways" if i == 0 else "clean"))
        answers.append(ans("jev", "a", f"en{i}", "publisher", "Penguin Books" if i < 4 else "Faber"))
    for i in range(4):
        rows.append(make_row(f"zh{i}", languages="zho", publishers="中华书局",
                             photo_condition="sideways" if i == 0 else "clean"))
        if i > 0:  # zh0 gets no row -> no_answer
            answers.append(ans("jev", "a", f"zh{i}", "publisher", "中華書局" if i == 1 else "三联"))
    rows.append(make_row("nophoto", photo_file="", publishers="X"))
    p = tmp_path / "cap.csv"
    write_csv(p, rows)
    res = score.score(score.load_truth(p)[0], answers)
    st = res["cells"]["jev"]["a"]["publisher"]
    assert (st["all"]["k"], st["all"]["n"]) == (5, 10)
    assert (st["en"]["k"], st["en"]["n"]) == (4, 6)
    assert (st["zh"]["k"], st["zh"]["n"]) == (1, 4)
    assert st["zh"]["no_answer"] == 1 and st["zh"]["wrong"] == 2
    assert (st["adverse"]["k"], st["adverse"]["n"]) == (1, 2)
    assert st["en"]["wilson95"] == wilson(4, 6)
    assert st["all"]["value"] == 0.5
    assert res["inputs"]["cases_unphotographed"] == 1


# ---------------------------------------------------------------------------
# Keep / replace decision (both ways)
# ---------------------------------------------------------------------------


def _decision_fixture(jev_rate, fb_rate, zh_jev_rate=None, n_en=100, n_zh=100,
                      n_adverse=40, n_noisbn=30):
    """Cases with true edition keys; answers right at the given rates
    (deterministic: the first round(rate*n) cases of each stratum)."""
    cases, answers = {}, []
    zh_jev_rate = jev_rate if zh_jev_rate is None else zh_jev_rate
    for lang, n in (("en", n_en), ("zh", n_zh)):
        for i in range(n):
            cid = f"{lang}{i}"
            row = make_row(cid, languages="eng" if lang == "en" else "zho",
                           true_edition_key=f"/books/OL{cid}M",
                           photo_condition="sideways" if i < n_adverse // 2 else "clean",
                           isbn13_printed="" if i < n_noisbn // 2 else "9787020002207")
            cases[cid] = score.case_from_row(row)
            jr = jev_rate if lang == "en" else zh_jev_rate
            # Spread errors across strata by using the tail of the index.
            answers.append(ans("jev", "a", cid, "edition_key",
                               f"OL{cid}M" if (n - 1 - i) < round(jr * n) else "OLxM"))
            answers.append(ans("workers_ai_vision", "a", cid, "edition_key",
                               f"OL{cid}M" if (n - 1 - i) < round(fb_rate * n) else "OLxM"))
    return cases, answers


def test_decision_keep():
    cases, answers = _decision_fixture(0.90, 0.75)
    d = score.score(cases, answers)["decisions"]["a"]
    assert d["verdict"] == "keep", d
    assert d["ships"] == "jev"


def test_decision_replace_margin():
    cases, answers = _decision_fixture(0.80, 0.75)
    d = score.score(cases, answers)["decisions"]["a"]
    assert d["verdict"] == "replace" and "margin" in d["reasons"]


def test_decision_replace_stratum_guard():
    # Overall +0.10 but ZH regresses by 0.25 -> guard_zh fails.
    cases, answers = _decision_fixture(0.95, 0.70, zh_jev_rate=0.45)
    d = score.score(cases, answers)["decisions"]["a"]
    assert d["verdict"] == "replace" and "guard_zh" in d["reasons"]


def test_decision_replace_insufficient_n():
    cases, answers = _decision_fixture(0.95, 0.50, n_en=40, n_zh=40, n_noisbn=20)
    d = score.score(cases, answers)["decisions"]["a"]
    assert d["verdict"] == "replace"
    assert {"total_n", "n_en", "n_zh", "n_no_isbn"} <= set(d["reasons"])


def test_decision_interval_condition():
    # Margin met but small n: Wilson lower bound below fallback point.
    params = DecisionParams(min_total_n={"a": 0}, required_strata={"a": ()})
    cases, answers = _decision_fixture(0.80, 0.70, n_en=10, n_zh=10, n_adverse=0, n_noisbn=0)
    d = score.score(cases, answers, params)["decisions"]["a"]
    assert d["checks"]["margin"]["pass"] and not d["checks"]["interval"]["pass"]
    assert d["verdict"] == "replace"


def test_decision_not_comparable():
    cases, answers = _decision_fixture(0.9, 0.7, n_en=5, n_zh=5)
    only_jev = [a for a in answers if a["system"] == "jev"]
    d = score.score(cases, only_jev)["decisions"]["a"]
    assert d["verdict"] == "replace" and d["reasons"][0].startswith("not_comparable")


# ---------------------------------------------------------------------------
# Self-grader, IoU, candidate counts, CLI
# ---------------------------------------------------------------------------


def test_self_grader_rejects_every_single_digit_substitution():
    isbns = valid_isbn13s(200)
    checked = 0
    for isbn in isbns:
        assert isbn_self_grade(isbn)["valid"]
        hyph = f"{isbn[:3]}-{isbn[3]}-{isbn[4:8]}-{isbn[8:12]}-{isbn[12]}"
        assert isbn_self_grade(hyph) == {"valid": True, "isbn13": isbn, "reason": None}
        for pos in range(13):
            for d in "0123456789":
                if d != isbn[pos]:
                    bad = isbn[:pos] + d + isbn[pos + 1:]
                    assert not isbn_self_grade(bad)["valid"], bad
                    checked += 1
    assert checked == 200 * 13 * 9


def test_self_grader_other_inputs():
    assert isbn_self_grade("0-306-40615-2")["isbn13"] == "9780306406157"
    assert isbn_self_grade(None)["reason"] == "absent"
    assert not isbn_self_grade("97870200022")["valid"]


def test_self_grade_summary(tmp_path):
    p = tmp_path / "cap.csv"
    write_csv(p, [make_row("c1", isbn13_printed="9787020002207"),
                  make_row("c2", isbn13_printed="9780306406157")])
    answers = [ans("jev", "a", "c1", "isbn13", "9787020002207"),
               ans("jev", "a", "c2", "isbn13", "9780306406158"),       # caught
               ans("jev", "a", "unlabelled", "isbn13", "9787020002207")]
    sg = score.score(score.load_truth(p)[0], answers)["isbn_self_grade"]["jev"]["a"]
    assert sg["read"] == 3 and sg["valid"] == 2 and sg["invalid"] == 1
    assert sg["labelled"] == 2 and sg["valid_correct"] == 1 and sg["invalid_caught"] == 1


def test_iou():
    assert score.iou([0, 0, 10, 10], [0, 0, 10, 10]) == 1.0
    assert score.iou([0, 0, 10, 10], [20, 20, 30, 30]) == 0.0
    assert score.iou([0, 0, 10, 10], [5, 0, 15, 10]) == pytest.approx(1 / 3)
    assert score.box_outcome([0, 0, 10, 10], [5, 0, 15, 10]) == "partial"
    assert score.box_outcome([0, 0, 10, 10], [1, 0, 11, 10]) == "exact"


def test_candidate_counts():
    answers = []
    for i in range(100):
        answers.append(ans("jev", "a", f"c{i}", "subrequests", 10 + (i % 30)))
        answers.append(ans("jev", "a", f"c{i}", "candidates_raw", 20))
        answers.append(ans("jev", "a", f"c{i}", "candidates_sent", 20 if i < 90 else 8))
    cc = score.score({}, answers)["candidate_counts"]["jev"]["a"]
    assert cc["subrequests"]["max"] == 39 and not cc["subrequests"]["move_client_side"]
    assert cc["cap_binding"] == {"cases": 100, "binding": 10}
    answers.append(ans("jev", "b", "c0", "subrequests", 51))
    cc = score.score({}, answers)["candidate_counts"]["jev"]["b"]
    assert cc["subrequests"]["move_client_side"] and cc["subrequests"]["over_limit"] == 1


def test_cli_end_to_end(tmp_path, capsys):
    cap, ansf, out = tmp_path / "cap.csv", tmp_path / "a.jsonl", tmp_path / "r.json"
    write_csv(cap, [make_row("c1", isbn13_printed="9787020002207", publishers="中华书局")])
    write_jsonl(ansf, [ans("jev", "a", "c1", "isbn13", "978-7-02-000220-7"),
                       ans("jev", "a", "c1", "publisher", "中華書局"),
                       ans("jev", "a", "c1", "publisher", "x", attempt=2)])
    assert score.main(["score", "--truth", str(cap), "--answers", str(ansf),
                       "--out", str(out)]) == 0
    res = json.loads(out.read_text(encoding="utf-8"))
    assert res["cells"]["jev"]["a"]["publisher"]["all"]["k"] == 1
    assert res["decisions"]["a"]["verdict"] == "replace"  # no fallback rows
    assert "DECISION flow a" in capsys.readouterr().out


# ---------------------------------------------------------------------------
# Amendment 1: Box truth from the capture, captured_at proof, re-shoots
# ---------------------------------------------------------------------------


def test_box_targets_from_capture(tmp_path):
    p = tmp_path / "cap.csv"
    write_csv(p, [
        make_row("c1", isbn13_printed="9787020002207", printing_line="10 9 8 7 6",
                 box_isbn13="0.10 0.80 0.60 0.84", box_printing_line="0.1,0.9,0.5,0.93"),
        make_row("c2", isbn13_printed="9787020002207", box_isbn13="0.6 0.8 0.1 0.84"),  # x0 > x1
        make_row("c3", photo_file="", isbn13_printed="9787020002207",
                 box_isbn13="0.1 0.8 0.6 0.84"),  # not photographed
    ])
    cases = score.load_truth(p)[0]
    targets = score.load_box_targets(cases)
    assert targets == [
        ("c1", "box_isbn13", "isbn13", [0.10, 0.80, 0.60, 0.84]),
        ("c1", "box_printing_line", "printing_line", [0.1, 0.9, 0.5, 0.93]),
    ]
    assert "box_isbn13" in cases["c2"].capture_errors
    assert score.REQUIRED_COLUMNS == score.COLUMNS  # one contract, imported from WP-S1


def test_score_box_outcomes():
    truth = [0.0, 0.0, 0.5, 0.1]
    assert score.score_box(truth, "0 0 0.5 0.1") == "exact"
    assert score.score_box(truth, [0.05, 0.0, 0.55, 0.1]) == "exact"     # IoU 0.82
    assert score.score_box(truth, [0.25, 0.0, 0.75, 0.1]) == "partial"   # IoU 1/3
    assert score.score_box(truth, [0.0, 0.5, 0.5, 0.6]) == "wrong"       # next line down
    assert score.score_box(truth, "garbage") == "wrong"
    assert score.score_box(truth, None) == "miss"
    assert score.score_box(truth) == "no_answer"


def _box_fixture(n_targets, n_hits, tmp_path):
    rows, answers = [], []
    for i in range(n_targets):
        rows.append(make_row(f"b{i}", isbn13_printed="9787020002207",
                             box_isbn13="0.10 0.80 0.60 0.84"))
        answers.append(ans("jev", "a", f"b{i}", "box_isbn13",
                           "0.10 0.80 0.60 0.84" if i < n_hits else "0.10 0.40 0.60 0.44"))
    p = tmp_path / "cap.csv"
    write_csv(p, rows)
    return score.load_truth(p)[0], answers


def test_box_admission_both_ways(tmp_path):
    cases, answers = _box_fixture(60, 58, tmp_path)   # 58/60: Wilson lo 0.887
    b = score.score(cases, answers)["box"]["jev"]["a"]
    assert b["admitted"] and b["cells"]["box_isbn13"]["k"] == 58
    cases, answers = _box_fixture(60, 54, tmp_path)   # 54/60: Wilson lo 0.7985
    assert not score.score(cases, answers)["box"]["jev"]["a"]["admitted"]
    cases, answers = _box_fixture(40, 40, tmp_path)   # perfect, but n < 60
    assert not score.score(cases, answers)["box"]["jev"]["a"]["admitted"]


def test_box_admission_scoped_to_flow_universe(tmp_path):
    # Reviewer case: flow (c) is the zh stratum. 60 zh targets all hit;
    # 40 en cases also carry box truth but have no flow-(c) rows. They
    # are outside (c)'s universe, so they are not counted (A2).
    rows, answers = [], []
    for i in range(60):
        rows.append(make_row(f"z{i}", languages="chi", isbn13_printed="9787020002207",
                             box_isbn13="0.10 0.80 0.60 0.84"))
        answers.append(ans("jev", "c", f"z{i}", "box_isbn13", "0.10 0.80 0.60 0.84"))
    for i in range(40):
        rows.append(make_row(f"e{i}", isbn13_printed="9787020002207",
                             box_isbn13="0.10 0.80 0.60 0.84"))
    p = tmp_path / "cap.csv"
    write_csv(p, rows)
    b = score.score(score.load_truth(p)[0], answers)["box"]["jev"]["c"]
    assert b["admission"]["n"] == 60 and b["cells"]["pooled"]["k"] == 60
    assert b["admitted"]


def test_flow_b_universe_needs_a_scored_field_row(tmp_path):
    # PR-8 (A2): measurement-only (b) rows do not put a case in (b).
    p = tmp_path / "cap.csv"
    write_csv(p, [make_row("q1"), make_row("m1")])
    cases = score.load_truth(p)[0]
    first = {("jev", "b", "q1", "publisher"): "P", ("jev", "b", "m1", "candidates_raw"): 5}
    assert [c.case_id for c in score.flow_universe("b", cases, first)] == ["q1"]


def test_captured_at_proof(tmp_path):
    p = tmp_path / "cap.csv"
    write_csv(p, [
        make_row("ok", captured_at="2026-11-26"),
        make_row("late", captured_at="2027-01-03T10:00:00Z"),
        make_row("early", captured_at="2026-11-25"),   # same day as the pre-registration
        make_row("undated", captured_at=""),
        make_row("baddate", captured_at="last week"),
        make_row("shelfonly", photo_file="", captured_at=""),
    ])
    cases, proof, _ = score.load_truth(p)
    assert {c for c, v in cases.items() if v.photographed} == {"ok", "late"}
    assert set(proof["excluded"]) == {"early", "undated", "baddate"}
    assert (proof["earliest"], proof["latest"]) == ("2026-11-26", "2027-01-03")
    assert proof["not_before"] == score.NOT_BEFORE
    cases, proof, _ = score.load_truth(p, not_before="2026-11-20")
    assert "early" not in proof["excluded"]
    cases, proof, _ = score.load_truth(p, not_before=None)
    assert proof is None and cases["undated"].photographed


def test_reshoot_rows(tmp_path):
    p = tmp_path / "cap.csv"
    write_csv(p, [make_row("S-007", publishers="中华书局"),
                  make_row("S-007-R1", publishers="中华书局", photo_condition="sideways"),
                  make_row("S-008", publishers="中华书局")])
    cases = score.load_truth(p)[0]
    assert cases["S-007-R1"].base_case_id == "S-007"
    assert "adverse" in cases["S-007-R1"].strata
    answers = [ans("jev", "a", c, "publisher", "中華書局") for c in cases]
    res = score.score(cases, answers)
    assert res["inputs"]["distinct_books_photographed"] == 2
    assert res["inputs"]["reshoot_rows_photographed"] == 1
    assert res["cells"]["jev"]["a"]["publisher"]["all"]["n"] == 3  # a re-shoot is its own case


def test_cli_not_before(tmp_path, capsys):
    cap, ansf = tmp_path / "cap.csv", tmp_path / "a.jsonl"
    write_csv(cap, [make_row("c1", captured_at="2026-12-01", publishers="X")])
    write_jsonl(ansf, [ans("jev", "a", "c1", "publisher", "X")])
    score.main(["score", "--truth", str(cap), "--answers", str(ansf),
                "--not-before", "2027-01-01"])
    out = capsys.readouterr().out
    assert "0 photos dated >= 2027-01-01" in out and "1 excluded" in out


# ---------------------------------------------------------------------------
# Review follow-ups (PR #84 Round 2 (b) items)
# ---------------------------------------------------------------------------


def test_unknown_case_id_counts_box_answers(tmp_path):
    p = tmp_path / "cap.csv"
    write_csv(p, [make_row("c1", publishers="P", box_isbn13="0.10 0.80 0.60 0.84")])
    answers = [ans("jev", "a", "c1", "publisher", "P"),
               ans("jev", "a", "c1-typo", "publisher", "P"),
               ans("jev", "a", "c1-typo", "box_isbn13", "0.10 0.80 0.60 0.84"),
               ans("jev", "a", "c1-typo", "candidates_raw", 3)]   # measurement: not counted
    res = score.score(score.load_truth(p)[0], answers)
    assert res["unknown_case_ids"] == {"jev": {"a": 2}}


TEMPLATE = Path(__file__).resolve().parent.parent / "enzh" / "capture_template.csv"


def test_template_example_rows_are_not_cases(tmp_path, capsys):
    cases, proof, skipped = score.load_truth(TEMPLATE)
    assert cases == {} and skipped == 4 and proof["photos_dated_ok"] == 0

    p = tmp_path / "cap.csv"
    write_csv(p, [make_row("EXAMPLE-001"), make_row("example-002-R1"), make_row("c1")])
    cases, _, skipped = score.load_truth(p)
    assert set(cases) == {"c1"} and skipped == 2

    a = tmp_path / "a.jsonl"
    write_jsonl(a, [ans("jev", "a", "c1", "publisher", "P")])
    assert score.main(["score", "--truth", str(p), "--answers", str(a)]) == 0
    assert "2 template EXAMPLE rows skipped" in capsys.readouterr().out
