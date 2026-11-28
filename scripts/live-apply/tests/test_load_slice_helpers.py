"""load_slice.py's importable helpers (WP-H2) and the kit's use of them.

``pinyin_by_author``, ``snapshot_id_from_manifest`` and
``database_url_from_env`` replace logic that was inline in
``load_slice.build_rows`` / ``main``. The ``_inline_*`` functions below
are that inline logic, copied verbatim from load_slice.py at d7788b4
and kept ONLY as test oracles. Everything except the last test needs no
Postgres and no data dir (fixtures are SYNTHETIC parquet files).
"""

from __future__ import annotations

import os
import random

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

import _common
import backfill_pinyin

load_slice = _common.import_load_slice()


# -- oracles: the pre-WP-H2 inline code, verbatim -------------------------

def _inline_pinyin(data_dir):
    pinyin_by_author: dict[str, str] = {}
    harvest_path = data_dir / "out" / "enzh_author_aliases.parquet"
    if harvest_path.exists():
        for row in pq.read_table(harvest_path).to_pylist():
            if row.get("pinyin_key"):
                pinyin_by_author.setdefault(
                    row["author_key"], row["pinyin_key"])
    return pinyin_by_author


def _inline_snapshot(manifest):
    return "ol-" + manifest["generated_at"][:10]


def _inline_database_url():
    return os.environ.get("DATABASE_URL")


# -- tests ---------------------------------------------------------------

def _write_harvest(data_dir, rows):
    (data_dir / "out").mkdir(parents=True, exist_ok=True)
    table = pa.table({
        "author_key": [r[0] for r in rows],
        "pinyin_key": [r[1] for r in rows],
    }, schema=pa.schema([("author_key", pa.string()),
                         ("pinyin_key", pa.string())]))
    pq.write_table(table, data_dir / "out" / "enzh_author_aliases.parquet")


def test_pinyin_by_author_matches_inline_code(tmp_path):
    rnd = random.Random(5)
    for trial in range(40):
        d = tmp_path / f"t{trial}"
        rows = []
        for _ in range(rnd.randint(0, 60)):
            key = f"/authors/OL{rnd.randint(1, 15)}A"
            val = rnd.choice([None, "", "cao xueqin", "lu xun", "ba jin"])
            rows.append((key, val))
        _write_harvest(d, rows)
        assert load_slice.pinyin_by_author(d) == _inline_pinyin(d)


def test_pinyin_by_author_first_key_wins_and_skips_empty(tmp_path):
    _write_harvest(tmp_path, [("/authors/OL1A", ""),
                              ("/authors/OL1A", "cao xueqin"),
                              ("/authors/OL1A", "tsao hsueh-chin"),
                              ("/authors/OL2A", None)])
    assert load_slice.pinyin_by_author(tmp_path) == {
        "/authors/OL1A": "cao xueqin"}


def test_pinyin_by_author_absent_harvest_is_empty(tmp_path):
    assert load_slice.pinyin_by_author(tmp_path) == {} == \
        _inline_pinyin(tmp_path)


def test_snapshot_id_from_manifest_matches_inline_code():
    for generated_at in ("2026-11-13T08:00:00Z", "2026-11-13",
                         "2026-01-02T23:59:59+00:00"):
        manifest = {"generated_at": generated_at}
        assert load_slice.snapshot_id_from_manifest(manifest) == \
            _inline_snapshot(manifest)
    assert load_slice.snapshot_id_from_manifest(
        {"generated_at": "2026-11-13T08:00:00Z"}) == "ol-2026-11-13"
    with pytest.raises(KeyError):
        load_slice.snapshot_id_from_manifest({})


@pytest.mark.parametrize("value", [None, "", "   ", "postgresql://x/y"])
def test_database_url_from_env_matches_inline_code(monkeypatch, value):
    if value is None:
        monkeypatch.delenv("DATABASE_URL", raising=False)
    else:
        monkeypatch.setenv("DATABASE_URL", value)
    assert load_slice.database_url_from_env() == _inline_database_url()
    # The kit keeps its own pre-WP-H2 rule on top: blank -> None.
    expected_kit = (value or "").strip() or None
    assert _common.database_url() == expected_kit


def test_harvest_path_is_the_loader_path():
    assert str(backfill_pinyin.HARVEST) == "out/enzh_author_aliases.parquet"


def test_backfill_targets_equal_build_rows_on_the_slice(data_dir):
    """On the real slice, the helper gives exactly the keys the loader
    writes (build_rows' pinyin_key per inserted author)."""
    rows = load_slice.build_rows(data_dir)
    via_build_rows = {r["source_key"]: r["pinyin_key"]
                      for r in rows["authors"] if r["pinyin_key"]}
    assert backfill_pinyin.harvest_targets(data_dir) == via_build_rows
