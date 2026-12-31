"""WP-9B gate: the snapshot-refresh drill on scratch Postgres (never live).

Default: a small hand-made catalogue where every kind of change has a
known right answer. With --slice DIR instead: the real slice with a
SIMULATED newer dump (simulate.py), for size and variety; its listings
are made from real editions. The two use separate databases, so they can
run at the same time. Real migrations, real loader, real Worker code.

Scaffolding (labelled S1-S3, P1 there) is scripts/residue/gate.py's.
DROPS and recreates sb_wp9b_gate*; refuses a non-local host.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest import mock

import psycopg
import pyarrow as pa
import pyarrow.parquet as pq

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import drill  # noqa: E402
from apply_snapshot import Refused, apply_snapshot, load_slice  # noqa: E402

_spec = importlib.util.spec_from_file_location("residue_gate", HERE.parent / "residue" / "gate.py")
scaffold = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(scaffold)
check, fresh_db, dsn_for, url_for = scaffold.check, scaffold.fresh_db, scaffold.dsn_for, scaffold.url_for

OLD, NEW = "ol-2026-11-13", "ol-2026-12-31"
STR, INT, LST = pa.string(), pa.int32(), pa.list_(pa.string())
WORK = pa.schema([("key", STR), ("title", STR), ("first_publish_year", INT), ("subjects", LST), ("author_keys", LST)])
EDITION = pa.schema([("key", STR), ("work_key", STR), ("title", STR), ("isbn_10", LST), ("isbn_13", LST),
                     ("languages", LST), ("publish_year", INT), ("publishers", LST), ("number_of_pages", INT)])
AUTHOR = pa.schema([("key", STR), ("name", STR), ("personal_name", STR), ("birth_date", STR), ("death_date", STR),
                    ("alternate_names", LST)])


def isbn(n: int) -> str:
    body = f"97800000{n:04d}"
    return body + str(load_slice._isbn13_check_digit(body))


def write_slice(root: Path, works: dict, editions: dict, authors: dict) -> Path:
    """works {key: (title, author)}, editions {key: (work, title, isbn no.)}, authors {key: (name, aliases)}"""
    (root / "parquet").mkdir(parents=True)
    rows = {
        "works": (WORK, [{"key": k, "title": t, "subjects": ["s"], "author_keys": [a]} for k, (t, a) in works.items()]),
        "editions": (EDITION, [{"key": k, "work_key": w, "title": t, "isbn_10": [], "languages": ["eng"],
                                "isbn_13": [isbn(n)] if n else []} for k, (w, t, n) in editions.items()]),
        "authors": (AUTHOR, [{"key": k, "name": n, "alternate_names": al} for k, (n, al) in authors.items()]),
    }
    for name, (schema, data) in rows.items():
        pq.write_table(pa.Table.from_pylist(data, schema=schema), root / "parquet" / f"slice_{name}.parquet")
    return root


def add_listing(conn: psycopg.Connection, store: int, title: str, author: str, isbn13: str | None) -> int:
    return conn.execute(
        "insert into public.books (store_id, title, author, genre, price, isbn, is_synthetic) "
        "values (%s, %s, %s, 'fiction', 10, %s, true) returning id", (store, title, author, isbn13)).fetchone()[0]


def add_store(conn: psycopg.Connection, name: str) -> int:
    return conn.execute("insert into public.stores (username, password) values (%s, 'x') returning id",
                        (name,)).fetchone()[0]


def ref_id(conn: psycopg.Connection, table: str, key: str) -> int | None:
    row = conn.execute(f"select id from public.{table} where source_key = %s", (key,)).fetchone()
    return row and row[0]


def small(tmp: Path, driver: Path, asserter: Path) -> None:
    db = "sb_wp9b_gate"
    fresh_db(db)
    a = {"A1": ("Ann Writer", []), "A2": ("Bob Scribe", [])}
    w = {"W1": ("Quiet Harbour", "A1"), "W2": ("Winter Orchard", "A1"), "W3": ("Copper Lantern", "A2"),
         "W4": ("Silent Meadow", "A2"), "W5": ("Unused Volume", "A2"), "W6": ("Glass Mountain", "A1"),
         "W7": ("Harbour Omnibus", "A1")}
    e = {"E1": ("W1", "Quiet Harbour", 1), "E2": ("W2", "Winter Orchard", 2), "E3": ("W3", "Copper Lantern", 3),
         "E4": ("W4", "Silent Meadow", 4), "E5": ("W5", "Unused Volume", 5), "E6": ("W6", "Glass Mountain", 6),
         "E8": ("W1", "Quiet Harbour", 8), "E9": ("W2", "Winter Orchard", 9), "E10": ("W3", "Copper Lantern", 10)}
    v1 = write_slice(tmp / "v1", w, e, a)
    # The newer slice. W4+E4 and W5+E5 are gone; E2 and E9 moved to W7;
    # E3's record was replaced by E3b under the same ISBN; E6 is retitled
    # beyond recognition; E10 lost its ISBN; W8 is new.
    w2 = {k: v for k, v in w.items() if k not in ("W4", "W5")} | {
        "W6": ("Atlas of Rivers", "A1"), "W8": ("Paper Lighthouse", "A2")}
    e2 = {k: v for k, v in e.items() if k not in ("E3", "E4", "E5")} | {
        "E2": ("W7", "Winter Orchard", 2), "E9": ("W7", "Winter Orchard", 9), "E3b": ("W3", "Copper Lantern", 3),
        "E6": ("W6", "Atlas of Rivers", 6), "E10": ("W3", "Copper Lantern", None),
        "E11": ("W8", "Paper Lighthouse", 11)}
    v2 = write_slice(tmp / "v2", w2, e2, a | {"A1": ("Ann Writer", ["A. Writer"])})

    load_slice.run_load(load_slice.build_rows(v1), OLD, url_for(db))
    with psycopg.connect(dsn_for(db), autocommit=True) as conn:
        s1, s2 = add_store(conn, "one"), add_store(conn, "two")
        L = {
            "same": add_listing(conn, s1, "Quiet Harbour", "Ann Writer", isbn(1)),
            "moved": add_listing(conn, s1, "Winter Orchard", "Ann Writer", isbn(2)),
            "replaced": add_listing(conn, s1, "Copper Lantern", "Bob Scribe", isbn(3)),
            "retired": add_listing(conn, s1, "Silent Meadow", "Bob Scribe", isbn(4)),
            "retitled": add_listing(conn, s1, "Glass Mountain", "Ann Writer", isbn(6)),
            "rejected": add_listing(conn, s1, "Quiet Harbour", "Ann Writer", isbn(8)),
            "confirmed": add_listing(conn, s2, "Winter Orchard", "Ann Writer", None),
            "unstamped": add_listing(conn, s1, "Copper Lantern", "Bob Scribe", isbn(10)),
            "now_known": add_listing(conn, s1, "Paper Lighthouse", "Bob Scribe", isbn(11)),
            "residue_1": add_listing(conn, s1, "Zine Zero", "Nobody", None),
            "residue_2": add_listing(conn, s2, "Zine Zero", "Nobody", None),
        }
        drill.rederive(url_for(db), driver)

        def say(listing: str, kind: str, target: int, relation: str) -> None:
            subprocess.run(["node", asserter, url_for(db), json.dumps(
                {"op": "assert", "listingId": L[listing], "kind": kind, "candidateId": target, "relation": relation})],
                check=True, capture_output=True)

        say("rejected", "ref_work", ref_id(conn, "ref_works", "W1"), "not_same")
        say("confirmed", "ref_edition", ref_id(conn, "ref_editions", "E9"), "same")
        say("residue_1", "listing", L["residue_2"], "same")

        def link(name: str) -> tuple | None:
            row = conn.execute(
                "select e.source_key, w.source_key, ll.status from public.listing_links ll "
                "left join public.ref_editions e on e.id = ll.edition_ref_id "
                "left join public.ref_works w on w.id = ll.work_ref_id where ll.listing_id = %s", (L[name],)).fetchone()
            return row

        check("setup: links before the refresh are as designed",
              [link(n) for n in ("same", "moved", "replaced", "retired", "retitled", "rejected", "confirmed", "now_known")]
              == [("E1", "W1", "automatic"), ("E2", "W2", "automatic"), ("E3", "W3", "automatic"),
                  ("E4", "W4", "automatic"), ("E6", "W6", "automatic"), None, ("E9", "W2", "confirmed"), None])
        conn.execute("update public.ref_works set embedding = array[1.0]::real[], embedding_text_hash = h.t from ("
                     "select unnest(%s::text[]) k, unnest(%s::text[]) t) h where source_key = h.k",
                     tuple(map(list, zip(*[(r["work_key"], r["text_hash"])
                                           for r in drill_hashes(v1)], strict=True))))
        conn.execute("update public.works set summary_en = 'kept' where work_ref_id = %s",
                     (ref_id(conn, "ref_works", "W6"),))
        ids_before = dict(conn.execute("select source_key, id from public.ref_editions").fetchall())

        # The alternative, on a copy: the new slice loaded beside the old one.
        with psycopg.connect(dsn_for("postgres"), autocommit=True) as admin:
            admin.execute(f"drop database if exists {db}_beside")
        conn.close()
        with psycopg.connect(dsn_for("postgres"), autocommit=True) as admin:
            admin.execute(f"create database {db}_beside template {db}")
    load_slice.run_load(load_slice.build_rows(v2), NEW, url_for(db + "_beside"))
    beside = drill.rederive(url_for(db + "_beside"), driver)
    check("why in place: a second slice beside the first makes shared ISBNs ambiguous",
          beside["pathA"].get("ambiguous", 0) >= 2, json.dumps(beside["pathA"]))
    with psycopg.connect(dsn_for(db + "_beside"), autocommit=True) as conn:
        try:
            apply_snapshot(conn, v2, "ol-2027-01-31")
            refused = False
        except Refused:
            refused = True
        check("a database with two rows per key is refused", refused)

    result = drill.run_drill(url_for(db), v2, NEW, driver)
    for c in result["checks"]:
        check(f"drill: {c['name']}", c["ok"], c["detail"])

    with psycopg.connect(dsn_for(db), autocommit=True) as conn:
        def link(name: str) -> tuple | None:  # noqa: F811  (new connection)
            return conn.execute(
                "select e.source_key, w.source_key, ll.status from public.listing_links ll "
                "left join public.ref_editions e on e.id = ll.edition_ref_id "
                "left join public.ref_works w on w.id = ll.work_ref_id where ll.listing_id = %s", (L[name],)).fetchone()

        for name, want, why in (
            ("same", ("E1", "W1", "automatic"), "unchanged edition: link unchanged"),
            ("moved", ("E2", "W7", "automatic"), "edition moved to another work: link follows"),
            ("confirmed", ("E9", "W7", "confirmed"), "confirmed edition moved: link follows, still confirmed"),
            ("replaced", ("E3b", "W3", "automatic"), "record replaced: ISBN resolves to the new edition only"),
            ("retired", ("E4", "W4", "automatic"), "edition gone but linked: kept as retired"),
            ("retitled", None, "edition no longer agrees: unlinked by the lying-ISBN guard"),
            ("rejected", None, "a person's rejection still holds"),
            ("unstamped", ("E10", "W3", "automatic"), "edition lost its ISBN but still agrees: kept"),
            ("now_known", ("E11", "W8", "automatic"), "a book new to the catalogue links"),
        ):
            check(why, link(name) == want, f"{link(name)}")
        ids_after = dict(conn.execute("select source_key, id from public.ref_editions").fetchall())
        check("reference ids are stable across the refresh",
              all(ids_after[k] == v for k, v in ids_before.items() if k in ids_after))
        check("gone and unused rows are deleted; gone and used ones stay",
              ref_id(conn, "ref_works", "W5") is None and ref_id(conn, "ref_editions", "E5") is None
              and ref_id(conn, "ref_works", "W4") is not None)
        groups = conn.execute("select count(distinct local_work_id), count(*) from public.listing_links "
                              "where listing_id = any(%s)", ([L["residue_1"], L["residue_2"]],)).fetchone()
        check("a residue group a person made survives", groups == (1, 2), f"{groups}")
        vectors = dict(conn.execute("select source_key, embedding is not null from public.ref_works").fetchall())
        check("only a work whose text changed loses its vector",
              not vectors["W6"] and vectors["W1"] and vectors["W3"], f"{vectors}")
        check("the projection takes the new title and keeps its summary", conn.execute(
            "select title, summary_en from public.works where work_ref_id = %s",
            (ref_id(conn, "ref_works", "W6"),)).fetchone() == ("Atlas of Rivers", "kept"))
        check("aliases follow the new slice", conn.execute(
            "select array_agg(alias) from public.ref_author_aliases").fetchone()[0] == ["A. Writer"])
        fks = {tuple(r) for r in conn.execute(
            "select conrelid::regclass::text, confrelid::regclass::text from pg_constraint where contype = 'f' "
            "and confrelid in ('public.ref_works'::regclass, 'public.ref_editions'::regclass)").fetchall()}
        check("every table that references the catalogue is covered by the in-use rules", fks == {
            ("listing_links", "ref_editions"), ("listing_links", "ref_works"), ("evidence", "ref_editions"),
            ("evidence", "ref_works"), ("creation_members", "ref_editions"), ("creation_members", "ref_works"),
            ("local_works", "ref_works"), ("ref_editions", "ref_works"), ("isbn_index", "ref_editions"),
            ("works", "ref_works")}, f"{sorted(fks)}")
        before = drill._all(conn, "select count(*), max(snapshot_id) from public.ref_works")
        try:
            apply_snapshot(conn, v1, OLD)
            refused = False
        except Refused:
            refused = True
        check("an older or repeated snapshot is refused and writes nothing", refused
              and drill._all(conn, "select count(*), max(snapshot_id) from public.ref_works") == before)
    refused = True
    for bad in ("postgres://u@db.example.com:5432/postgres",
                # hostaddr, a second host, and a service file can each
                # redirect an otherwise local-looking DSN.
                "postgres://u@127.0.0.1:5432/postgres?hostaddr=203.0.113.9",
                "postgres://u@127.0.0.1,db.example.com:5432/postgres",
                "postgres://u@127.0.0.1:5432/postgres?service=live"):
        try:
            drill.require_local(bad)
            refused = False
        except Refused:
            pass
    check("a non-local database is refused, however it is spelled", refused)
    # libpq reads these for any URL that does not set them itself.
    refused = []
    for name, value in (("PGHOSTADDR", "203.0.113.9"), ("PGSERVICE", "live")):
        with mock.patch.dict(os.environ, {name: value}):
            try:
                drill.require_local(url_for(db))
            except Refused:
                refused.append(name)
    check("a local URL is refused while the environment can redirect it", refused == ["PGHOSTADDR", "PGSERVICE"],
          f"refused under {refused}")


def drill_hashes(data_dir: Path) -> list[dict]:
    from apply_snapshot import embed_works  # noqa: PLC0415
    return embed_works.load_work_recipes(data_dir)


def full(slice_dir: Path, tmp: Path, driver: Path, asserter: Path, report: Path | None) -> None:
    db = "sb_wp9b_gate_full"
    fresh_db(db)
    subprocess.run([sys.executable, HERE / "simulate.py", "--data-dir", slice_dir, "--out", tmp / "sim"], check=True)
    load_slice.run_load(load_slice.build_rows(slice_dir), OLD, url_for(db))
    with psycopg.connect(dsn_for(db), autocommit=True) as conn:
        store = add_store(conn, "full")
        rows = conn.execute(
            "select e.isbn13, e.title, coalesce(w.author_display, 'Unknown'), e.id from public.ref_editions e "
            "join public.works w on w.work_ref_id = e.work_ref_id where e.isbn13 is not null and e.title <> '' "
            "and not exists (select 1 from public.ref_editions d where d.isbn13 = e.isbn13 and d.id < e.id) "
            "order by md5(e.source_key) limit 1040").fetchall()
        made = [(add_listing(conn, store, t[:255], au[:255], i if n < 1000 else None), eid)
                for n, (i, t, au, eid) in enumerate(rows)]
        drill.rederive(url_for(db), driver)
        # Different listings, so the order does not matter.
        ops = [{"op": "assert", "listingId": lid, "kind": "ref_edition", "candidateId": eid,
                "relation": "not_same" if n < 20 else "same"}
               for n, (lid, eid) in enumerate(made[:20] + made[1000:1020])]
        with ThreadPoolExecutor(4) as pool:
            list(pool.map(lambda op: subprocess.run(["node", asserter, url_for(db), json.dumps(op)],
                                                    check=True, capture_output=True), ops))
    result = drill.run_drill(url_for(db), tmp / "sim", "ol-2099-01-01", driver)
    for c in result["checks"]:
        check(f"real slice, simulated newer dump: {c['name']}", c["ok"], c["detail"])
    print(json.dumps({"applied": result["applied"], "pathA": result["rederived"]["pathA"],
                      "asserted": result["rederived"]["asserted"], "pathB": result["rederived"]["pathB"],
                      "links": result["links"], "changed": len(result["changes"]),
                      "on_retired": len(result["on_retired"])}, indent=1))
    if report:
        report.write_text(drill.markdown(result), encoding="utf-8")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--slice", type=Path, help="data dir with parquet/slice_*.parquet: run the real-size rehearsal instead")
    ap.add_argument("--report", type=Path, help="write the rehearsal's diff report here")
    args = ap.parse_args()
    drill.require_local(url_for("postgres"))  # before anything is dropped
    with tempfile.TemporaryDirectory() as t:
        tmp = Path(t)
        driver = drill.bundle(HERE / "refresh_driver.ts", tmp)
        asserter = drill.bundle(HERE.parent / "residue" / "derive_driver.ts", tmp)
        if args.slice:
            full(args.slice, tmp, driver, asserter, args.report)
        else:
            small(tmp, driver, asserter)
    failed = [n for ok, n, _ in scaffold.RESULTS if not ok]
    print(f"\nWP-9B gate: {len(scaffold.RESULTS) - len(failed)}/{len(scaffold.RESULTS)} PASS")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
