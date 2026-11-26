"""verify_live.sql walked through the runbook on scratch Postgres.

Proves on the labelled replica (see scratch_schema.py) that:
* the file runs in a READ-ONLY session through psql (as RUNBOOK.md
  tells the owner to run it) and parses before, during and after;
* on the §16.1 "live today" state every check reads its expect_now;
* each step flips exactly the checks whose flips_at names it, to their
  expect_done value.

Step S6's cloud accounts (`npm run seed:cloud`, Node) and link_seed.ts
(esbuild + Node) are NOT run here; the synthetic generator is, so
V21-V23 are proven and V20/V24/V25 are checked only in the partial
form stated below.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

import psycopg
import pytest

import _common
import backfill_pinyin
import scratch_schema
import write_ref_vectors as wrv
from test_write_ref_vectors import make_parquet

VERIFY = Path(__file__).resolve().parents[1] / "verify_live.sql"
_BREW_PSQL = "/opt/homebrew/opt/postgresql@18/bin/psql"
PSQL = shutil.which("psql") or (
    _BREW_PSQL if os.access(_BREW_PSQL, os.X_OK) else None)
needs_psql = pytest.mark.skipif(PSQL is None, reason="psql not available")

# Replica spelling of V06 (no pgvector on the scratch cluster).
REPLICA = {
    ("V06", "vector(384) (384)"): "vector_r384 (384)",
    ("V06", "vector(1024) (1024)"): "vector_r1024 (1024)",
}


def verify(url) -> dict[str, dict]:
    """Run verify_live.sql via psql in a read-only session."""
    env = dict(os.environ, PGOPTIONS="-c default_transaction_read_only=on")
    out = subprocess.run(
        [PSQL, url, "-X", "-q", "-A", "-F", "\x1f", "-t",
         "-v", "ON_ERROR_STOP=1", "-f", str(VERIFY)],
        capture_output=True, text=True, env=env, check=True).stdout
    rows = {}
    for line in out.strip().splitlines():
        i, name, actual, now, flips, done = line.split("\x1f")
        rows[i] = {"actual": actual, "now": now, "flips": flips, "done": done}
    return rows


def expected(row, which, check_id):
    value = row[which]
    return REPLICA.get((check_id, value), value)


def assert_state(rows, done_steps: set[str], skip=()):
    for check_id, row in rows.items():
        if check_id in skip:
            continue
        which = "done" if row["flips"] in done_steps else "now"
        assert row["actual"] == expected(row, which, check_id), \
            (check_id, row)


def apply(url, prefix):
    with psycopg.connect(url) as conn:
        return scratch_schema.apply_migrations(
            conn, scratch_schema.migration_files(start=prefix, upto=prefix))


def test_verify_is_read_only_text():
    sql = VERIFY.read_text().lower()
    code = "\n".join(l.split("--")[0] for l in sql.splitlines())
    for word in ("insert ", "update ", "delete ", "create ", "alter ",
                 "drop ", "truncate ", "grant ", "copy "):
        assert word not in code, word


@needs_psql
def test_runbook_walk(db, data_dir, tmp_path):
    rows = verify(db)
    assert len(rows) == 25
    assert_state(rows, set())  # §16.1 state

    apply(db, "20261111130600")
    assert_state(verify(db), {"S1"})

    apply(db, "20261111130700")
    assert_state(verify(db), {"S1", "S2"})

    apply(db, "20261111130800")
    done = {"S1", "S2", "S3"}
    assert_state(verify(db), done)

    backfill_pinyin.run(db, data_dir, apply=True)
    done.add("S4")
    assert_state(verify(db), done)

    with psycopg.connect(db) as conn:
        keys = [r[0] for r in conn.execute(
            "SELECT source_key FROM ref_works ORDER BY 1")]
    wrv.run(db, make_parquet(tmp_path / "v.parquet", keys), apply=True)
    done.add("S5")
    rows = verify(db)
    assert_state(rows, done)

    # S6, partial: the synthetic generator only (no cloud accounts,
    # no link_seed — see module docstring).
    env = dict(os.environ, DATABASE_URL=db, DATA_DIR=str(data_dir))
    gen = _common.SEED_DIR / "generate_synthetic.py"
    res = subprocess.run([sys.executable, str(gen), "--staging"],
                         env=env, capture_output=True, text=True)
    assert res.returncode == 0, res.stdout + res.stderr
    rows = verify(db)
    assert rows["V21"]["actual"] == rows["V21"]["done"] == "8 / 8"
    assert rows["V22"]["actual"] == "1" and rows["V23"]["actual"] == "1"
    assert rows["V20"]["actual"] == "4 / 4"  # + 3 cloud accounts = 7 / 4
    assert rows["V08"]["actual"] == rows["V08"]["now"] == "0"  # until S6r
    assert rows["V24"]["actual"] == "none"   # link_seed not run here
    for check_id in ("V01", "V02", "V03", "V04", "V05", "V06", "V07",
                     "V09", "V10", "V11", "V12", "V13", "V14", "V15",
                     "V16", "V17", "V18", "V19"):
        assert rows[check_id]["actual"] == expected(rows[check_id], "done",
                                                    check_id), check_id

    # S6r, simulated: reembed_books.py needs Workers AI (VM only), so the
    # walk writes 1024-d vectors the way its UPDATE does.
    vec = "[" + ",".join(["0.03125"] * 1024) + "]"
    with psycopg.connect(db) as conn:
        conn.execute("UPDATE public.books SET embedding = %s::extensions.vector "
                     "WHERE embedding IS NULL", (vec,))
    rows = verify(db)
    assert rows["V08"]["actual"] == rows["V08"]["done"] == "8"
