"""Data-free unit tests for Path B (PR 4).

Covers the machinery that ships wrong twice if it ships wrong at all:
the facet parser (NFKC + OpenCC from the start, §3.7), the two veto
sets (§3.2/§3.3), the comparison band edges (via the same banding
rules ``pathb_compare.sql`` encodes), the Fellegi-Sunter EM fit on a
toy problem with known-direction weights, and the threshold-selection
helper. Plain asserts in the style of ``test_benchmarks.py`` --
pytest-collectable, runnable directly with the data venv's Python:

    $DATA_DIR/venv/bin/python test_pathb.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import facets  # noqa: E402


# ---------------------------------------------------------------------------
# Facet parser -- normalisation (§3.7)
# ---------------------------------------------------------------------------


def test_normalize_nfkc_full_width() -> None:
    assert facets.normalize_text("Ｔｈｅ Ｇｒｅａｔ Ｇａｔｓｂｙ") == \
        facets.normalize_text("The Great Gatsby")
    assert facets.normalize_text("第１２册") == facets.normalize_text("第12册")


def test_normalize_opencc_traditional_to_simplified() -> None:
    # 紅樓夢 (traditional) and 红楼梦 (simplified) are the same title.
    assert facets.normalize_text("紅樓夢") == facets.normalize_text("红楼梦")
    assert facets.normalize_text("紅樓夢") == "红楼梦"
    assert facets.normalize_text("臺灣文學") == facets.normalize_text("台湾文学")


def test_title_tokens_nfkc_and_opencc() -> None:
    assert facets.title_tokens("紅樓夢") == facets.title_tokens("红楼梦")
    assert facets.title_tokens("Ｔｈｅ Ｇａｔｓｂｙ") == \
        facets.title_tokens("The Gatsby")


def test_trigram_traditional_simplified_share() -> None:
    sim = facets.trigram_similarity(
        facets.trigram_set("紅樓夢"), facets.trigram_set("红楼梦"))
    assert sim == 1.0


# ---------------------------------------------------------------------------
# Facet parser -- parts, editions, companions, qualifiers
# ---------------------------------------------------------------------------


def test_extract_part_numbered() -> None:
    assert facets.extract_part("心理学与生活（第20版，第1册）") == "vol:1"
    assert facets.extract_part("讲义第十二册") == "vol:12"
    assert facets.extract_part("第１２册") == "vol:12"
    assert facets.extract_part("Some Work, Vol. 2") == "vol:2"
    assert facets.extract_part("Some Work Part 3") == "vol:3"


def test_extract_part_positional() -> None:
    assert facets.extract_part("丛书（上册）") == "pos:upper"
    assert facets.extract_part("丛书（中册）") == "pos:middle"
    assert facets.extract_part("丛书（下卷）") == "pos:lower"


def test_extract_part_none_for_non_volumes() -> None:
    # The merged VOLUME_RE position (BASELINES.md §7): bare 册
    # compounds and 分册 do NOT mark a volume.
    assert facets.extract_part("深度学习实战手册（R语言版）") is None
    assert facets.extract_part("中国通史 分册") is None
    assert facets.extract_part("The Departure") is None
    assert facets.extract_part("红楼梦") is None


def test_extract_edition_statement() -> None:
    assert facets.extract_edition_statement("物理学（第3版）") == "ed:3"
    assert facets.extract_edition_statement("Textbook, 2nd edition") == "ed:2"
    assert facets.extract_edition_statement("小说（修订版）") == "ed:revised"
    assert facets.extract_edition_statement("红楼梦") is None


def test_companion_markers() -> None:
    assert facets.parse_facets("红楼梦导读")["is_companion"]
    assert facets.parse_facets("红楼梦解读")["is_companion"]
    assert facets.parse_facets("Algebra: A Study Guide")["is_companion"]
    assert facets.parse_facets("Algebra Workbook")["is_companion"]
    assert not facets.parse_facets("红楼梦")["is_companion"]
    assert not facets.parse_facets("Algebra")["is_companion"]


def test_qualifiers_extracted_not_discarded() -> None:
    f = facets.parse_facets("《红楼梦》（全本）")
    assert "红楼梦" in f["qualifiers"]
    # The title key still carries the discriminating text.
    assert "红楼梦" in f["title_key"]


def test_language_relation() -> None:
    assert facets.language_relation(["chi"], ["zho"]) == "same"
    assert facets.language_relation(["eng"], ["chi"]) == "disjoint"
    assert facets.language_relation(["eng", "chi"], ["chi"]) == "overlap"
    assert facets.language_relation([], ["eng"]) == "missing"


# ---------------------------------------------------------------------------
# Vetoes -- both levels (§3.2 / §3.3)
# ---------------------------------------------------------------------------


def _facets(title, **kw):
    return facets.parse_facets(title, **kw)


def test_work_veto_companion_vs_parent() -> None:
    parent = _facets("红楼梦", languages=["chi"])
    guide = _facets("红楼梦导读", languages=["chi"])
    assert "companion_vs_parent" in facets.work_vetoes(parent, guide)
    assert facets.work_vetoes(parent, parent) == []


def test_work_veto_abridgement() -> None:
    full = _facets("War and Peace", languages=["eng"])
    abr = _facets("War and Peace (Abridged)", languages=["eng"])
    assert "abridgement_mismatch" in facets.work_vetoes(full, abr)


def test_work_veto_author_conflict() -> None:
    a = _facets("Some Title", languages=["eng"])
    b = _facets("Some Title", languages=["eng"])
    assert "author_conflict" in facets.work_vetoes(a, b, "conflict")
    assert facets.work_vetoes(a, b, "agree") == []
    assert facets.work_vetoes(a, b, "unknown") == []


def test_edition_veto_part_conflict_not_work_veto() -> None:
    v1 = _facets("丛书（上册）", languages=["chi"])
    v2 = _facets("丛书（下册）", languages=["chi"])
    # Volumes of one work: same work (no work veto), never same edition.
    assert facets.work_vetoes(v1, v2) == []
    assert "part_conflict" in facets.edition_vetoes(v1, v2)
    assert facets.edition_vetoes(v1, v1) == []


def test_edition_veto_language_not_work_veto() -> None:
    en = _facets("Dream of the Red Chamber", languages=["eng"])
    zh = _facets("红楼梦", languages=["chi"])
    # A translation is the same work (§3.3), never the same edition.
    assert facets.work_vetoes(en, zh) == []
    assert "language_disjoint" in facets.edition_vetoes(en, zh)


def test_edition_veto_statement_conflict() -> None:
    a = _facets("物理学（第2版）", languages=["chi"])
    b = _facets("物理学（第3版）", languages=["chi"])
    assert "edition_statement_conflict" in facets.edition_vetoes(a, b)


# ---------------------------------------------------------------------------
# PR 7 (EN/ZH stratum) -- OpenCC-before-gate, pinyin keys, UBN witness
# ---------------------------------------------------------------------------


def test_traditional_part_gate_after_opencc() -> None:
    # VOLUME_RE's CJK alternatives are simplified; the gate must see
    # the OpenCC-normalised text or traditional volume markers are
    # missed (PR 7 probe: both returned None / no companion before).
    assert facets.extract_part("叢書（上冊）") == "pos:upper"
    assert facets.extract_part("叢書（下卷）") == "pos:lower"
    assert facets.extract_part("講義第十二冊") == "vol:12"


def test_traditional_companion_gate_after_opencc() -> None:
    assert facets.parse_facets("紅樓夢導讀")["is_companion"]
    assert facets.parse_facets("紅樓夢解讀")["is_companion"]
    assert facets.extract_companion("紅樓夢導讀") == "companion:daodu"
    assert not facets.parse_facets("紅樓夢")["is_companion"]


def test_pinyin_key() -> None:
    assert facets.pinyin_key("曹雪芹") == "cao xue qin"
    assert facets.pinyin_key("魯迅") == "lu xun"
    assert facets.pinyin_key("Cao Xueqin") == ""  # Latin: not pinyin-derived
    assert facets.pinyin_keys("曹雪芹") == {"cao xue qin", "caoxueqin"}
    assert facets.compact_latin_key("Cao Xueqin") == "caoxueqin"
    # The two sides meet: pinyin of the Chinese name vs the compact
    # form of the romanised name.
    assert facets.pinyin_keys("曹雪芹") & {facets.compact_latin_key("Cao Xueqin")}


def test_ubn_normalisation() -> None:
    assert facets.normalize_ubn("10047·123") == "10047.123"
    assert facets.normalize_ubn("10047.123") == "10047.123"
    assert facets.normalize_ubn("11001 - 25") == "11001.25"
    assert facets.normalize_ubn("10047") is None       # no separator: not a UBN
    assert facets.normalize_ubn("9780306406157") is None  # an ISBN is not a UBN
    assert facets.normalize_ubn("") is None
    assert facets.ubn_identifier("10047·123") == "ubn:10047.123"


def test_author_verdict_pinyin_alias() -> None:
    from pathb import author_verdict

    zh = {"author_keys": [], "author_name_keys": {"曹雪芹"},
          "author_pinyin_keys": facets.pinyin_keys("曹雪芹")}
    latin = {"author_keys": [], "author_name_keys": {"cao xueqin"},
             "author_pinyin_keys": {facets.compact_latin_key("Cao Xueqin")}}
    assert author_verdict(zh, latin) == "alias"
    other = {"author_keys": [], "author_name_keys": {"lu xun"},
             "author_pinyin_keys": {facets.compact_latin_key("Lu Xun")}}
    assert author_verdict(zh, other) == "conflict"


# ---------------------------------------------------------------------------
# Band edges, EM toy, threshold helper (pathb.py machinery)
# ---------------------------------------------------------------------------


def test_title_band_edges() -> None:
    from pathb import title_band_from_sims

    # Correlated-witness folding (§3.2 rule 3): the folded band takes
    # the STRONGER of the trigram and embedding bands.
    assert title_band_from_sims(0.90, None) == "high"
    assert title_band_from_sims(0.30, 0.92) == "high"   # embedding rescues
    assert title_band_from_sims(0.70, 0.10) == "mid"    # trigram carries
    assert title_band_from_sims(0.50, 0.50) == "low"
    assert title_band_from_sims(0.10, 0.10) == "none"
    assert title_band_from_sims(None, None) == "missing"


def test_em_toy_recovers_known_direction() -> None:
    import random

    from pathb import fit_em

    # Toy problem: one witness with two bands. Matches agree 'high'
    # 90% of the time, non-matches 5%; the candidate pool is 20%
    # matches. EM (unsupervised) must recover m > u for 'high' and a
    # positive weight for 'high', negative for 'low'.
    rng = random.Random(20261122)
    pairs = []
    for _ in range(4000):
        is_match = rng.random() < 0.2
        p_high = 0.9 if is_match else 0.05
        pairs.append(("high",) if rng.random() < p_high else ("low",))
    u_probs = [{"high": 0.05, "low": 0.95}]  # from "random pairs"
    result = fit_em(pairs, u_probs, n_fields=1)
    m = result["m_probs"][0]
    assert m["high"] > 0.7, m
    assert result["weights"][0]["high"] > 2.0, result["weights"]
    assert result["weights"][0]["low"] < 0.0, result["weights"]


def test_threshold_selection_helper() -> None:
    from pathb import choose_thresholds

    # Calibration pairs: (score, is_match). A clean gap at 5.0.
    calib = [(10.0, True)] * 90 + [(8.0, True)] * 10 \
        + [(4.0, False)] * 90 + [(2.0, False)] * 10
    upper, lower = choose_thresholds(calib, target_precision=0.99)
    assert upper is not None and 4.0 < upper <= 8.0, upper
    assert lower is not None and lower < upper, lower
    # Nothing at/above the upper threshold is a non-match here.
    above = [(s, m) for s, m in calib if s >= upper]
    assert all(m for _s, m in above)



def test_renderer_bullets_and_second_opinion_pending() -> None:
    # Renderer regressions (Lily round 2, findings 9+10). No earlier
    # test covered render_pathb_md / _second_opinion_lines, so this
    # is a new test function rather than an in-function extension.
    import json
    import tempfile
    from pathlib import Path

    from pathb import FIELDS, _second_opinion_lines, render_pathb_md

    weights = {name: {lvl: 0.0 for lvl in lvls}
               for name, lvls in FIELDS}
    suite = {"n_cases": 2, "candidate_recall": 1.0, "n_auto_links": 0,
             "auto_link_precision": None, "n_band": 2,
             "band_share": 1.0}
    evaluation = {
        "gates": {
            "candidate_recall": {"value": 1.0, "gate": 0.98,
                                 "pass": True,
                                 "source": "B-mask eval half"},
            "auto_link_precision": {"value": None, "gate": 0.99,
                                    "pass": False, "n_links": 0,
                                    "source": "full_bmask"},
            "bopen_false_link": {"value": 0.0, "gate": 0.01,
                                 "pass": True, "source": "B-open"},
            "band_share_tripwire": {"value": 1.0, "gate": 0.1,
                                    "pass": False,
                                    "source": "B-mask eval half"},
            "all_pass": False,
        },
        "eval_half": dict(suite), "full_bmask": dict(suite),
        "b_open": {**suite, "false_link_rate": 0.0},
        "b_enzh": dict(suite),
        "bpairs_strata": {}, "eval_case_strata": {},
        "calibration_bins": [], "band_pairs_exported": 0,
    }

    def make_result(round_label):
        return {"generated_at": "2026-01-01T00:00:00Z",
                "round": round_label, "ann_enabled": True,
                "mirror_check": {"checked": 3, "agree": 3},
                "em": {"p_match": 0.5, "iterations": 2, "n_pairs": 10},
                "weights": weights,
                "thresholds": {"upper": None, "lower": -1.5,
                               "calibration_pairs": 1234}}

    with tempfile.TemporaryDirectory() as td:
        data_dir = Path(td)
        # Finding 9: the calibration bullet keeps its lead-in (bullet
        # marker + subject) on BOTH round branches; the round-1 else
        # branch previously emitted a mid-sentence fragment.
        for round_label in ("round1", "round2"):
            md = render_pathb_md(make_result(round_label), evaluation,
                                 data_dir, None)
            bullet = next(
                line for line in md.splitlines()
                if "Calibration pairs used" in line)
            assert bullet.startswith(
                "- Thresholds were chosen **only** on the calibration "
                "split: B-pairs (40,000 labelled pairs)"), bullet
            assert "sha256(case_id) parity), pooled at pair level." \
                in bullet, bullet

        # Finding 10: a schema-mismatched results file (valid JSON,
        # both summaries present, count fields missing) degrades to
        # PENDING instead of raising KeyError.
        summary = {s: {"n": 2, "accuracy_decided": 1.0,
                       "veto_violations": 0}
                   for s in ("vetoed", "non_vetoed", "all")}
        mismatched = {
            "jev": {"available": True, "model_echo": "jev-test",
                    "summary": summary},
            "workers_ai": {"model": "m", "summary": summary},
            "records": [],
        }
        out_dir = data_dir / "out"
        out_dir.mkdir()
        (out_dir / "second_opinion_results.json").write_text(
            json.dumps(mismatched), encoding="utf-8")
        lines = _second_opinion_lines(make_result("round2"), data_dir)
        assert lines[0].startswith("PENDING"), lines
        # A complete file still renders its counts (no over-degrading).
        complete = {**mismatched, "band_pairs_available": 5,
                    "sampled": 4, "sampled_vetoed": 2,
                    "sampled_non_vetoed": 2}
        (out_dir / "second_opinion_results.json").write_text(
            json.dumps(complete), encoding="utf-8")
        lines = _second_opinion_lines(make_result("round2"), data_dir)
        assert lines[0].startswith("Band pairs available: 5;"), lines


# ---------------------------------------------------------------------------
# EM on blocking-selected pools -- the rounds 1-2 failure, reproduced
# data-free, and the anchored estimator that avoids it (diagnostic
# experiment, post-gate; see PATHB.md).
# ---------------------------------------------------------------------------

_BLOCK_M = [{"high": 0.75, "mid": 0.15, "low": 0.07, "none": 0.03},
            {"agree": 0.80, "partial": 0.12, "conflict": 0.08}]
_BLOCK_U = [{"high": 0.02, "mid": 0.08, "low": 0.30, "none": 0.60},
            {"agree": 0.05, "partial": 0.25, "conflict": 0.70}]


def _blocking_pool(n=60000):
    """Candidate pool after a blocking pass (title != none OR author
    agree), 1% base match rate -> ~2.3% matches in the pool."""
    import random

    rng = random.Random(7)

    def draw(dist):
        r, acc = rng.random(), 0.0
        for k, v in dist.items():
            acc += v
            if r <= acc:
                return k
        return list(dist)[-1]

    pairs, labels = [], []
    while len(pairs) < n:
        is_m = rng.random() < 0.01
        t = draw(_BLOCK_M[0] if is_m else _BLOCK_U[0])
        a = draw(_BLOCK_M[1] if is_m else _BLOCK_U[1])
        if t == "none" and a != "agree":
            continue  # blocking selection
        pairs.append((t, a))
        labels.append(is_m)
    return pairs, labels


def test_em_collapses_on_blocking_selected_pool() -> None:
    # Vanilla FS EM with u from UNCONDITIONAL random pairs is
    # misspecified on a blocking-conditioned pool: the degenerate
    # p_match = 1 solution has higher likelihood than the truth.
    # This is the measured rounds 1-2 failure, in miniature.
    from pathb import fit_em

    pairs, _labels = _blocking_pool()
    result = fit_em(pairs, _BLOCK_U, n_fields=2, p_init=0.05)
    assert result["p_match"] > 0.9, result["p_match"]
    # The informative start collapses identically: starting m at the
    # true match behaviour (_BLOCK_M) does not let EM find the match
    # cluster on a blocking-selected pool. This is the round-2
    # configuration (m_init=M_INIT) in miniature — see PATHB.md's
    # diagnostic appendix ("marginal init, informative init and seed
    # init all collapse to p_match = 1.0").
    informative = fit_em(pairs, _BLOCK_U, n_fields=2, p_init=0.05,
                         m_init=_BLOCK_M)
    assert informative["p_match"] > 0.9, informative["p_match"]


def test_em_anchored_separates_blocking_selected_pool() -> None:
    # Anchored variant: fixed component = pool marginals
    # (independence baseline), m seeded from deterministic
    # high-precision pairs (title high AND author agree) and
    # anchored. Must separate matches from non-matches.
    import math
    import statistics
    from collections import Counter

    from pathb import fit_em

    pairs, labels = _blocking_pool()
    pool_u = []
    for f in range(2):
        counts = Counter(p[f] for p in pairs)
        pool_u.append({lv: counts.get(lv, 0) / len(pairs)
                       for lv in _BLOCK_U[f]})
    seeds = [p for p in pairs if p[0] == "high" and p[1] == "agree"]
    seed_init = []
    for f in range(2):
        counts = Counter(p[f] for p in seeds)
        seed_init.append({lv: (counts.get(lv, 0) + 1)
                          / (len(seeds) + len(_BLOCK_U[f]))
                          for lv in _BLOCK_U[f]})
    result = fit_em(pairs, pool_u, n_fields=2, p_init=0.02,
                    m_init=seed_init, anchors={0, 1})
    assert result["p_match"] < 0.5, result["p_match"]

    def score(pair):
        s = math.log2(result["p_match"] / (1 - result["p_match"]))
        for f in range(2):
            s += result["weights"][f][pair[f]]
        return s

    ms = [score(p) for p, lab in zip(pairs, labels) if lab]
    ns = [score(p) for p, lab in zip(pairs, labels) if not lab]
    assert statistics.median(ms) > statistics.median(ns) + 10, (
        statistics.median(ms), statistics.median(ns))

def main() -> int:
    tests = [
        (name, fn)
        for name, fn in sorted(globals().items())
        if name.startswith("test_") and callable(fn)
    ]
    failures = 0
    for name, fn in tests:
        try:
            fn()
        except AssertionError as exc:
            failures += 1
            print(f"FAIL {name}: {exc!r}")
        except Exception as exc:  # noqa: BLE001 - report any failure
            failures += 1
            print(f"ERROR {name}: {exc!r}")
        else:
            print(f"PASS {name}")
    print(f"{len(tests) - failures}/{len(tests)} unit tests passed")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())

