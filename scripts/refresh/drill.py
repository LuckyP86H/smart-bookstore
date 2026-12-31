"""Snapshot-refresh drill (WP-9B, plan §9 Step 10).

On a scratch database that already holds a reference slice, listings and
assertions: apply a newer slice in place (apply_snapshot.py), re-derive
every listing through the real Worker code (refresh_driver.ts), then
check the gate properties and write the diff report.

    python scripts/refresh/drill.py --data-dir <newer slice dir> \
        --database-url postgres://postgres@127.0.0.1:55431/scratch \
        [--snapshot-id ol-YYYY-MM-DD] [--report diff.md]

Exit 0: every check passed. 1: a check failed. 2: refused, nothing written.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
from pathlib import Path

import psycopg

sys.path.insert(0, str(Path(__file__).resolve().parent))
from apply_snapshot import Refused, apply_snapshot, load_slice, require_local  # noqa: E402

REPO = Path(__file__).resolve().parents[2]

LINKS = """
  select ll.listing_id, e.source_key, w.source_key, ll.local_work_id, ll.status, b.title
  from public.listing_links ll join public.books b on b.id = ll.listing_id
  left join public.ref_editions e on e.id = ll.edition_ref_id
  left join public.ref_works w on w.id = ll.work_ref_id order by 1"""
ASSERTIONS = "select to_jsonb(a) from public.assertions a order by id"
# What each assertion MEANS: the Open Library key its target id names.
TARGETS = """
  select a.id, coalesce(e.source_key, w.source_key, l.id::text, b.id::text)
  from public.assertions a
  left join public.ref_editions e on a.right_kind = 'ref_edition' and e.id = a.right_id
  left join public.ref_works w on a.right_kind = 'ref_work' and w.id = a.right_id
  left join public.local_works l on a.right_kind = 'local_work' and l.id = a.right_id
  left join public.books b on a.right_kind = 'listing' and b.id = a.right_id order by 1"""
EVIDENCE = "select id, to_jsonb(ev) - 'outcome', outcome from public.evidence ev order by id"
# A link that contradicts the refreshed catalogue: its edition is in another work.
CONTRADICTORY = """
  select ll.listing_id from public.listing_links ll join public.ref_editions e on e.id = ll.edition_ref_id
  where e.work_ref_id is distinct from ll.work_ref_id order by 1"""
# A link a person rejected (latest assertion per target wins).
AGAINST_PERSON = """
  select ll.listing_id from public.listing_links ll join lateral (
    select distinct on (a.right_kind, a.right_id) a.right_kind, a.right_id, a.relation, a.id
    from public.assertions a where a.left_kind = 'listing' and a.left_id = ll.listing_id
    order by a.right_kind, a.right_id, a.id desc) s on s.relation = 'not_same'
  where ((s.right_kind = 'ref_edition' and s.right_id = ll.edition_ref_id)
     or (s.right_kind = 'ref_work' and s.right_id = ll.work_ref_id))
    and ll.status = 'automatic' order by 1"""
ON_RETIRED = """
  select ll.listing_id, coalesce(e.source_key, w.source_key), ll.status
  from public.listing_links ll join public.ref_works w on w.id = ll.work_ref_id
  left join public.ref_editions e on e.id = ll.edition_ref_id
  where coalesce(e.snapshot_id, w.snapshot_id) <> %s order by 1"""


def bundle(entry: Path, out_dir: Path) -> Path:
    out = out_dir / (entry.stem + ".mjs")
    subprocess.run([REPO / "node_modules/.bin/esbuild", entry, "--bundle", "--platform=node", "--format=esm",
                    "--log-level=warning", f"--outfile={out}"], check=True)
    return out


def rederive(url: str, driver: Path) -> dict:
    require_local(url)
    run = subprocess.run(["node", driver, url], capture_output=True, text=True, check=False)
    if run.returncode != 0:
        raise RuntimeError(f"refresh driver failed:\n{run.stderr}")
    return json.loads(run.stdout.strip().splitlines()[-1])


def _all(conn: psycopg.Connection, sql: str, *args) -> list[tuple]:
    return conn.execute(sql, args).fetchall()


def _quiet_state(conn: psycopg.Connection) -> tuple:
    return (_all(conn, LINKS), _all(conn, EVIDENCE), _all(conn, ASSERTIONS),
            _all(conn, "select count(*) from public.identity_events"),
            _all(conn, "select count(*) from public.local_works"))


def diff_links(before: list[tuple], after: list[tuple]) -> list[dict]:
    old, new = ({r[0]: r for r in rows} for rows in (before, after))
    out = []
    for lid in sorted(old.keys() | new.keys()):
        a, b = old.get(lid), new.get(lid)
        # Status counts as a change: confirmed -> automatic (or the
        # reverse) must be reported and carry a receipt like any relink.
        if a and b and a[1:5] == b[1:5]:
            continue
        kind = "linked" if a is None else "unlinked" if b is None else "relinked"
        out.append({"listing": lid, "title": (b or a)[5], "change": kind,
                    "from": a and a[1:5], "to": b and b[1:5]})
    return out


def run_drill(url: str, data_dir: Path, snapshot: str, driver: Path) -> dict:
    require_local(url)
    with psycopg.connect(url, autocommit=True) as conn:
        links, targets = _all(conn, LINKS), _all(conn, TARGETS)
        assertions, evidence = _all(conn, ASSERTIONS), _all(conn, EVIDENCE)
        events = _all(conn, "select coalesce(max(id), 0) from public.identity_events")[0][0]
        listings = _all(conn, "select count(*) from public.books")[0][0]

        applied = apply_snapshot(conn, data_dir, snapshot)
        first = rederive(url, driver)
        links_after = _all(conn, LINKS)
        changes = diff_links(links, links_after)
        receipted = {r[0] for r in _all(
            conn, "select listing_id from public.identity_events where id > %s and listing_id is not null", events)}
        # A residue regroup writes one receipt per group, naming the local work.
        group_receipts = {r[0] for r in _all(
            conn, "select local_work_id from public.identity_events where id > %s and listing_id is null", events)}
        unreceipted = [c["listing"] for c in changes if c["listing"] not in receipted
                       and not (c["to"] and c["to"][2] in group_receipts)]
        evidence_after = {r[0]: r for r in _all(conn, EVIDENCE)}
        # The one edit derivation may make: a rejected proposal's outcome.
        damaged = [r[0] for r in evidence if r[0] not in evidence_after
                   or evidence_after[r[0]][1] != r[1]
                   or (evidence_after[r[0]][2] != r[2] and (r[2], evidence_after[r[0]][2]) != ("proposed", "rejected"))]
        checks = [
            ("zero assertions lost: every row identical", _all(conn, ASSERTIONS) == assertions,
             f"{len(assertions)} assertions"),
            ("every assertion still names the same book", _all(conn, TARGETS) == targets
             and all(t[1] is not None for t in targets), ""),
            ("evidence kept (only proposed -> rejected allowed)", not damaged, f"{len(evidence)} rows, damaged {damaged}"),
            ("every listing re-derived, no errors", not first["missed"] and not first["errors"],
             f"{first['visited']} of {listings}, {first['demoSkipped']} demo; "
             f"missed {first['missed']}, errors {first['errors']}"),
            ("no link contradicts the new catalogue", not (bad := _all(conn, CONTRADICTORY)), f"{bad or ''}"),
            ("no automatic link against a person's rejection", not (bad := _all(conn, AGAINST_PERSON)), f"{bad or ''}"),
            ("every changed link has a receipt", not unreceipted, f"{len(changes)} changed, missing {unreceipted}"),
        ]
        quiet = _quiet_state(conn)
        rederive(url, driver)
        checks.append(("a second run changes nothing", _quiet_state(conn) == quiet, ""))
        return {"snapshot": snapshot, "listings": listings, "applied": applied, "rederived": first,
                "changes": changes, "on_retired": _all(conn, ON_RETIRED, snapshot),
                "links": [len(links), len(links_after)],
                "checks": [{"name": n, "ok": bool(ok), "detail": d} for n, ok, d in checks]}


def markdown(r: dict) -> str:
    def target(t) -> str:
        if t is None:
            return "none"
        return f"{t[0] or t[1] or f'local work {t[2]}'} ({t[3]})"

    esc = lambda s: str(s).replace("|", "\\|")  # noqa: E731
    lines = [f"# Snapshot refresh diff: {r['snapshot']}", "",
             f"{r['listings']} listings; {r['links'][0]} links before, {r['links'][1]} after; "
             f"{len(r['changes'])} changed.", "", "| Check | Result | Detail |", "|---|---|---|"]
    lines += [f"| {c['name']} | {'PASS' if c['ok'] else 'FAIL'} | {esc(c['detail'])} |" for c in r["checks"]]
    lines += ["", "## Reference rows", "", "| Table | Counts |", "|---|---|"]
    lines += [f"| {t} | {', '.join(f'{k} {v}' for k, v in n.items())} |"
              for t, n in r["applied"].items() if isinstance(n, dict)]
    lines += ["", "## Link changes", "", "| Listing | Title | Change | From | To |", "|---|---|---|---|---|"]
    lines += [f"| {c['listing']} | {esc(c['title'])} | {c['change']} | {target(c['from'])} | {target(c['to'])} |"
              for c in r["changes"]]
    lines += ["", "## Links on retired rows", "",
              "Gone from the new slice, kept because something names them. Worth a look: Open Library may have "
              "merged them, or the slice selection may have dropped them.", ""]
    lines += [f"- listing {lid}: {key} ({status})" for lid, key, status in r["on_retired"]] or ["None."]
    return "\n".join(lines) + "\n"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--data-dir", type=Path, required=True)
    ap.add_argument("--database-url", required=True)
    ap.add_argument("--snapshot-id")
    ap.add_argument("--report", type=Path)
    args = ap.parse_args()
    try:
        snapshot = args.snapshot_id or load_slice.snapshot_id_from_manifest(
            json.loads((args.data_dir / "out" / "slice_manifest.json").read_text()))
        with tempfile.TemporaryDirectory() as tmp:
            driver = bundle(Path(__file__).with_name("refresh_driver.ts"), Path(tmp))
            result = run_drill(args.database_url, args.data_dir, snapshot, driver)
    except Refused as err:
        print(f"REFUSED: {err}", file=sys.stderr)
        return 2
    if args.report:
        args.report.write_text(markdown(result), encoding="utf-8")
    for c in result["checks"]:
        print(f"{'PASS' if c['ok'] else 'FAIL'}: {c['name']}" + (f" ({c['detail']})" if c["detail"] else ""))
    return 0 if all(c["ok"] for c in result["checks"]) else 1


if __name__ == "__main__":
    sys.exit(main())
