"""Data-free unit tests for the catalogue's pure functions.

Locks in the behaviours the v3 pass changed, without needing the
data directory (issue #72 R3 — ``allocate_quotas`` shipped wrong
twice and was only covered by the data-dependent selftest):

* ``allocate_quotas`` — proportional to weight x population, capped
  at each bucket's population (equal populations, the real §7
  populations, cap cases, all-zero).
* ``title_tokens`` — NFKC: full-width and half-width forms of a
  title tokenise identically.
* ``VOLUME_RE`` — bare 册 compounds and 第-bridging titles do not
  match; positional compounds and numeral-restricted 第 forms do.
* ``canonicalise`` — full-width ISBNs normalise to ASCII (the
  ``clean_isbn`` NFKC fix, #72 R1).

Run with the data venv's Python (no pytest required):

    $DATA_DIR/venv/bin/python test_benchmarks.py

The ``test_*`` functions are plain asserts, so pytest can also
collect this file unchanged if it is ever installed. Exit status
is 0 only when every test passes.
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from baselines import title_tokens  # noqa: E402
from benchmarks import BUCKETS, VOLUME_RE, allocate_quotas  # noqa: E402
from build_isbn_map import canonicalise  # noqa: E402


def test_allocate_quotas_equal_populations() -> None:
    counts = {bucket: 10_000 for bucket in BUCKETS}
    quotas = allocate_quotas(counts, 1000)
    ideals = {
        "pre1990_zh": 562.5,
        "pre1990": 187.5,
        "zh": 187.5,
        "modern": 62.5,
    }
    for bucket in BUCKETS:
        assert abs(quotas[bucket] - ideals[bucket]) <= 1, (
            bucket,
            quotas[bucket],
            ideals[bucket],
        )
    assert sum(quotas.values()) == 1000


def test_allocate_quotas_real_populations() -> None:
    # The eligible populations recorded in BASELINES.md §7; the
    # proportional allocator must reproduce the delivered quotas.
    counts = {
        "pre1990_zh": 854,
        "pre1990": 660_785,
        "zh": 45_610,
        "modern": 11_323_222,
    }
    assert allocate_quotas(counts, 5000) == {
        "pre1990_zh": 3,
        "pre1990": 737,
        "zh": 51,
        "modern": 4209,
    }


def test_allocate_quotas_capped_at_population() -> None:
    counts = {"pre1990_zh": 3, "pre1990": 7, "zh": 0, "modern": 11}
    assert allocate_quotas(counts, 10**9) == counts
    # A bucket whose fair share exceeds its population is capped,
    # and the shortfall is redistributed to the others.
    counts = {"pre1990_zh": 4, "pre1990": 1000, "zh": 1000, "modern": 1000}
    quotas = allocate_quotas(counts, 2000)
    assert quotas["pre1990_zh"] == 4
    assert sum(quotas.values()) == 2000


def test_allocate_quotas_zero_cases() -> None:
    empty = {bucket: 0 for bucket in BUCKETS}
    assert allocate_quotas(empty, 5000) == empty
    counts = {"pre1990_zh": 0, "pre1990": 100, "zh": 100, "modern": 100}
    quotas = allocate_quotas(counts, 0)
    assert quotas == empty
    quotas = allocate_quotas(counts, 300)
    assert quotas["pre1990_zh"] == 0
    assert sum(quotas.values()) == 300


def test_title_tokens_nfkc() -> None:
    assert title_tokens("Ｔｈｅ Ｇｒｅａｔ Ｇａｔｓｂｙ") == title_tokens(
        "The Great Gatsby"
    )
    assert title_tokens("第１２册") == title_tokens("第12册")


def test_volume_re_non_matches() -> None:
    titles = [
        # Bare 册 inside non-volume compounds (real catalogue titles
        # and the §7 hard negatives).
        "深度学习实战手册（R语言版）",
        "党纪党风常用条规手册",
        "周恩来画册",
        "外交官名册",
        # 第-prefixes that must not bridge into a later 册.
        "第三版手册",
        "第一本画册",
        "第一章 名册汇总",
        "第一次印刷画册",
        # Recorded position (BASELINES.md §7): 全册 / 分册 are not
        # positional compounds or 第 forms, so they do not mark a
        # volume. Open question with the owner — if the position
        # changes, this expectation changes with it.
        "中国通史 分册",
        "作家全册",
    ]
    for title in titles:
        assert not VOLUME_RE.search(title), title


def test_volume_re_matches() -> None:
    titles = [
        # Positional compounds: 上/中/下 + 册/卷/篇.
        "丛书（上册）",
        "丛书（中册）",
        "丛书（下册）",
        "丛书（上卷）",
        "丛书（中卷）",
        "丛书（下卷）",
        "丛书（上篇）",
        "丛书（中篇）",
        "丛书（下篇）",
        # Numeral-restricted 第 forms (ASCII, Chinese and
        # full-width numerals).
        "心理学与生活（第20版，第1册）",
        "讲义第十二册",
        "第１２册",
        "第一卷",
        "第108册",
        # A real catalogue title.
        "边界层理论（上册）",
    ]
    for title in titles:
        assert VOLUME_RE.search(title), title


def test_canonicalise_full_width() -> None:
    assert canonicalise("０３０６４０６１５２") == ("9780306406157", None)
    assert canonicalise("９７８０３０６４０６１５７") == ("9780306406157", None)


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
        else:
            print(f"PASS {name}")
    print(f"{len(tests) - failures}/{len(tests)} unit tests passed")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
