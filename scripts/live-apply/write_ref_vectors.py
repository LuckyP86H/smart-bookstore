#!/usr/bin/env python3
"""Write PR 4's precomputed bge-m3 work vectors into ref_works.embedding.

PR 4 (scripts/catalogue/embed_works.py) already embedded the 4,993 slice
works into ``$DATA_DIR/out/ref_work_embeddings.parquet`` (618 neurons,
spent then). This script only COPIES those vectors into the live
column; it makes no API call and spends zero neurons. It imports no
HTTP client.

Refusals, all checked BEFORE any database connection:
* the parquet lacks a column of embed_works.py's EMBED_SCHEMA;
* any row's embedding_model differs from embed_works.EMBEDDING_MODEL,
  or embedding_recipe differs from embed_works.RECIPE_ID;
* any vector's length differs from 1024 (the column is halfvec(1024);
  embed_works.EXPECTED_DIM must also be 1024);
* non-finite values, or values outside halfvec's range (|x| > 65504);
* duplicate work keys, a malformed text hash, or an ``embedded_at``
  that is not a datetime / ISO-8601 timestamp string;
* ``out/embed_run.json`` (when present next to the parquet) disagrees
  on model, recipe, dimension or row count.

Contract (same as backfill_pinyin.py):
* default DRY RUN, read-only transaction, counts only;
* ``--apply`` = ONE transaction, UPDATE ... WHERE embedding IS NULL,
  keyed by (source, source_key, snapshot_id), provenance columns
  (embedding_model / _recipe / _text_hash / embedded_at) written from
  the parquet; updated count must equal would-update or it rolls back;
* re-runs are no-ops; $DATABASE_URL only, never printed.

Usage:
    DATA_DIR=<dir with out/ref_work_embeddings.parquet> \
    DATABASE_URL=<owner's connection string> \
        python scripts/live-apply/write_ref_vectors.py [--apply] \
            [--parquet PATH] [--snapshot-id ID] [--batch-size N]

Exit codes: 0 ok · 1 count mismatch (rolled back) · 2 bad input/env.
"""

from __future__ import annotations

import argparse
import json
import math
import re
import sys
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import _common  # noqa: E402

DEFAULT_PARQUET = Path("out") / "ref_work_embeddings.parquet"
HALFVEC_MAX = 65504.0
HASH_RE = re.compile(r"^[0-9a-f]{64}$")


class Refused(_common.BadInput):
    """Input refused before any database work (exit 2)."""

    prefix = "REFUSED"


class _Mismatch(RuntimeError):
    pass


def _is_timestamp(value) -> bool:
    """True for a datetime, or an ISO-8601 string (a trailing ``Z``, as
    embed_works.py writes, is accepted on every Python 3). Checked here
    so a bad value is refused before any connection rather than failing
    inside the UPDATE's ``::timestamptz`` cast."""
    if isinstance(value, datetime):
        return True
    if not isinstance(value, str):
        return False
    text = value[:-1] + "+00:00" if value.endswith("Z") else value
    try:
        datetime.fromisoformat(text)
    except ValueError:
        return False
    return True


def load_vectors(parquet: Path, contract: dict | None = None) -> list[dict]:
    """Read and validate the parquet; returns rows ready to write."""
    import pyarrow.parquet as pq  # noqa: PLC0415

    contract = contract or _common.embed_works_contract()
    model = contract["EMBEDDING_MODEL"]
    recipe = contract["RECIPE_ID"]
    dim = contract["EXPECTED_DIM"]
    if dim != _common.REF_WORKS_EMBEDDING_DIM:
        raise Refused(f"embed_works.EXPECTED_DIM={dim} but ref_works."
                      f"embedding is halfvec({_common.REF_WORKS_EMBEDDING_DIM})")
    if not parquet.exists():
        raise Refused(f"{parquet} not found")
    table = pq.read_table(parquet)
    missing = [c for c in contract["EMBED_SCHEMA_COLUMNS"]
               if c not in table.column_names]
    if missing:
        raise Refused(f"parquet lacks columns {missing}")
    rows = table.select(contract["EMBED_SCHEMA_COLUMNS"]).to_pylist()
    seen: set[str] = set()
    for i, r in enumerate(rows):
        where = f"row {i} ({r['work_key']})"
        if not r["work_key"] or r["work_key"] in seen:
            raise Refused(f"{where}: empty or duplicate work_key")
        seen.add(r["work_key"])
        if r["embedding_model"] != model:
            raise Refused(f"{where}: embedding_model "
                          f"{r['embedding_model']!r} != {model!r}")
        if r["embedding_recipe"] != recipe:
            raise Refused(f"{where}: embedding_recipe "
                          f"{r['embedding_recipe']!r} != {recipe!r}")
        vec = r["embedding"]
        if vec is None or len(vec) != dim:
            raise Refused(f"{where}: dimension "
                          f"{None if vec is None else len(vec)} != {dim}")
        if not all(math.isfinite(x) and abs(x) <= HALFVEC_MAX for x in vec):
            raise Refused(f"{where}: non-finite or out-of-halfvec-range value")
        if not HASH_RE.match(r["embedding_text_hash"] or ""):
            raise Refused(f"{where}: malformed embedding_text_hash")
        if not r["embedded_at"]:
            raise Refused(f"{where}: embedded_at missing")
        if not _is_timestamp(r["embedded_at"]):
            raise Refused(f"{where}: embedded_at {r['embedded_at']!r} is "
                          "not an ISO-8601 timestamp")
    run_record = parquet.parent / "embed_run.json"
    if run_record.exists():
        rec = json.loads(run_record.read_text(encoding="utf-8"))
        for field, want in (("model", model), ("recipe", recipe),
                            ("dim", dim), ("rows", len(rows))):
            if field in rec and rec[field] != want:
                raise Refused(f"embed_run.json {field}={rec[field]!r} "
                              f"!= {want!r}")
    return rows


def vector_literal(vec) -> str:
    return "[" + ",".join(format(float(x), ".7g") for x in vec) + "]"


COUNTS_SQL = """
SELECT
  count(*)                                                AS total,
  count(*) FILTER (WHERE w.embedding IS NOT NULL)         AS already_set,
  count(*) FILTER (WHERE w.embedding IS NULL
                     AND t.k IS NOT NULL)                 AS would_update,
  count(*) FILTER (WHERE w.embedding IS NULL
                     AND t.k IS NULL)                     AS no_vector,
  count(*) FILTER (WHERE w.embedding IS NOT NULL
                     AND w.embedding_model IS DISTINCT FROM %(model)s)
                                                          AS set_other_model
FROM public.ref_works w
LEFT JOIN unnest(%(keys)s::text[]) AS t(k) ON t.k = w.source_key
WHERE w.source = 'openlibrary' AND w.snapshot_id = %(snap)s
"""

MISSING_SQL = """
SELECT count(*) FROM unnest(%(keys)s::text[]) AS t(k)
WHERE NOT EXISTS (
  SELECT 1 FROM public.ref_works w
  WHERE w.source = 'openlibrary' AND w.snapshot_id = %(snap)s
    AND w.source_key = t.k)
"""

UPDATE_SQL = """
UPDATE public.ref_works AS w
SET embedding           = t.emb::extensions.halfvec,
    embedding_model     = t.model,
    embedding_recipe    = t.recipe,
    embedding_text_hash = t.hash,
    embedded_at         = t.at::timestamptz
FROM unnest(%(keys)s::text[], %(embs)s::text[], %(models)s::text[],
            %(recipes)s::text[], %(hashes)s::text[], %(ats)s::text[])
     AS t(k, emb, model, recipe, hash, at)
WHERE w.source = 'openlibrary'
  AND w.snapshot_id = %(snap)s
  AND w.source_key = t.k
  AND w.embedding IS NULL
"""

COUNT_FIELDS = ("total", "already_set", "would_update", "no_vector",
                "set_other_model")


def _counts(cur, keys, snap, model) -> dict[str, int]:
    params = {"keys": keys, "snap": snap, "model": model}
    cur.execute(COUNTS_SQL, params)
    counts = dict(zip(COUNT_FIELDS, cur.fetchone()))
    cur.execute(MISSING_SQL, params)
    counts["parquet_keys_not_in_db"] = cur.fetchone()[0]
    return counts


def run(database_url: str, parquet: Path, apply: bool,
        snapshot_id: str | None = None, batch_size: int = 250,
        contract: dict | None = None) -> dict:
    contract = contract or _common.embed_works_contract()
    rows = load_vectors(parquet, contract)
    keys = [r["work_key"] for r in rows]
    model = contract["EMBEDDING_MODEL"]
    result: dict = {"parquet_rows": len(rows), "model": model,
                    "recipe": contract["RECIPE_ID"],
                    "dim": contract["EXPECTED_DIM"], "applied": False}
    with _common.connect(database_url) as conn:
        snap = _common.resolve_snapshot(conn, "ref_works", snapshot_id)
        result["snapshot_id"] = snap
        with conn.transaction():
            with conn.cursor() as cur:
                if not apply:
                    cur.execute("SET TRANSACTION READ ONLY")
                before = _counts(cur, keys, snap, model)
                result["before"] = before
                if not apply:
                    return result
                updated = 0
                for start in range(0, len(rows), batch_size):
                    batch = rows[start:start + batch_size]
                    cur.execute(UPDATE_SQL, {
                        "snap": snap,
                        "keys": [r["work_key"] for r in batch],
                        "embs": [vector_literal(r["embedding"]) for r in batch],
                        "models": [r["embedding_model"] for r in batch],
                        "recipes": [r["embedding_recipe"] for r in batch],
                        "hashes": [r["embedding_text_hash"] for r in batch],
                        "ats": [r["embedded_at"] for r in batch],
                    })
                    updated += cur.rowcount
                result["updated"] = updated
                if updated != before["would_update"]:
                    raise _Mismatch(f"updated {updated} rows, expected "
                                    f"{before['would_update']}; rolled back")
                result["after"] = _counts(cur, keys, snap, model)
        result["applied"] = True
    return result


def _print_counts(label: str, c: dict) -> None:
    print(f"{label}: total={c['total']} already_set={c['already_set']} "
          f"would_update={c['would_update']} no_vector={c['no_vector']} "
          f"set_other_model={c['set_other_model']} "
          f"parquet_keys_not_in_db={c['parquet_keys_not_in_db']}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--data-dir", default=_common.default_data_dir())
    parser.add_argument("--parquet", default=None,
                        help="default: $DATA_DIR/out/ref_work_embeddings.parquet")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--snapshot-id", default=None)
    parser.add_argument("--batch-size", type=int, default=250)
    args = parser.parse_args(argv)
    if args.parquet:
        parquet = Path(args.parquet)
    elif args.data_dir:
        parquet = Path(args.data_dir) / DEFAULT_PARQUET
    else:
        print("ERROR: set DATA_DIR or pass --parquet", file=sys.stderr)
        return 2
    url = _common.database_url()
    if not url:
        print("ERROR: set DATABASE_URL (it is never printed)", file=sys.stderr)
        return 2
    print(f"mode: {'APPLY' if args.apply else 'DRY RUN (no writes)'}")
    print("neurons spent: 0 (no API calls; vectors are PR 4's)")
    try:
        res = run(url, parquet, args.apply, args.snapshot_id, args.batch_size)
    except _common.BadInput as err:
        print("RESULT: FAIL (bad input)")
        return err.code
    except _Mismatch as err:
        print(f"ERROR: {err}", file=sys.stderr)
        print("RESULT: FAIL")
        return 1
    print(f"parquet: {res['parquet_rows']} rows, model={res['model']} "
          f"recipe={res['recipe']} dim={res['dim']} (validated)")
    print(f"snapshot_id: {res['snapshot_id']}")
    _print_counts("before", res["before"])
    if args.apply:
        print(f"updated: {res['updated']}")
        _print_counts("after", res["after"])
    else:
        print("dry run: nothing written; pass --apply to write")
    print("RESULT: PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
