"""Shared plumbing for the WP-L1 live-apply scripts.

Kept deliberately small. What is NOT here, because it already exists
and is imported instead:

* the pinyin derivation and harvest reading -> ``load_slice.build_rows``
  (scripts/seed/load_slice.py), so the backfill writes exactly the value
  a fresh load would have inserted;
* the embedding model id / dimension / recipe id / parquet schema ->
  ``scripts/catalogue/embed_works.py``, read by ``embed_works_contract``
  below without executing that module (see its docstring).

Connection contract (the same one load_slice.py uses): the connection
string comes from ``$DATABASE_URL`` and nothing else, and is handed
straight to ``psycopg.connect``. These scripts never print it, never
log it and never accept it on the command line (argv is visible in
``ps`` and shell history).
"""

from __future__ import annotations

import ast
import os
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
SEED_DIR = REPO / "scripts" / "seed"
CATALOGUE_DIR = REPO / "scripts" / "catalogue"
EMBED_WORKS = CATALOGUE_DIR / "embed_works.py"

# The column the live schema declares (20261111130000:
# ref_works.embedding extensions.halfvec(1024)). embed_works.py's
# EXPECTED_DIM must agree with it; write_ref_vectors refuses otherwise.
REF_WORKS_EMBEDDING_DIM = 1024


class BadInput(SystemExit):
    """Bad input or environment: exit 2, as both scripts document.

    A bare ``SystemExit("...")`` would exit 1, the code reserved for a
    rolled-back count mismatch. The message goes to stderr once, here.
    """

    prefix = "ERROR"

    def __init__(self, message: str):
        print(f"{self.prefix}: {message}", file=sys.stderr)
        super().__init__(2)
        self.message = message


def import_load_slice():
    """Import scripts/seed/load_slice.py (pinyin derivation lives there)."""
    if str(SEED_DIR) not in sys.path:
        sys.path.insert(0, str(SEED_DIR))
    import load_slice  # noqa: PLC0415

    return load_slice


def database_url() -> str | None:
    """$DATABASE_URL or None. The value is never printed."""
    value = os.environ.get("DATABASE_URL", "").strip()
    return value or None


def connect(url: str):
    import psycopg  # noqa: PLC0415

    return psycopg.connect(url)


def default_data_dir() -> str | None:
    return os.environ.get("DATA_DIR")


def resolve_snapshot(conn, table: str, requested: str | None) -> str:
    """The snapshot to act on: --snapshot-id, else the ONE openlibrary
    snapshot present in ``table`` (the generate_synthetic.py rule).
    Refuses when the table holds zero or several snapshots."""
    with conn.cursor() as cur:
        cur.execute(
            f"SELECT DISTINCT snapshot_id FROM public.{table} "
            "WHERE source = 'openlibrary' ORDER BY 1")
        found = [r[0] for r in cur.fetchall()]
    if requested:
        if requested not in found:
            raise BadInput(
                f"snapshot {requested!r} not present in {table} "
                f"(found {found})")
        return requested
    if len(found) != 1:
        raise BadInput(
            f"cannot pick a snapshot in {table} (found {found}); "
            "pass --snapshot-id")
    return found[0]


def embed_works_contract(path: Path = EMBED_WORKS) -> dict:
    """Read EMBEDDING_MODEL, EXPECTED_DIM, RECIPE_ID and the EMBED_SCHEMA
    column names from embed_works.py's source.

    Why parse instead of ``import embed_works``: that module imports the
    Workers AI REST client's credential helper at import time (from a
    VM-only path), so importing it fails off the VM and, on the VM,
    would load a network-capable client into a job whose contract is
    "zero API calls". Parsing the literals reads the single source of
    truth without executing it; nothing is copied.
    """
    tree = ast.parse(path.read_text(encoding="utf-8"))
    wanted = {"EMBEDDING_MODEL", "EXPECTED_DIM", "RECIPE_ID"}
    out: dict = {}
    for node in tree.body:
        if not isinstance(node, ast.Assign) or len(node.targets) != 1:
            continue
        target = node.targets[0]
        if not isinstance(target, ast.Name):
            continue
        if target.id in wanted:
            out[target.id] = ast.literal_eval(node.value)
        elif target.id == "EMBED_SCHEMA":
            # pa.schema([("work_key", pa.string()), ...])
            call = node.value
            fields = call.args[0].elts  # type: ignore[attr-defined]
            out["EMBED_SCHEMA_COLUMNS"] = [
                ast.literal_eval(f.elts[0]) for f in fields]
    missing = (wanted | {"EMBED_SCHEMA_COLUMNS"}) - set(out)
    if missing:
        raise BadInput(
            f"could not read {sorted(missing)} from {path}")
    return out
