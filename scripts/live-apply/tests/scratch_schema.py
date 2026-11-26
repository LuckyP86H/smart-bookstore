"""Scratch-Postgres schema for the WP-L1 tests — NEVER a live database.

Builds the schema from the REAL repo migrations, in filename order, on
top of the repo's own environment scaffolding
(scripts/schema/scaffolding.sql: the `extensions` schema, anon /
authenticated roles, the rls_auto_enable stub).

LABELLED REPLICA (pgvector): the scratch cluster (Homebrew PostgreSQL
18) has pg_trgm but NOT pgvector, the same standing limitation as the
PR 5/6/7 gates. Rather than hand-copying tables (the PR 5 gate's
approach), the real migration text is applied with ONE mechanical
rewrite, so every non-vector column comes from the shipped files:

* ``create extension ... vector ...``      -> dropped;
* ``extensions.vector(N)``                 -> domain ``extensions.vector_rN``;
* ``extensions.halfvec(N)``                -> domain ``extensions.halfvec_rN``;
* ``create index ... using hnsw (...)``    -> dropped (no ANN index);

where each ``*_rN`` domain is text in pgvector's '[x,y,...]' literal
form with a CHECK that the element count is exactly N (so the
column's dimension is enforced, as pgvector's typmod would), plus a
dimensionless ``extensions.halfvec`` / ``extensions.vector`` domain so
the scripts' explicit ``::extensions.halfvec`` cast parses unchanged.
What this replica cannot show: pgvector's own text parser, float16
rounding, and the HNSW index build. Those run only on the live
(pgvector) database, i.e. in the owner's RUNBOOK steps.
"""

from __future__ import annotations

import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
MIGRATIONS = REPO / "supabase" / "migrations"
SCAFFOLDING = REPO / "scripts" / "schema" / "scaffolding.sql"

LIVE_TODAY_LAST = "20261111130500"  # plan §16.1: applied through 130500

VECTOR_REPLICA = """
create or replace function extensions._replica_dims(v text)
returns integer language sql immutable as $$
  select case when v ~ '^\\[.*\\]$'
              then coalesce(array_length(string_to_array(btrim(v, '[]'), ','), 1), 0)
         end
$$;
create domain extensions.vector as text
  check (value ~ '^\\[.*\\]$');
create domain extensions.halfvec as text
  check (value ~ '^\\[.*\\]$');
"""

_TYPE_RE = re.compile(r"extensions\.(vector|halfvec)\((\d+)\)")
_HNSW_RE = re.compile(r"create index[^;]*using hnsw[^;]*;", re.I | re.S)
_EXT_RE = re.compile(r"create extension if not exists vector[^;]*;", re.I)


def migration_files(upto: str | None = None, start: str | None = None):
    files = sorted(MIGRATIONS.glob("*.sql"))
    out = []
    for f in files:
        stamp = f.name.split("_", 1)[0]
        if start and stamp < start:
            continue
        if upto and stamp > upto:
            continue
        out.append(f)
    return out


def rewrite(sql: str, domains: set[tuple[str, int]]) -> str:
    sql = _EXT_RE.sub("-- [replica] pgvector extension not available", sql)
    sql = _HNSW_RE.sub("-- [replica] hnsw index dropped", sql)

    def sub(m):
        kind, n = m.group(1), int(m.group(2))
        domains.add((kind, n))
        return f"extensions.{kind}_r{n}"

    return _TYPE_RE.sub(sub, sql)


def domain_ddl(kind: str, n: int) -> str:
    return (f"do $$ begin if to_regtype('extensions.{kind}_r{n}') is null then "
            f"create domain extensions.{kind}_r{n} as text "
            f"check (extensions._replica_dims(value) = {n}); end if; end $$;")


def apply_migrations(conn, files) -> list[str]:
    applied = []
    for f in files:
        domains: set[tuple[str, int]] = set()
        sql = rewrite(f.read_text(encoding="utf-8"), domains)
        with conn.cursor() as cur:
            for kind, n in sorted(domains):
                cur.execute(domain_ddl(kind, n))
            cur.execute(sql)
        applied.append(f.name)
    conn.commit()
    return applied


def build_live_today(conn) -> list[str]:
    """Scaffolding + replica + migrations through 130500 (§16.1 state)."""
    with conn.cursor() as cur:
        cur.execute(SCAFFOLDING.read_text(encoding="utf-8"))
        cur.execute(VECTOR_REPLICA)
    conn.commit()
    return apply_migrations(conn, migration_files(upto=LIVE_TODAY_LAST))
