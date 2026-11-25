"""Tests for enzh_eval's absent-answer accounting (WP-S1).

All cases here are SYNTHETIC TEST FIXTURES (invented keys and scores),
in memory only; none is B-shelf data.

* No null-true-work case -> output identical to the pre-WP-S1 code
  path (``_frozen_pre_wps1_accounting`` below is that loop, verbatim
  from enzh_eval.py at 8f70953, kept ONLY as a test oracle).
* Mixed present/absent cases -> absent cases scored B-open-style and
  excluded from recall/top-1/band denominators.
* evaluate_suite end to end (Postgres/blocking mocked) keeps B-enzh's
  output shape and values when no case is absent-answer.
* B-shelf printed-name author keys register so author_verdict does
  not fall into 'conflict' (a hard work veto).
"""

from __future__ import annotations

import random
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "catalogue"))

import enzh_eval  # noqa: E402
import facets  # noqa: E402
import pathb  # noqa: E402
from enzh_eval import account_variant, prop  # noqa: E402

TH_PROPOSE_ONLY = {"upper": None, "lower": -27.759}


def _frozen_pre_wps1_accounting(case_records, candidates, by_case,
                                ed_by_key, thresholds) -> dict:
    """Test oracle: enzh_eval.evaluate_suite's per-variant loop as it
    was at 8f70953 (before WP-S1). Not used by production code."""
    upper = thresholds.get("upper")
    lower = thresholds.get("lower")
    n_recalled = n_top1 = n_band = 0
    for case in case_records:
        cand_works = {ed_by_key[ek]["work_key"]
                      for ek in candidates[case["key"]]}
        if case["work_key"] in cand_works:
            n_recalled += 1
        best = None
        for p in by_case.get(case["key"], []):
            if p["work_veto"]:
                continue
            if best is None or p["score"] > best["score"]:
                best = p
        if best is not None and best["work_key"] == case["work_key"]:
            n_top1 += 1
        if best is not None and lower is not None \
                and best["score"] >= lower \
                and (upper is None or best["score"] < upper):
            n_band += 1
    n = len(case_records)
    return {
        "candidate_recall": prop(n_recalled, n),
        "top1_accuracy": prop(n_top1, n),
        "band_share": prop(n_band, n),
        "n_auto_links": 0 if upper is None else None,
    }


def _random_suite(rng: random.Random, n_cases: int, p_absent: float):
    works = [f"/works/OL{i}W" for i in range(12)]
    eds = {f"/books/OL{i}M": {"key": f"/books/OL{i}M",
                              "work_key": works[i % len(works)]}
           for i in range(40)}
    ed_keys = sorted(eds)
    cases, cands, by_case = [], {}, {}
    for i in range(n_cases):
        absent = rng.random() < p_absent
        key = f"t:{i}"
        cases.append({"key": key, "case_id": str(i),
                      "work_key": None if absent else rng.choice(works)})
        chosen = rng.sample(ed_keys, rng.randint(0, 6))
        cands[key] = chosen
        by_case[key] = [{"work_key": eds[ek]["work_key"],
                         "score": rng.uniform(-40, 30),
                         "work_veto": rng.random() < 0.2}
                        for ek in chosen]
    return cases, cands, by_case, eds


# -- no-op proof (B-enzh unchanged) ---------------------------------------

def test_no_absent_case_identical_to_previous_code_path() -> None:
    rng = random.Random(20261125)
    thresholds = [TH_PROPOSE_ONLY, {"upper": 5.0, "lower": -10.0},
                  {"upper": None, "lower": None}, {"upper": 0.0,
                                                   "lower": None}]
    for trial in range(400):
        cases, cands, by_case, eds = _random_suite(
            rng, rng.randint(0, 30), 0.0)
        th = thresholds[trial % len(thresholds)]
        assert account_variant(cases, cands, by_case, eds, th) == \
            _frozen_pre_wps1_accounting(cases, cands, by_case, eds, th)


# -- mixed accounting ------------------------------------------------------

def _hand_suite():
    eds = {"/books/OL1M": {"key": "/books/OL1M", "work_key": "/works/OL1W"},
           "/books/OL2M": {"key": "/books/OL2M", "work_key": "/works/OL2W"},
           "/books/OL3M": {"key": "/books/OL3M", "work_key": None}}

    def p(wk, s, veto=False):
        return {"work_key": wk, "score": s, "work_veto": veto}

    cases = [
        # present, recalled, top-1 right, in band
        {"key": "s:1", "work_key": "/works/OL1W"},
        # present, recalled, top-1 wrong (OL1W vetoed), in band
        {"key": "s:2", "work_key": "/works/OL1W"},
        # present, not recalled, best below lower
        {"key": "s:3", "work_key": "/works/OL2W"},
        # absent: best above upper -> FALSE LINK
        {"key": "s:4", "work_key": None},
        # absent: best in band -> proposal
        {"key": "s:5", "work_key": None},
        # absent: no candidate -> declined
        {"key": "s:6", "work_key": None},
        # absent: only candidate is a work-less edition, in band; the
        # old code counted this as recalled AND top-1 "correct"
        # (None == None) -- it must be a proposal, never a hit.
        {"key": "s:7", "work_key": ""},
    ]
    cands = {"s:1": ["/books/OL1M"], "s:2": ["/books/OL1M", "/books/OL2M"],
             "s:3": ["/books/OL1M"], "s:4": ["/books/OL1M"],
             "s:5": ["/books/OL2M"], "s:6": [], "s:7": ["/books/OL3M"]}
    by_case = {"s:1": [p("/works/OL1W", 0.0)],
               "s:2": [p("/works/OL1W", 9.0, veto=True),
                       p("/works/OL2W", 1.0)],
               "s:3": [p("/works/OL1W", -50.0)],
               "s:4": [p("/works/OL1W", 20.0)],
               "s:5": [p("/works/OL2W", 2.0)],
               "s:6": [],
               "s:7": [p(None, 3.0)]}
    return cases, cands, by_case, eds


def test_mixed_cases_accounting_with_upper() -> None:
    cases, cands, by_case, eds = _hand_suite()
    r = account_variant(cases, cands, by_case, eds,
                        {"upper": 10.0, "lower": -10.0})
    assert r["candidate_recall"] == prop(2, 3)
    assert r["top1_accuracy"] == prop(1, 3)
    assert r["band_share"] == prop(2, 3)
    a = r["absent_answer"]
    assert a["n_cases"] == 4
    assert a["false_link_rate"] == prop(1, 4)
    assert a["proposal_rate"] == prop(2, 4)
    assert a["declined"] == prop(1, 4)
    assert a["n_auto_links"] == 1 and a["vacuous"] is False
    assert r["band_share_all_cases"] == prop(4, 7)
    assert a["false_link_rate"]["wilson95"] == enzh_eval.wilson(1, 4)


def test_mixed_cases_propose_only_is_vacuous() -> None:
    cases, cands, by_case, eds = _hand_suite()
    r = account_variant(cases, cands, by_case, eds,
                        {"upper": None, "lower": -10.0})
    a = r["absent_answer"]
    assert a["false_link_rate"] == prop(0, 4)
    assert a["vacuous"] is True and "vacuous" in a["note"]
    # with no upper, s:4's 20.0 is a proposal, not a link
    assert a["proposal_rate"] == prop(3, 4)
    assert r["n_auto_links"] == 0


def test_all_absent_suite() -> None:
    cases, cands, by_case, eds = _hand_suite()
    absent = [c for c in cases if not c["work_key"]]
    r = account_variant(absent, cands, by_case, eds, TH_PROPOSE_ONLY)
    assert r["candidate_recall"] == {"k": 0, "n": 0, "value": None,
                                     "wilson95": [None, None]}
    assert r["absent_answer"]["n_cases"] == 4


def test_present_metrics_ignore_absent_cases() -> None:
    """Adding absent cases never moves the present-answer metrics."""
    rng = random.Random(7)
    for _ in range(200):
        cases, cands, by_case, eds = _random_suite(rng, 25, 0.4)
        present = [c for c in cases if c["work_key"]]
        th = {"upper": 5.0, "lower": -10.0}
        mixed = account_variant(cases, cands, by_case, eds, th)
        only = account_variant(present, cands, by_case, eds, th)
        for k in ("candidate_recall", "top1_accuracy", "band_share",
                  "n_auto_links"):
            assert mixed[k] == only[k]
        n_abs = len(cases) - len(present)
        if n_abs:
            a = mixed["absent_answer"]
            assert a["n_cases"] == n_abs
            assert (a["false_link_rate"]["k"] + a["proposal_rate"]["k"]
                    + a["declined"]["k"]) == n_abs


# -- evaluate_suite end to end (pg + blocking mocked) ----------------------

class _FakeBlocker:
    cands: dict = {}

    def __init__(self, editions):
        self.by_work = {}

    def candidates(self, case, extra_keys=()):
        return list(self.cands[case["key"]])


def _run_suite(monkeypatch, cases, cands, scores, eds):
    _FakeBlocker.cands = cands
    monkeypatch.setattr(pathb, "Blocker", _FakeBlocker)
    monkeypatch.setattr(pathb, "pg_trgm_neighbours", lambda *a: {})
    monkeypatch.setattr(pathb, "pair_features",
                        lambda c, e, emb: {"case": c["key"], "ed": e["key"],
                                           "shared_tokens": set()})
    monkeypatch.setattr(enzh_eval, "variant_author", lambda c, e, v: "agree")
    monkeypatch.setattr(pathb, "apply_sql_bands", lambda conn, rows: [
        {"title": "low", "author": "agree",
         "work_veto": scores[(r["case"], r["ed"])][1],
         "score": scores[(r["case"], r["ed"])][0]} for r in rows])
    monkeypatch.setattr(pathb, "score_pair", lambda b, w, tf: b["score"])

    class _TF:
        df: dict = {}
        n = 1

    return enzh_eval.evaluate_suite(None, None, "t", cases, list(eds.values()),
                                    eds, None, TH_PROPOSE_ONLY, None, None,
                                    {}, _TF())


def test_evaluate_suite_no_absent_matches_oracle(monkeypatch) -> None:
    rng = random.Random(11)
    cases, cands, by_case, eds = _random_suite(rng, 30, 0.0)
    scores, oracle_by_case = {}, {}
    for c in cases:
        oracle_by_case[c["key"]] = []
        for ek in cands[c["key"]]:
            s, v = rng.uniform(-40, 30), rng.random() < 0.2
            scores[(c["key"], ek)] = (s, v)
            oracle_by_case[c["key"]].append(
                {"work_key": eds[ek]["work_key"], "score": s, "work_veto": v})
    out = _run_suite(monkeypatch, cases, cands, scores, eds)
    # top-level shape exactly as before WP-S1
    assert set(out) == {"suite", "n_cases", "embedding_coverage",
                        "variants", "author_band_movement_vs_base"}
    expected = _frozen_pre_wps1_accounting(cases, cands, oracle_by_case,
                                           eds, TH_PROPOSE_ONLY)
    for v in enzh_eval.VARIANTS:
        assert out["variants"][v] == expected
    assert out["embedding_coverage"]["cases_whose_true_work_has_vector"] \
        == prop(0, 30)


def test_evaluate_suite_reports_absent_counts(monkeypatch) -> None:
    rng = random.Random(12)
    cases, cands, by_case, eds = _random_suite(rng, 30, 0.5)
    scores = {(c["key"], ek): (rng.uniform(-40, 30), False)
              for c in cases for ek in cands[c["key"]]}
    out = _run_suite(monkeypatch, cases, cands, scores, eds)
    n_abs = sum(1 for c in cases if not c["work_key"])
    assert out["n_cases_absent_answer"] == n_abs
    assert out["n_cases_present_answer"] == 30 - n_abs
    assert out["embedding_coverage"]["cases_whose_true_work_has_vector"][
        "n"] == 30 - n_abs
    for v in enzh_eval.VARIANTS:
        assert out["variants"][v]["absent_answer"]["n_cases"] == n_abs


# -- printed-name author keys ---------------------------------------------

def _bare_catalogue():
    cat = pathb.Catalogue.__new__(pathb.Catalogue)
    cat.author_names, cat.author_name_keys = {}, {}
    cat.author_name_keys_base, cat.author_pinyin_keys = {}, {}
    cat.wikidata_by_author, cat.work_authors, cat.work_titles = {}, {}, {}
    return cat


def test_shelf_author_keys_register_and_avoid_conflict_veto() -> None:
    cat = _bare_catalogue()
    # a reference author (OL key) with a Chinese canonical name
    cat.add_authors([{"key": "/authors/OL1A", "name": "曹雪芹"}])
    shelf_row = {"case_id": "S-1", "title": "红楼梦",
                 "author_keys": [facets.author_name_key("Cao Xueqin"),
                                 "/authors/OL9A"],
                 "languages": ["chi"]}
    case_unreg = cat.case_record(shelf_row, "b_shelf")
    ed = {"author_keys": ["/authors/OL1A"],
          "author_name_keys": cat.author_name_keys["/authors/OL1A"],
          "author_pinyin_keys": cat.author_pinyin_keys["/authors/OL1A"]}
    # unregistered printed-name key -> conflict (a hard work veto)
    assert pathb.author_verdict(case_unreg, ed) == "conflict"
    assert enzh_eval.register_listing_authors(cat, [shelf_row]) == 1
    assert "/authors/OL9A" not in cat.author_names  # OL keys left alone
    case = cat.case_record(shelf_row, "b_shelf")
    assert pathb.author_verdict(case, ed) == "alias"
    # idempotent name key: registering a key leaves it unchanged
    k = facets.author_name_key("Ann  O'Example")
    assert facets.author_name_key(k) == k
