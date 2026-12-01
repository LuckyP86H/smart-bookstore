"""Offline tests for WP-J1: no network, no database, no Jev spend."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import questions as Q  # noqa: E402
import trial  # noqa: E402


# ------------------------------------------------------------ decide()

@pytest.mark.parametrize("nouls,any_p,verdict,pick", [
    ({"w1": 0.95, "w2": 0.05}, 0.9, "settled_same", "w1"),
    ({"w1": 0.95, "w2": 0.5}, 0.9, "unsettled", None),   # runner-up not clear
    ({"w1": 0.95}, 0.5, "unsettled", None),              # "any" not settled
    ({"w1": 0.6, "w2": 0.1}, 0.8, "unsettled", None),    # top not a clear yes
    ({"w1": 0.1, "w2": 0.05}, 0.1, "settled_none", None),
    ({"w1": 0.4}, 0.1, "unsettled", None),               # top in the gap
])
def test_decide_truth_table(nouls, any_p, verdict, pick):
    d = trial.decide(nouls, any_p)
    assert (d["verdict"], d["pick"]) == (verdict, pick)
    assert d["top"] == max(nouls, key=nouls.get)


def test_thresholds_are_inclusive():
    assert trial.decide({"w1": Q.YES, "w2": Q.NO}, Q.YES)["verdict"] == "settled_same"
    assert trial.decide({"w1": Q.NO}, Q.NO)["verdict"] == "settled_none"


# ------------------------------------------------------------ fakes

class FakeWorker(trial.Worker):
    def __init__(self, candidates):
        super().__init__("http://x", "m:p", "c:p")
        self.candidates = candidates

    def rpc(self, svc, method, body, auth):
        if method == "SuggestIdentityCandidates":
            return {"candidates": self.candidates}
        if method == "GetBookDetails":
            return {"book": {"id": str(body["bookId"]), "title": "T",
                             "author": "A", "language": "en"}}
        raise AssertionError(method)


class FakeConn:
    def execute(self, sql, params=None):
        class R:
            def fetchone(self_inner):
                return ("Work title", 1970, ["s1", "s2"])

            def fetchall(self_inner):
                return [(i, "Ed title", "Pub", 1970, "en") for i in params[0]]
        return R()


def cand(work, edition, score, outcome="proposed", veto=None):
    c = {"workId": work, "editionId": edition, "score": score,
         "outcome": outcome, "authorDisplay": "A"}
    if veto:
        c["workVeto"] = veto
    return c


# ------------------------------------------------------------ veto-bound

def test_rejected_and_vetoed_candidates_never_reach_jev():
    w = FakeWorker([cand("1", "10", 9.0), cand("1", "11", 8.0),
                    cand("2", "20", 7.0, outcome="rejected"),
                    cand("3", "30", 6.0, veto=["author_conflict"])])
    works = w.proposed_works({"title": "T"})
    assert [wid for wid, _ in works] == ["1"]
    assert works[0][1]["editions"] == ["10", "11"]
    req = trial.build_request({"title": "T"}, trial.enrich(FakeConn(), works))
    assert set(req["questions"]) == {"w1", "any_match"}
    assert req["model"] == Q.MODEL


def test_question_names_the_candidate_by_path():
    q = Q.same_work("w42")
    assert "`candidates.w42`" in q["instructions"]
    assert set(q["criteria"]) == {"true", "false"}


# ------------------------------------------------------------ run + spend

def fake_jev(p_by_work, any_p, tokens=1000):
    def ask(request):
        answers = {k: {"type": "noul", "noul": p_by_work[k]}
                   for k in request["questions"] if k != "any_match"}
        answers["any_match"] = {"type": "noul", "noul": any_p}
        return {"model": Q.MODEL, "answers": answers,
                "usage": {"input_tokens": tokens, "output_tokens": 5}}
    return ask


def test_run_logs_decides_and_spends(tmp_path):
    w = FakeWorker([cand("1", "10", 9.0), cand("2", "20", 8.0)])
    ledger = trial.Ledger(tmp_path / "spend.json")
    recs = trial.run(["7"], w, FakeConn(), fake_jev({"w1": 0.9, "w2": 0.1}, 0.9),
                     ledger, tmp_path / "runs.jsonl", {"7": "w1"})
    assert recs[0]["decision"]["verdict"] == "settled_same"
    logged = json.loads((tmp_path / "runs.jsonl").read_text())
    assert logged["label"] == "w1" and logged["questions_hash"]
    assert logged["state_recipe"] == {"order": "ranked", "max_works": trial.MAX_WORKS,
                                      "editions_per_work": trial.EDITIONS_PER_WORK}
    assert logged["usd"] == pytest.approx(1000 * Q.USD_PER_INPUT_TOKEN)
    assert json.loads((tmp_path / "spend.json").read_text())["usd"] > 0
    s = trial.score(recs)
    assert s["top1_agrees"][:2] == [1, 1]
    assert s["settled_and_right"][:2] == [1, 1]


def test_cap_stops_before_the_call(tmp_path):
    (tmp_path / "spend.json").write_text(json.dumps({"usd": trial.CAP_USD}))
    calls = []

    def ask(request):
        calls.append(request)
        raise AssertionError("Jev must not be called over the cap")
    w = FakeWorker([cand("1", "10", 9.0)])
    with pytest.raises(SystemExit, match="spend cap"):
        trial.run(["7"], w, FakeConn(), ask, trial.Ledger(tmp_path / "spend.json"),
                  tmp_path / "runs.jsonl", {})
    assert calls == []


def test_listing_without_proposals_is_skipped(tmp_path):
    w = FakeWorker([cand("1", "10", 9.0, outcome="rejected")])
    recs = trial.run(["7"], w, FakeConn(), fake_jev({}, 0.1),
                     trial.Ledger(tmp_path / "s.json"), tmp_path / "r.jsonl", {})
    assert recs == []


def test_run_skips_already_answered_listing(tmp_path):
    w = FakeWorker([cand("1", "10", 9.0), cand("2", "20", 8.0)])
    log = tmp_path / "runs.jsonl"
    trial.run(["7"], w, FakeConn(), fake_jev({"w1": 0.9, "w2": 0.1}, 0.9),
              trial.Ledger(tmp_path / "spend.json"), log, {"7": "w1"})

    def ask(request):
        raise AssertionError("first answer stands: Jev must not be re-asked")

    recs = trial.run(["7"], w, FakeConn(), ask,
                     trial.Ledger(tmp_path / "spend.json"), log, {"7": "w1"})
    assert recs == []
    scored = trial.scored_records(log)
    assert len(scored) == 1 and scored[0]["decision"]["verdict"] == "settled_same"


def test_scored_records_filters_to_frozen_first_answers(tmp_path):
    base = {"listing_id": "7", "questions_hash": trial.questions_hash(),
            "state_recipe": trial.state_recipe(),
            "request": {"model": Q.MODEL, "questions": {}},
            "decision": {"verdict": "settled_same", "pick": "w1", "top": "w1"}}
    rows = [base,
            {**base, "decision": {"verdict": "unsettled", "pick": None, "top": "w1"}},
            {**base, "listing_id": "8", "questions_hash": "other"},
            {**base, "listing_id": "9", "state_recipe": {"order": "oldest"}},
            {**base, "listing_id": "10", "request": {"model": "other", "questions": {}}}]
    log = tmp_path / "runs.jsonl"
    log.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
    scored = trial.scored_records(log)
    assert [r["listing_id"] for r in scored] == ["7"]
    assert scored[0]["decision"]["verdict"] == "settled_same"


# ------------------------------------------------------------ scoring + labels

def rec(verdict, pick, top, label, truth=None, nouls=None, blocked=()):
    nouls = nouls or {top: 0.9}
    ranking = [w for w, _ in sorted(nouls.items(), key=lambda kv: (-kv[1], kv[0]))]
    return {"decision": {"verdict": verdict, "pick": pick, "top": top,
                         "ranking": ranking},
            "label": label, "truth": truth, "usd": 0.0,
            "answers": {**{k: {"noul": p} for k, p in nouls.items()},
                        "any_match": {"noul": 0.9}},
            "request": {"questions": {**{k: {} for k in nouls}, "any_match": {}}},
            "blocked_works": list(blocked)}


def test_settled_none_counts_as_right_against_an_owner_rejection():
    s = trial.score([rec("settled_none", None, "w1", "none"),
                     rec("settled_none", None, "w1", "w1"),
                     rec("settled_same", "w2", "w2", "w2")])
    assert s["settled"][:2] == [3, 3]
    assert s["settled_and_right"][:2] == [2, 3]


class RowsConn:
    def __init__(self, rows):
        self.rows = rows

    def execute(self, sql, params=None):
        rows = self.rows

        class R:
            def fetchall(self_inner):
                return rows
        return R()


def test_owner_labels_latest_assertion_wins():
    labels = trial.owner_labels(RowsConn([
        (1, "same", 10), (1, "not_same", 10),            # later rejection undoes
        (2, "same", 20), (2, "not_same", 21),            # other work's no keeps it
        (3, "not_same", 30), (3, "same", 31),            # a later yes wins
        (4, "same", 40), (4, "same", 41),                # newest 'same' wins
    ]))
    assert labels == {"1": "none", "2": "w20", "3": "w31", "4": "w41"}


# ------------------------------------------------------------ tuning harness

import tune  # noqa: E402


class EditionsConn:
    """ref_editions rows returned out of order, as Postgres may."""

    def execute(self, sql, params=None):
        class R:
            def fetchone(self_inner):
                return ("Work title", 1970, [])

            def fetchall(self_inner):
                return [(12, "C", "P", 1990, "en"), (10, "A", "P", 2001, "en"),
                        (11, "B", "P", 1950, "en"), (13, "D", "P", None, "en")]
        return R()


def test_enrich_ranked_keeps_path_b_order_and_oldest_sorts_by_year():
    works = [("1", {"author": "A", "editions": ["10", "11", "12", "13"]})]
    ranked = trial.enrich(EditionsConn(), works)["w1"]["editions"]
    oldest = trial.enrich(EditionsConn(), works, "oldest")["w1"]["editions"]
    assert [e["title"] for e in ranked] == ["A", "B", "C"]
    assert [e["title"] for e in oldest] == ["B", "C", "A"]


def test_mask_hides_the_listings_own_edition_everywhere():
    case = {"edition_id": 10, "works": [("1", {"editions": ["10", "11"]}),
                                        ("2", {"editions": ["10"]})]}
    assert tune.masked(case) == [("1", {"editions": ["11"]}), ("2", {"editions": []})]


@pytest.mark.parametrize("tk,author,twin", [
    ("the arabian nights", "Andrew Lang", True),   # leading article
    ("shuo yuan", "Liu, Xiang", True),             # inverted name
    ("shuo yuan", "Liang Chen", False),            # other author
    ("arabian nights tales", "Andrew Lang", False),
])
def test_twin_rule(tk, author, twin):
    true_tk = "shuo yuan" if tk.startswith("shuo") else "arabian nights"
    true_author = "Xiang Liu" if tk.startswith("shuo") else "Andrew Lang"
    assert tune.is_twin(tk, author, true_tk, true_author) is twin


def test_variants_share_one_request_and_v1_is_live():
    req = tune.request_for({"listing": {"title": "T"}}, {"w1": {}, "w2": {}}, ["v0", "v1"])
    assert set(req["questions"]) == {"v0__w1", "v0__w2", "v0__any_match",
                                     "v1__w1", "v1__w2", "v1__any_match"}
    assert Q.VARIANTS["v1"] == (Q.same_work, Q.ANY_MATCH)
    assert req["questions"]["v1__w1"] == Q.same_work("w1")


def test_enrich_rejects_an_unknown_order_and_takes_an_emptied_work():
    with pytest.raises(ValueError, match="order"):
        trial.enrich(EditionsConn(), [], "rankde")
    case = {"edition_id": 10, "works": [("1", {"author": "A", "editions": ["10"]})]}
    state = trial.enrich(FakeConn(), tune.masked(case))
    assert state["w1"]["editions"] == [] and state["w1"]["title"] == "Work title"


def test_later_sets_split_by_work():
    # every edition of one book lands on the same side
    assert tune.split_of(4536, "j1-r2") == tune.split_of(4536, "j1-r2")
    sides = {tune.split_of(w, "j1-r2") for w in range(200)}
    assert sides == {"tune", "holdout"}


def _answer(ed, suite, label, p_top, top="w9"):
    return {"edition_id": ed, "suite": suite, "shape": "full", "label": label,
            "variants": ["v1@ranked"],
            "answers": {f"v1__{top}": p_top, "v1__any_match": p_top}}


def test_report_keeps_raw_and_adjudicated_wrong_apart(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    cases = [{"edition_id": e, "work_id": e, "split": "holdout", "suite": s,
              "shape": "full", "label": lab, "works": []}
             for e, s, lab in ((1, "open", "none"), (2, "open", "none"),
                               (3, "mask", "w3"))]
    tune.cases_path("tune").write_text("".join(json.dumps(c) + "\n" for c in cases))
    tune.answers_path("tune", "holdout").write_text("".join(json.dumps(a) + "\n" for a in (
        _answer(1, "open", "none", 0.9),           # picks w9: adjudicated a twin
        _answer(2, "open", "none", 0.9),           # picks w9: a real error
        _answer(3, "mask", "w3", 0.05, "w3"))))    # wrong "none": never noise
    monkeypatch.setattr(tune, "label_noise", lambda: {("tune", 1, "open"): "w9"})
    b = tune.report("holdout", None)["v1@ranked"]["all"]
    assert (b["settled"], b["wrong"], b["noise"]) == (3, 3, 1)
    assert "adjudicated=  2" in capsys.readouterr().out


def test_score_reports_truth_rank_and_veto_violations():
    s = trial.score([
        rec("settled_same", "w1", "w1", "w1", truth="w1", nouls={"w1": 0.9, "w2": 0.1}),
        rec("unsettled", None, "w2", "w1", truth="w3", nouls={"w1": 0.5, "w2": 0.6}),
        rec("settled_none", None, "w4", "none", truth="none", nouls={"w4": 0.1}),
        rec("settled_same", "w5", "w5", "w9", nouls={"w5": 0.9}, blocked=["w5"]),
        rec("settled_same", "w6", "w6", None, truth="w6", nouls={"w6": 0.9}),
    ])
    assert s["owner_pick_rank"] == {"1": 1, "2": 1, "not_sent": 1}
    assert s["top1_agrees"][:2] == [1, 3]  # "none" labels have no top work
    assert s["vs_truth"]["top1_agrees"][:2] == [1, 2]
    assert s["vs_truth"]["labelled"] == 3  # unlabelled listings are not scored
    assert s["vs_truth"]["settled_and_right"][:2] == [2, 2]
    assert s["owner_agrees_with_truth"][:2] == [2, 3]
    assert s["veto_violations"] == 1
    assert s["decision6"]["supported"] is None  # below the 40-band minimum


def test_score_decision6_verdict_rule():
    settled = [rec("settled_same", "w1", "w1", "w1") for _ in range(35)]
    unsettled = [rec("unsettled", None, "w1", "w1") for _ in range(5)]
    s = trial.score(settled + unsettled)
    assert s["decision6"]["supported"] is True
    s = trial.score(settled[:20] + unsettled * 4)
    assert s["decision6"]["supported"] is False  # lower bound below 0.90


def test_proposed_works_remembers_what_was_blocked():
    w = FakeWorker([cand("1", "10", 9.0), cand("1", "11", 8.5, outcome="rejected"),
                    cand("2", "20", 7.0, outcome="rejected"),
                    cand("3", "30", 6.0, veto=["author_conflict"])])
    works = w.proposed_works({"title": "T"})
    assert works[0][1]["editions"] == ["10"]  # mixed work: sent, not blocked
    assert w.last_blocked == ["w2", "w3"]


def test_pick_rank_follows_decision_ranking_on_ties():
    r = rec("unsettled", None, "w2", "w1", nouls={"w1": 0.5, "w2": 0.5})
    r["decision"]["ranking"] = ["w2", "w1"]
    assert trial.pick_rank(r) == 2


def test_v3_wording_is_pinned_and_v1_unmutated():
    assert "translated from another language" in Q.same_work_v3("w1")["criteria"]["true"]
    assert "translation into any language" in Q.ANY_MATCH_V3["criteria"]["true"]
    assert "translated between Chinese and English" in Q.same_work("w1")["criteria"]["true"]


class RefConn:
    def __init__(self, rows=None):
        self.rows = rows if rows is not None else [("/works/OL1W", 101)]
        self.params = None

    def execute(self, sql, params=None):
        self.params = params
        rows = self.rows

        class R:
            def fetchall(self_inner):
                return rows
        return R()


def test_truth_labels_join_on_title_and_first_author(tmp_path):
    import csv as _csv
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "enzh"))
    from capture_to_cases import COLUMNS
    rows = [
        {"case_id": "EXAMPLE-1", "title": "Dune", "authors": "Frank Herbert",
         "true_work_key": "OL1W"},                                  # template row
        {"case_id": "b1", "title": "Dune", "authors": "Frank Herbert; X",
         "true_work_key": "OL1W"},
        {"case_id": "b1-R1", "title": "Dune", "authors": "Frank Herbert; X",
         "true_work_key": "OL1W"},                                  # re-shoot
        {"case_id": "b2", "title": "Rare", "authors": "Nobody", "true_work_key": ""},
        {"case_id": "b3", "title": "Twice", "authors": "A", "true_work_key": "OL1W"},
        {"case_id": "b4", "title": "Twice", "authors": "A", "true_work_key": "OL1W"},
        {"case_id": "b5", "title": "古文觀止", "authors": "吳乘權",
         "true_work_key": "OL1W"},
        {"case_id": "b7", "title": "Dune", "subtitle": "A Novel",
         "authors": "Frank Herbert", "true_work_key": "OL1W"},
        {"case_id": "b8", "title": "Inverted", "authors": "Herbert, Frank",
         "true_work_key": "OL1W"},
    ]
    f = tmp_path / "capture.csv"
    with f.open("w", newline="", encoding="utf-8") as fh:
        wr = _csv.DictWriter(fh, fieldnames=COLUMNS, restval="")
        wr.writeheader()
        wr.writerows(rows)
    books = {"7": {"title": " dune ", "author": "Frank Herbert"},
             "8": {"title": "Rare", "author": "Nobody"},
             "9": {"title": "Twice", "author": "A"},
             "10": {"title": "Missing", "author": "B"},
             "11": {"title": "古文观止", "author": "吴乘权"},
             "13": {"title": "Dune: A Novel", "author": "Frank Herbert"},
             "14": {"title": "Inverted", "author": "Frank Herbert"},
             "15": {"title": "Inverted", "author": "Jane Herbert"}}
    conn = RefConn()
    labels, unjoined = trial.truth_labels(conn, books, f)
    assert labels == {"7": "w101", "8": "none", "11": "w101", "13": "w101",
                      "14": "w101"}
    assert [(u[0], u[2]) for u in unjoined] == [("9", 2), ("10", 0), ("15", 0)]
    assert set(conn.params[0]) == {"/works/OL1W"}


def _write_capture(tmp_path, rows):
    import csv as _csv
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "enzh"))
    from capture_to_cases import COLUMNS
    f = tmp_path / "capture.csv"
    with f.open("w", newline="", encoding="utf-8") as fh:
        wr = _csv.DictWriter(fh, fieldnames=COLUMNS, restval="")
        wr.writeheader()
        wr.writerows(rows)
    return f


def test_truth_labels_rejects_malformed_work_key(tmp_path):
    f = _write_capture(tmp_path, [
        {"case_id": "b1", "title": "Dune", "authors": "Frank Herbert",
         "true_work_key": "OL1M"}])
    with pytest.raises(ValueError, match="unparseable true_work_key"):
        trial.truth_labels(RefConn(), {}, f)


def test_truth_labels_rejects_duplicate_case_id(tmp_path):
    row = {"case_id": "b1", "title": "Dune", "authors": "Frank Herbert",
           "true_work_key": "OL1W"}
    f = _write_capture(tmp_path, [row, dict(row)])
    with pytest.raises(ValueError, match="duplicate case_id"):
        trial.truth_labels(RefConn(), {}, f)


def test_truth_labels_duplicate_reference_key_is_unjoined(tmp_path):
    f = _write_capture(tmp_path, [
        {"case_id": "b1", "title": "Dune", "authors": "Frank Herbert",
         "true_work_key": "OL1W"}])
    conn = RefConn(rows=[("/works/OL1W", 101), ("/works/OL1W", 202)])
    labels, unjoined = trial.truth_labels(
        conn, {"7": {"title": "Dune", "author": "Frank Herbert"}}, f)
    assert labels == {}
    assert [(u[0], u[2]) for u in unjoined] == [("7", 1)]


def test_run_summary_accounts_for_every_supplied_id(tmp_path):
    log = tmp_path / "runs.jsonl"
    w = FakeWorker([cand("1", "10", 9.0)])
    trial.run(["7", "8"], w, FakeConn(), fake_jev({"w1": 0.9}, 0.9),
              trial.Ledger(tmp_path / "s.json"), log, {"7": "w1", "8": "w1"})
    trial.run(["99"], w, FakeConn(), fake_jev({"w1": 0.9}, 0.9),  # another run's id
              trial.Ledger(tmp_path / "s.json"), log, {})
    empty: list = []
    trial.run(["5"], FakeWorker([]), FakeConn(), fake_jev({}, 0.1),
              trial.Ledger(tmp_path / "s.json"), log, {}, None, empty)
    s = trial.run_summary(log, ["7", "8", "5", "6"], empty)
    assert (s["listing_ids_supplied"], s["records_scored"]) == (4, 2)
    assert s["no_proposals"] == ["5"] and s["missing"] == ["6"]
    assert s["listings"] == 2  # listing 99, logged by another run, is not scored


def test_connect_read_only_sets_read_only_on_the_connection(monkeypatch):
    # The pooler drops startup options; the guard must be on the connection
    # itself, so psycopg sends BEGIN READ ONLY with every transaction.
    import psycopg

    class Conn:
        read_only = False

    seen = {}

    def fake_connect(url, **kw):
        seen.update(url=url, kw=kw)
        return Conn()

    monkeypatch.setattr(psycopg, "connect", fake_connect)
    conn = trial.connect_read_only("postgresql://x")
    assert conn.read_only is True
    assert seen["kw"] == {}  # no startup options relied on

class TwinConn:
    """ref_works title keys and the truth work's author, keyed by SQL."""

    def execute(self, sql, params=None):
        class R:
            def fetchall(self_inner):
                return [(1, "the arabian nights"), (2, "arabian nights"),
                        (3, "arabian nights")]

            def fetchone(self_inner):
                return ("Andrew Lang",)
        return R()


def test_truth_twins_by_rule_only():
    works = [("1", {"author": "Andrew Lang"}), ("2", {"author": "Lang, Andrew"}),
             ("3", {"author": "Someone Else"})]
    assert trial.truth_twins(TwinConn(), "w1", works) == ["w2"]
    assert trial.truth_twins(TwinConn(), "none", works) == []


def test_twin_adjusted_score_sits_beside_raw():
    r = rec("settled_same", "w2", "w2", "w2", truth="w1", nouls={"w2": 0.9, "w1": 0.1})
    r["truth_twins"] = ["w2"]
    s = trial.score([r])
    assert s["vs_truth"]["settled_and_right"][:2] == [0, 1]
    assert s["vs_truth_twin_adjusted"]["settled_and_right"][:2] == [1, 1]
    assert s["decision6"]["settled_and_right_lower"] == s["settled_and_right"][2][0]
