"""Shared plumbing for the WP-L1 live-apply scripts.

Kept deliberately small. What is NOT here, because it already exists
and is imported instead (WP-H2 finished the job: nothing below
re-derives the loader's logic or parses another module's source):

* the pinyin harvest read -> ``load_slice.pinyin_by_author``, the
  snapshot id derivation -> ``load_slice.snapshot_id_from_manifest``
  and the connection contract -> ``load_slice.database_url_from_env``
  (scripts/seed/load_slice.py), so the backfill writes exactly the
  value a fresh load would have inserted;
* the embedding model id / dimension / recipe id / parquet schema ->
  ``scripts/catalogue/embed_works.py``, imported by
  ``embed_works_contract`` below. Since WP-H2 that module loads neither
  its credential helper nor an HTTP client at import, so importing it
  keeps this kit's "zero API calls, no HTTP client" contract
  (``tests/test_write_ref_vectors.py::test_no_http_client_imported``).

Connection contract (the same one load_slice.py uses): the connection
string comes from ``$DATABASE_URL`` and nothing else, and is handed
straight to ``psycopg.connect``. These scripts never print it, never
log it and never accept it on the command line (argv is visible in
``ps`` and shell history).
"""

from __future__ import annotations

import importlib.util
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
    """Import scripts/seed/load_slice.py (the loader's helpers live there)."""
    if str(SEED_DIR) not in sys.path:
        sys.path.insert(0, str(SEED_DIR))
    import load_slice  # noqa: PLC0415

    return load_slice


def database_url() -> str | None:
    """``load_slice.database_url_from_env()``, stripped; None when unset
    or blank (this kit refuses a blank value up front rather than hand
    it to psycopg, as it did before WP-H2). Never printed."""
    value = (import_load_slice().database_url_from_env() or "").strip()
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


def _import_embed_works(path: Path):
    """The embed_works module: the normal import for the real file, a
    private load for any other path (a test points it at a fake)."""
    if path.resolve() == EMBED_WORKS.resolve():
        if str(CATALOGUE_DIR) not in sys.path:
            sys.path.insert(0, str(CATALOGUE_DIR))
        import embed_works  # noqa: PLC0415

        return embed_works
    spec = importlib.util.spec_from_file_location(
        "_embed_works_at_path", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)  # type: ignore[union-attr]
    return module


def embed_works_contract(path: Path = EMBED_WORKS) -> dict:
    """EMBEDDING_MODEL, EXPECTED_DIM, RECIPE_ID and the EMBED_SCHEMA
    column names, imported from embed_works.py, the single source of
    truth (nothing is copied). Refuses (exit 2) when any is missing.

    Before WP-H2 these were parsed from the source with ``ast``,
    because the module imported its VM-only credential helper at load.
    It no longer does, nor does it load an HTTP client at import.
    """
    try:
        module = _import_embed_works(path)
    except Exception as err:  # noqa: BLE001 - a bad contract file is bad input
        raise BadInput(
            f"could not import {path} ({type(err).__name__})") from err
    out: dict = {name: getattr(module, name)
                 for name in ("EMBEDDING_MODEL", "EXPECTED_DIM", "RECIPE_ID")
                 if hasattr(module, name)}
    names = getattr(getattr(module, "EMBED_SCHEMA", None), "names", None)
    if names is not None:
        out["EMBED_SCHEMA_COLUMNS"] = list(names)
    missing = {"EMBEDDING_MODEL", "EXPECTED_DIM", "RECIPE_ID",
               "EMBED_SCHEMA_COLUMNS"} - set(out)
    if missing:
        raise BadInput(
            f"could not read {sorted(missing)} from {path}")
    return out
