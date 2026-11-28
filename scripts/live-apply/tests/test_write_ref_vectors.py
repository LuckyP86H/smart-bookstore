"""write_ref_vectors.py against scratch Postgres (labelled replica schema).

The real PR 4 parquet is not in the local data dir, so every parquet
here is SYNTHETIC, built with embed_works.py's own schema column names
and contract constants (read via _common.embed_works_contract). The
vectors are random unit vectors; only their shape and provenance
matter to this script.
"""

from __future__ import annotations

import hashlib
import json
import random
from datetime import datetime, timezone

import psycopg
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

import _common
import write_ref_vectors as wrv

CONTRACT = _common.embed_works_contract()
TOTAL_WORKS = 4993


def _work_keys(url):
    with psycopg.connect(url) as conn:
        return [r[0] for r in conn.execute(
            "SELECT source_key FROM ref_works ORDER BY source_key")]


def make_parquet(path, keys, dim=None, model=None, recipe=None, seed=7):
    rnd = random.Random(seed)
    dim = dim or CONTRACT["EXPECTED_DIM"]
    cols = {c: [] for c in CONTRACT["EMBED_SCHEMA_COLUMNS"]}
    for k in keys:
        v = [rnd.gauss(0, 1) for _ in range(dim)]
        n = sum(x * x for x in v) ** 0.5
        cols["work_key"].append(k)
        cols["embedding"].append([x / n for x in v])
        cols["embedding_model"].append(model or CONTRACT["EMBEDDING_MODEL"])
        cols["embedding_recipe"].append(recipe or CONTRACT["RECIPE_ID"])
        cols["embedding_text_hash"].append(hashlib.sha256(k.encode()).hexdigest())
        cols["embedded_at"].append("2026-11-17T10:00:00Z")
    schema = pa.schema([
        ("work_key", pa.string()), ("embedding", pa.list_(pa.float32())),
        ("embedding_model", pa.string()), ("embedding_recipe", pa.string()),
        ("embedding_text_hash", pa.string()), ("embedded_at", pa.string())])
    pq.write_table(pa.table(cols, schema=schema), path)
    return path


def _state(url):
    with psycopg.connect(url) as conn:
        return conn.execute(
            "SELECT count(embedding), count(embedding_model), "
            "md5(coalesce(string_agg(source_key || coalesce(embedding, ''), ',' "
            "ORDER BY source_key), '')) FROM ref_works").fetchone()


def test_contract_read_from_embed_works():
    assert CONTRACT["EMBEDDING_MODEL"] == "@cf/baai/bge-m3"
    assert CONTRACT["EXPECTED_DIM"] == 1024
    assert CONTRACT["RECIPE_ID"].startswith("work-v1:")
    assert CONTRACT["EMBED_SCHEMA_COLUMNS"][:2] == ["work_key", "embedding"]


def test_no_http_client_imported():
    """Importing the script AND resolving its contract and connection
    string (WP-H2: embed_works and load_slice are now imported, not
    parsed) loads no HTTP client and no credential helper."""
    import os
    import sys
    import subprocess
    code = ("import sys; sys.path.insert(0, %r); import write_ref_vectors; "
            "import _common; _common.embed_works_contract(); "
            "_common.database_url(); "
            "bad = [m for m in ('urllib.request', 'http.client', "
            "'dynamic_credentials', 'requests') "
            "if m in sys.modules]; "
            "print(bad, 'embed_works' in sys.modules, "
            "'load_slice' in sys.modules)" % str(_common.REPO /
                                                 "scripts/live-apply"))
    env = {k: v for k, v in os.environ.items() if k != "PYTHONPATH"}
    out = subprocess.run([sys.executable, "-c", code], capture_output=True,
                         text=True, check=True, env=env).stdout.strip()
    assert out == "[] True True"


def test_dry_run_writes_nothing(db, tmp_path):
    keys = _work_keys(db)[:300]
    p = make_parquet(tmp_path / "v.parquet", keys)
    before = _state(db)
    res = wrv.run(db, p, apply=False)
    assert res["before"] == {"total": TOTAL_WORKS, "already_set": 0,
                             "would_update": 300,
                             "no_vector": TOTAL_WORKS - 300,
                             "set_other_model": 0,
                             "parquet_keys_not_in_db": 0}
    assert _state(db) == before and before[0] == 0


def test_apply_full_slice_exact_counts_then_noop(db, tmp_path):
    keys = _work_keys(db)
    assert len(keys) == TOTAL_WORKS
    p = make_parquet(tmp_path / "v.parquet", keys)
    res = wrv.run(db, p, apply=True)
    assert res["updated"] == TOTAL_WORKS
    assert res["after"]["already_set"] == TOTAL_WORKS
    assert res["after"]["would_update"] == 0
    with psycopg.connect(db) as conn:
        row = conn.execute(
            "SELECT count(*) FILTER (WHERE embedding_model = %s "
            "AND embedding_recipe = %s AND embedded_at IS NOT NULL "
            "AND length(embedding_text_hash) = 64), "
            "min(extensions._replica_dims(embedding)), "
            "max(extensions._replica_dims(embedding)) FROM ref_works",
            (CONTRACT["EMBEDDING_MODEL"], CONTRACT["RECIPE_ID"])).fetchone()
    assert row == (TOTAL_WORKS, 1024, 1024)
    first = _state(db)
    again = wrv.run(db, p, apply=True)
    assert again["updated"] == 0 and again["before"]["would_update"] == 0
    assert _state(db) == first


def test_partial_then_complete_only_fills_nulls(db, tmp_path):
    keys = _work_keys(db)[:100]
    wrv.run(db, make_parquet(tmp_path / "a.parquet", keys[:40], seed=1),
            apply=True)
    with psycopg.connect(db) as conn:
        kept = conn.execute("SELECT embedding FROM ref_works "
                            "WHERE source_key = %s", (keys[0],)).fetchone()[0]
    res = wrv.run(db, make_parquet(tmp_path / "b.parquet", keys, seed=2),
                  apply=True)
    assert res["before"]["already_set"] == 40
    assert res["updated"] == 60
    with psycopg.connect(db) as conn:
        assert conn.execute("SELECT embedding FROM ref_works "
                            "WHERE source_key = %s",
                            (keys[0],)).fetchone()[0] == kept


@pytest.mark.parametrize("kwargs,needle", [
    ({"dim": 384}, "dimension 384"),
    ({"dim": 1023}, "dimension 1023"),
    ({"model": "@cf/baai/bge-large-en-v1.5"}, "embedding_model"),
    ({"recipe": "work-v2:title-only"}, "embedding_recipe"),
])
def test_wrong_dimension_model_recipe_refused(db, tmp_path, kwargs, needle):
    keys = _work_keys(db)[:5]
    p = make_parquet(tmp_path / "bad.parquet", keys, **kwargs)
    before = _state(db)
    with pytest.raises(wrv.Refused) as exc:
        wrv.run(db, p, apply=True)
    assert needle in exc.value.message
    assert _state(db) == before


def test_embed_run_record_disagreement_refused(db, tmp_path):
    keys = _work_keys(db)[:5]
    p = make_parquet(tmp_path / "v.parquet", keys)
    (tmp_path / "embed_run.json").write_text(json.dumps(
        {"model": "@cf/other/model", "recipe": CONTRACT["RECIPE_ID"],
         "dim": 1024, "rows": 5}))
    with pytest.raises(wrv.Refused) as exc:
        wrv.run(db, p, apply=True)
    assert "embed_run.json model" in exc.value.message


def test_contract_dim_must_match_column(db, tmp_path):
    keys = _work_keys(db)[:5]
    p = make_parquet(tmp_path / "v.parquet", keys, dim=768)
    bad = dict(CONTRACT, EXPECTED_DIM=768)
    with pytest.raises(wrv.Refused) as exc:
        wrv.run(db, p, apply=True, contract=bad)
    assert "halfvec(1024)" in exc.value.message


def test_replica_column_enforces_1024(db):
    """Fidelity check of the labelled replica: the column refuses a
    wrong-length vector the way halfvec(1024)'s typmod would."""
    with psycopg.connect(db) as conn:
        with pytest.raises(psycopg.errors.CheckViolation):
            conn.execute("UPDATE ref_works SET embedding = '[1,2,3]' "
                         "WHERE id = (SELECT min(id) FROM ref_works)")


def test_cli_dry_run_never_prints_dsn(db, tmp_path, monkeypatch, capsys):
    keys = _work_keys(db)[:10]
    p = make_parquet(tmp_path / "v.parquet", keys)
    monkeypatch.setenv("DATABASE_URL", db)
    assert wrv.main(["--parquet", str(p)]) == 0
    out = capsys.readouterr().out
    assert "would_update=10" in out and "neurons spent: 0" in out
    assert db not in out


@pytest.mark.parametrize("bad", ["yesterday", "2026-13-01T00:00:00Z", 1700000000])
def test_embedded_at_type_refused_before_connect(tmp_path, bad):
    p = make_parquet(tmp_path / "v.parquet", ["/works/OL1W", "/works/OL2W"])
    t = pq.read_table(p).to_pylist()
    rows = {c: [r[c] for r in t] for c in t[0]}
    # a str is replaced in row 1 only; a non-str fills the whole column
    # (one parquet column, one type)
    rows["embedded_at"] = ([rows["embedded_at"][0], bad]
                           if isinstance(bad, str) else [bad, bad])
    pq.write_table(pa.table(rows), p)
    with pytest.raises(wrv.Refused) as exc:
        # no database URL: the refusal must come before any connection
        wrv.run("postgresql://invalid.invalid/none", p, apply=True)
    assert exc.value.code == 2
    assert "embedded_at" in exc.value.message


def test_embedded_at_accepts_iso_and_datetime():
    assert wrv._is_timestamp("2026-11-17T10:00:00Z")
    assert wrv._is_timestamp("2026-11-17T10:00:00+00:00")
    assert wrv._is_timestamp(datetime(2026, 11, 17, tzinfo=timezone.utc))
    assert not wrv._is_timestamp("")
    assert not wrv._is_timestamp(None)


def test_contract_parse_failure_exits_2(tmp_path):
    fake = tmp_path / "embed_works.py"
    fake.write_text('EMBEDDING_MODEL = "@cf/baai/bge-m3"\n')
    with pytest.raises(_common.BadInput) as exc:
        _common.embed_works_contract(fake)
    assert exc.value.code == 2
    assert "EXPECTED_DIM" in exc.value.message


def test_contract_import_failure_exits_2(tmp_path):
    fake = tmp_path / "embed_works.py"
    fake.write_text('raise RuntimeError("boom")\n')
    with pytest.raises(_common.BadInput) as exc:
        _common.embed_works_contract(fake)
    assert exc.value.code == 2
    assert "could not import" in exc.value.message


def test_contract_non_schema_exits_2(tmp_path):
    fake = tmp_path / "embed_works.py"
    fake.write_text(
        'EMBEDDING_MODEL = "@cf/baai/bge-m3"\nEXPECTED_DIM = 1024\n'
        'RECIPE_ID = "r1"\nEMBED_SCHEMA = "x"\n')
    with pytest.raises(_common.BadInput) as exc:
        _common.embed_works_contract(fake)
    assert exc.value.code == 2
    assert "EMBED_SCHEMA_COLUMNS" in exc.value.message


def test_cli_refusal_exits_2(tmp_path, monkeypatch, capsys):
    p = make_parquet(tmp_path / "v.parquet", ["/works/OL1W"], dim=384)
    monkeypatch.setenv("DATABASE_URL", "postgresql://invalid.invalid/none")
    assert wrv.main(["--parquet", str(p)]) == 2
    assert "REFUSED: " in capsys.readouterr().err
