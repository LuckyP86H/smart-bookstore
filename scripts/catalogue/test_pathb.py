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
