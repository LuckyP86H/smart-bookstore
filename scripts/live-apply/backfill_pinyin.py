#!/usr/bin/env python3
"""Backfill ref_authors.pinyin_key from the PR 7 harvest (WP-L1).

Why this exists: the seed loader is insert-if-absent, so re-running it
on the already-loaded live database cannot fill PR 7's pinyin keys
(plan §16.1, §16.4 item 3). This script fills them in place.

Same derivation as the loader, by import: the target value per author
is ``load_slice.pinyin_by_author`` (WP-H2), the helper
``load_slice.build_rows`` itself uses for ``pinyin_key`` (the first
harvest pinyin key per OL author key, from
``$DATA_DIR/out/enzh_author_aliases.parquet``). Nothing is re-derived
here, and the slice transform is no longer run just to read the
harvest. A harvest key whose author is not a loaded ``ref_authors``
row is never written; it is counted in ``harvest_keys_not_in_db``.

Contract:
* default is a DRY RUN: a read-only transaction that prints counts
  (would-update / already-set / no-key) and writes nothing;
* ``--apply`` runs ONE transaction: UPDATE ... WHERE pinyin_key IS
  NULL, keyed by (source, source_key, snapshot_id); the updated row
  count must equal the dry-run's would-update count or the transaction
  is rolled back and the script exits 1;
* re-running is a no-op (a set key is never overwritten; a differing
  existing key is reported as a conflict, not changed);
* the connection string comes from $DATABASE_URL only, never printed.

Usage:
    DATA_DIR=<dir with parquet/ + out/enzh_author_aliases.parquet> \
    DATABASE_URL=<owner's connection string> \
        python scripts/live-apply/backfill_pinyin.py [--apply] [--snapshot-id ID]

Exit codes: 0 ok · 1 count mismatch (rolled back) · 2 bad input/env.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import _common  # noqa: E402

HARVEST = _common.import_load_slice().HARVEST_PATH

COUNTS_SQL = """
SELECT
  count(*)                                                    AS total,
  count(*) FILTER (WHERE a.pinyin_key IS NOT NULL)            AS already_set,
  count(*) FILTER (WHERE a.pinyin_key IS NULL
                     AND t.source_key IS NOT NULL)            AS would_update,
  count(*) FILTER (WHERE a.pinyin_key IS NULL
                     AND t.source_key IS NULL)                AS no_key,
  count(*) FILTER (WHERE a.pinyin_key IS NOT NULL
                     AND t.source_key IS NOT NULL
                     AND a.pinyin_key <> t.pinyin_key)        AS conflicts
FROM public.ref_authors a
LEFT JOIN unnest(%(keys)s::text[], %(vals)s::text[]) AS t(source_key, pinyin_key)
  ON t.source_key = a.source_key
WHERE a.source = 'openlibrary' AND a.snapshot_id = %(snap)s
"""

MISSING_SQL = """
SELECT count(*) FROM unnest(%(keys)s::text[]) AS t(source_key)
WHERE NOT EXISTS (
  SELECT 1 FROM public.ref_authors a
  WHERE a.source = 'openlibrary' AND a.snapshot_id = %(snap)s
    AND a.source_key = t.source_key)
"""

UPDATE_SQL = """
UPDATE public.ref_authors AS a
SET pinyin_key = t.pinyin_key
FROM unnest(%(keys)s::text[], %(vals)s::text[]) AS t(source_key, pinyin_key)
WHERE a.source = 'openlibrary'
  AND a.snapshot_id = %(snap)s
  AND a.source_key = t.source_key
  AND a.pinyin_key IS NULL
"""

COUNT_FIELDS = ("total", "already_set", "would_update", "no_key", "conflicts")


def harvest_targets(data_dir: Path) -> dict[str, str]:
    """{OL author key: pinyin_key} exactly as the loader derives it."""
    if not (data_dir / HARVEST).exists():
        raise _common.BadInput(
            f"{data_dir / HARVEST} not found. Run "
            "scripts/catalogue/harvest_wikidata_aliases.py first (the "
            "loader would silently leave pinyin_key NULL without it).")
    return _common.import_load_slice().pinyin_by_author(data_dir)


def _counts(cur, params) -> dict[str, int]:
    cur.execute(COUNTS_SQL, params)
    counts = dict(zip(COUNT_FIELDS, cur.fetchone()))
    cur.execute(MISSING_SQL, params)
    counts["harvest_keys_not_in_db"] = cur.fetchone()[0]
    return counts


def run(database_url: str, data_dir: Path, apply: bool,
        snapshot_id: str | None = None) -> dict:
    targets = harvest_targets(data_dir)
    keys = sorted(targets)
    vals = [targets[k] for k in keys]
    result: dict = {"harvest_authors": len(keys), "applied": False}
    with _common.connect(database_url) as conn:
        snap = _common.resolve_snapshot(conn, "ref_authors", snapshot_id)
        result["snapshot_id"] = snap
        params = {"keys": keys, "vals": vals, "snap": snap}
        with conn.transaction():
            with conn.cursor() as cur:
                if not apply:
                    cur.execute("SET TRANSACTION READ ONLY")
                before = _counts(cur, params)
                result["before"] = before
                if not apply:
                    return result
                cur.execute(UPDATE_SQL, params)
                updated = cur.rowcount
                result["updated"] = updated
                if updated != before["would_update"]:
                    raise _Mismatch(
                        f"updated {updated} rows, expected "
                        f"{before['would_update']}; rolled back")
                result["after"] = _counts(cur, params)
        result["applied"] = True
    return result


class _Mismatch(RuntimeError):
    pass


def _print_counts(label: str, c: dict) -> None:
    print(f"{label}: total={c['total']} already_set={c['already_set']} "
          f"would_update={c['would_update']} no_key={c['no_key']} "
          f"conflicts={c['conflicts']} "
          f"harvest_keys_not_in_db={c['harvest_keys_not_in_db']}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--data-dir", default=_common.default_data_dir(),
                        help="dir holding parquet/ + out/ (default $DATA_DIR)")
    parser.add_argument("--apply", action="store_true",
                        help="write (one transaction); default is a dry run")
    parser.add_argument("--snapshot-id", default=None)
    args = parser.parse_args(argv)
    url = _common.database_url()
    if not url:
        print("ERROR: set DATABASE_URL (it is never printed)", file=sys.stderr)
        return 2
    if not args.data_dir:
        print("ERROR: set DATA_DIR or pass --data-dir", file=sys.stderr)
        return 2
    print(f"mode: {'APPLY' if args.apply else 'DRY RUN (no writes)'}")
    try:
        res = run(url, Path(args.data_dir), args.apply, args.snapshot_id)
    except _common.BadInput as err:
        print("RESULT: FAIL (bad input)")
        return err.code
    except _Mismatch as err:
        print(f"ERROR: {err}", file=sys.stderr)
        print("RESULT: FAIL")
        return 1
    print(f"snapshot_id: {res['snapshot_id']}")
    print(f"harvest authors with a pinyin key: {res['harvest_authors']}")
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
