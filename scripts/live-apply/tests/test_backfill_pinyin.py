"""backfill_pinyin.py against scratch Postgres (labelled replica schema)."""

from __future__ import annotations

import psycopg
import pytest

import backfill_pinyin

# From the regenerated PR 7 harvest + the real loader's derivation:
# 5,070 slice authors, 1,109 distinct authors carry a pinyin key
# (PR 7 log: "1,110 rows covering 1,109 distinct authors").
TOTAL = 5070
WITH_KEY = 1109


def _state(url):
    with psycopg.connect(url) as conn:
        return conn.execute(
            "SELECT count(*), count(pinyin_key), "
            "md5(string_agg(source_key || '=' || coalesce(pinyin_key, ''), ',' "
            "ORDER BY source_key)) FROM ref_authors").fetchone()


def test_dry_run_writes_nothing(db, data_dir):
    before = _state(db)
    res = backfill_pinyin.run(db, data_dir, apply=False)
    assert res["applied"] is False
    assert res["before"] == {
        "total": TOTAL, "already_set": 0, "would_update": WITH_KEY,
        "no_key": TOTAL - WITH_KEY, "conflicts": 0,
        "harvest_keys_not_in_db": 0}
    assert _state(db) == before
    assert before[1] == 0


def test_apply_sets_exact_counts_and_loader_values(db, data_dir):
    res = backfill_pinyin.run(db, data_dir, apply=True)
    assert res["applied"] is True
    assert res["updated"] == WITH_KEY
    assert res["after"]["already_set"] == WITH_KEY
    assert res["after"]["would_update"] == 0
    assert res["after"]["no_key"] == TOTAL - WITH_KEY
    # Values equal what the loader itself would have inserted.
    targets = backfill_pinyin.harvest_targets(data_dir)
    with psycopg.connect(db) as conn:
        got = dict(conn.execute(
            "SELECT source_key, pinyin_key FROM ref_authors "
            "WHERE pinyin_key IS NOT NULL").fetchall())
    assert got == targets


def test_second_apply_is_noop(db, data_dir):
    backfill_pinyin.run(db, data_dir, apply=True)
    after_first = _state(db)
    res = backfill_pinyin.run(db, data_dir, apply=True)
    assert res["updated"] == 0
    assert res["before"]["would_update"] == 0
    assert _state(db) == after_first


def test_existing_key_never_overwritten_and_reported(db, data_dir):
    targets = backfill_pinyin.harvest_targets(data_dir)
    victim = sorted(targets)[0]
    with psycopg.connect(db) as conn:
        conn.execute("UPDATE ref_authors SET pinyin_key = 'hand set' "
                     "WHERE source_key = %s", (victim,))
    res = backfill_pinyin.run(db, data_dir, apply=True)
    assert res["before"]["conflicts"] == 1
    assert res["updated"] == WITH_KEY - 1
    with psycopg.connect(db) as conn:
        assert conn.execute("SELECT pinyin_key FROM ref_authors "
                            "WHERE source_key = %s", (victim,)).fetchone()[0] \
            == "hand set"


def test_cli_dry_run_and_missing_env(db, data_dir, monkeypatch, capsys):
    monkeypatch.delenv("DATABASE_URL", raising=False)
    assert backfill_pinyin.main(["--data-dir", str(data_dir)]) == 2
    monkeypatch.setenv("DATABASE_URL", db)
    assert backfill_pinyin.main(["--data-dir", str(data_dir)]) == 0
    out = capsys.readouterr().out
    assert "DRY RUN" in out and f"would_update={WITH_KEY}" in out
    assert db not in out  # DSN never printed


def test_missing_harvest_refused(db, tmp_path, monkeypatch, capsys):
    with pytest.raises(SystemExit) as exc:
        backfill_pinyin.run(db, tmp_path, apply=True)
    assert exc.value.code == 2  # bad input, not the mismatch code 1
    monkeypatch.setenv("DATABASE_URL", db)
    assert backfill_pinyin.main(["--data-dir", str(tmp_path)]) == 2
    assert "enzh_author_aliases.parquet not found" in capsys.readouterr().err


def test_unknown_snapshot_exits_2(db, data_dir, monkeypatch, capsys):
    before = _state(db)
    monkeypatch.setenv("DATABASE_URL", db)
    assert backfill_pinyin.main(["--data-dir", str(data_dir), "--apply",
                                 "--snapshot-id", "ol-1999-01-01"]) == 2
    assert "not present in ref_authors" in capsys.readouterr().err
    assert _state(db) == before
