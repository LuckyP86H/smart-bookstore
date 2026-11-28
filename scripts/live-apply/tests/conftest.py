"""Fixtures for the WP-L1 tests: scratch Postgres only, never live.

Admin connection: $L1_GATE_ADMIN (libpq conninfo), default
``host=127.0.0.1 port=55432 user=postgres dbname=postgres`` — the WP-L1
scratch cluster. The suite REFUSES any admin host that is not
loopback, so a stray environment can never point it at a remote DB.

Data: $L1_DATA_DIR — a COPY of the seed data dir (parquet/ +
out/slice_manifest.json) in which the PR 7 harvest has been
regenerated (out/enzh_author_aliases.parquet, via
scripts/catalogue/harvest_wikidata_aliases.py --data-dir <copy>).

Template: one database ``l1_template`` holds the "live today" state of
plan §16.1 — migrations through 130500 (labelled pgvector replica, see
scratch_schema.py) and the reference slice loaded by the REAL loader
(load_slice.run_load) with pinyin_key forced to NULL, which is exactly
the live state (loaded 2026-11-21, before PR 7). Each test gets a fresh
clone of it.
"""

from __future__ import annotations

import os
import sys
import uuid
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent))

import scratch_schema  # noqa: E402

ADMIN = os.environ.get(
    "L1_GATE_ADMIN", "host=127.0.0.1 port=55432 user=postgres dbname=postgres")
TEMPLATE = "l1_template"
LOOPBACK = {"127.0.0.1", "localhost", "::1"}


def _conninfo(dbname: str) -> str:
    import psycopg.conninfo as ci

    parts = ci.conninfo_to_dict(ADMIN)
    parts["dbname"] = dbname
    return ci.make_conninfo(**parts)


def _admin():
    import psycopg
    import psycopg.conninfo as ci

    host = ci.conninfo_to_dict(ADMIN).get("host", "")
    if host not in LOOPBACK:
        pytest.exit(f"refusing non-loopback admin host {host!r}", returncode=2)
    try:
        return psycopg.connect(ADMIN, autocommit=True, connect_timeout=3)
    except psycopg.OperationalError as err:
        pytest.skip(f"scratch Postgres not reachable: {err}")


@pytest.fixture(scope="session")
def data_dir() -> Path:
    d = os.environ.get("L1_DATA_DIR")
    if not d:
        pytest.skip("set L1_DATA_DIR (copy of the seed data dir with the "
                    "PR 7 harvest regenerated)")
    p = Path(d)
    if not (p / "out" / "enzh_author_aliases.parquet").exists():
        pytest.skip(f"{p}/out/enzh_author_aliases.parquet missing")
    return p


@pytest.fixture(scope="session")
def template_db(data_dir):
    import psycopg

    import _common

    load_slice = _common.import_load_slice()
    admin = _admin()
    admin.execute(f"DROP DATABASE IF EXISTS {TEMPLATE} WITH (FORCE)")
    admin.execute(f"CREATE DATABASE {TEMPLATE}")
    with psycopg.connect(_conninfo(TEMPLATE)) as conn:
        applied = scratch_schema.build_live_today(conn)
    rows = load_slice.build_rows(data_dir)
    for r in rows["authors"]:
        r["pinyin_key"] = None  # live was loaded before PR 7
    import json
    manifest = json.loads((data_dir / "out" / "slice_manifest.json").read_text())
    snapshot = load_slice.snapshot_id_from_manifest(manifest)
    load_slice.run_load(rows, snapshot, _conninfo(TEMPLATE))
    yield {"name": TEMPLATE, "applied": applied, "snapshot": snapshot}
    admin.close()


@pytest.fixture
def db(template_db):
    """A fresh clone of the template; yields its conninfo string."""
    admin = _admin()
    name = f"l1_t_{uuid.uuid4().hex[:10]}"
    admin.execute(f"CREATE DATABASE {name} TEMPLATE {TEMPLATE}")
    try:
        yield _conninfo(name)
    finally:
        admin.execute(f"DROP DATABASE IF EXISTS {name} WITH (FORCE)")
        admin.close()
