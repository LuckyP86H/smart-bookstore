"""Tests for B-shelf strata tagging in enzh_eval (WP-H2 item 5, committed
by WP-H4).

All cases here are SYNTHETIC TEST FIXTURES (invented keys, years and
scores), in memory only; none is B-shelf data.

* pathb's case_record carries ``isbn_masked`` through unchanged
  (True / False / absent -> None).
* enzh_eval.shelf_strata tags language, pre-1987 ZH and ISBN state.
* evaluate_suite(by_stratum=True) adds a ``strata`` block and moves
  nothing else; each stratum's variants equal the whole-suite path run
  on that stratum's cases alone.

The suite harness (_random_suite, _run_suite, _bare_catalogue) is
test_absent_answer.py's, imported rather than copied.
"""

from __future__ import annotations

import random
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "catalogue"))
sys.path.insert(0, str(HERE))

import enzh_eval  # noqa: E402
from test_absent_answer import (  # noqa: E402
    _bare_catalogue,
    _random_suite,
    _run_suite,
)


def test_case_record_carries_isbn_masked() -> None:
    cat = _bare_catalogue()
    for flag in (True, False, None):
        row = {"case_id": "S-1", "title": "t", "languages": ["chi"]}
        if flag is not None:
            row["isbn_masked"] = flag
        assert cat.case_record(row, "b_shelf")["isbn_masked"] is flag


def test_shelf_strata_tags() -> None:
    tag = enzh_eval.shelf_strata
    assert tag({"languages": ["chi"], "publish_year": 1979,
                "isbn_masked": False}) == ["zh", "pre1987_zh", "no_isbn"]
    assert tag({"languages": ["zho"], "publish_year": 1987,
                "isbn_masked": True}) == ["zh", "with_isbn"]
    assert tag({"languages": ["eng"], "publish_year": 1950,
                "isbn_masked": False}) == ["non_zh", "no_isbn"]
    assert tag({"languages": ["chi"], "publish_year": None}) == ["zh"]
    assert tag({"languages": None, "publish_year": 1900,
                "isbn_masked": None}) == ["non_zh"]


def test_strata_block_only_when_asked_and_matches_subsets(monkeypatch) -> None:
    rng = random.Random(31)
    cases, cands, _by_case, eds = _random_suite(rng, 40, 0.3)
    for c in cases:
        c["languages"] = rng.choice([["chi"], ["eng"], ["chi", "eng"]])
        c["publish_year"] = rng.choice([1960, 1985, 1990, None])
        c["isbn_masked"] = rng.choice([True, False, None])
    scores = {(c["key"], ek): (rng.uniform(-40, 30), rng.random() < 0.2)
              for c in cases for ek in cands[c["key"]]}
    plain = _run_suite(monkeypatch, cases, cands, scores, eds)
    assert "strata" not in plain

    # Same harness, with by_stratum=True.
    orig = enzh_eval.evaluate_suite

    def with_strata(*a, **k):
        return orig(*a, by_stratum=True, **k)

    monkeypatch.setattr(enzh_eval, "evaluate_suite", with_strata)
    out = _run_suite(monkeypatch, cases, cands, scores, eds)
    strata = out.pop("strata")
    assert out == plain  # nothing else moves
    assert set(strata) == {"note", *enzh_eval.SHELF_STRATA}
    members = enzh_eval.stratum_members(cases)
    assert strata["zh"]["n_cases"] + strata["non_zh"]["n_cases"] == 40
    # Each stratum's variant block equals the whole-suite path run on
    # that subset alone.
    for s in enzh_eval.SHELF_STRATA:
        sub = members[s]
        assert strata[s]["n_cases"] == len(sub)
        if not sub:
            continue
        sub_out = _run_suite(monkeypatch, sub, cands, scores, eds)
        sub_out.pop("strata")
        assert strata[s]["variants"] == sub_out["variants"]
