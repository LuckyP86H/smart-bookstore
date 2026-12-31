"""Apply a newer Open Library slice to the reference tables, in place (WP-9B).

A row's stable identity is (source, source_key). Its database id never
changes across a refresh, because assertions, evidence, links and
receipts all name ids (and assertions has no foreign key to catch a
dangling one). So, in ONE transaction:

  in both slices  the row is updated and stamped with the new snapshot id
  new             inserted
  gone, in use    kept as is, still stamped with the old snapshot id
                  ("retired"); its ISBNs stay resolvable unless the new
                  slice gives them to another edition
  gone, unused    deleted

Loading the new slice BESIDE the old one (scripts/seed/load_slice.py with
a new snapshot id) is not a refresh: isbn_index is not scoped by
snapshot, so every shared ISBN would name two editions and Path A would
call it ambiguous. The gate proves that.

Authors are never deleted: the schema has no work->author link, so
whether one is still needed cannot be decided (§16.4 item 11).

Row building is load_slice.build_rows and the embedding text hash is
embed_works.load_work_recipes: the same code the first load used.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

import psycopg
from psycopg.conninfo import conninfo_to_dict

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(SCRIPTS / "seed"), str(SCRIPTS / "catalogue")]
import embed_works  # noqa: E402
import load_slice  # noqa: E402


class Refused(RuntimeError):
    """The refresh must not start; nothing was written."""


def require_local(url: str) -> None:
    """The drill is for scratch databases only (plan §16.5: no live writes).

    Every host the connection could actually use must be local: libpq
    takes a comma-separated host list, `hostaddr` overrides `host` for
    the connection itself, and a `service` names hosts from a file this
    check cannot see. PGHOSTADDR and PGSERVICE do the same from the
    environment, for any URL that does not set them itself.
    """
    for name in ("PGHOSTADDR", "PGSERVICE"):
        if os.environ.get(name):
            raise Refused(f"refusing to run while {name} is set: it can redirect a local URL")
    parts = conninfo_to_dict(url)
    hosts = [h for key in ("host", "hostaddr") for h in (parts.get(key) or "").split(",") if h]
    if parts.get("service") or not hosts or any(h not in ("127.0.0.1", "localhost") for h in hosts):
        raise Refused("refusing a database that is not 127.0.0.1 / localhost")


# table -> (columns refreshed from the slice, staged column types)
TABLES = {
    "ref_authors": {"name": "text", "name_key": "text", "pinyin_key": "text",
                    "birth_year": "int", "death_year": "int"},
    "ref_works": {"title": "text", "title_key": "text",
                  "first_publish_year": "int", "subjects": "text[]"},
    "ref_editions": {"work_ref_id": "bigint", "isbn13": "char(13)", "title": "text",
                     "title_key": "text", "publisher": "text", "publish_year": "int",
                     "language": "text", "page_count": "int"},
}

# Everything that can name a reference row. An unlisted reference would be
# either refused by its foreign key or, for assertions, silently orphaned.
EDITION_IN_USE = """
  exists (select 1 from public.listing_links x where x.edition_ref_id = r.id)
  or exists (select 1 from public.evidence x where x.candidate_edition_id = r.id)
  or exists (select 1 from public.creation_members x where x.edition_ref_id = r.id)
  or exists (select 1 from public.assertions x
             where (x.right_kind = 'ref_edition' and x.right_id = r.id)
                or (x.left_kind = 'ref_edition' and x.left_id = r.id))"""
WORK_IN_USE = """
  exists (select 1 from public.ref_editions x where x.work_ref_id = r.id)
  or exists (select 1 from public.listing_links x where x.work_ref_id = r.id)
  or exists (select 1 from public.evidence x where x.candidate_work_id = r.id)
  or exists (select 1 from public.creation_members x where x.work_ref_id = r.id)
  or exists (select 1 from public.local_works x where x.variant_of_ref_work_id = r.id)
  or exists (select 1 from public.assertions x
             where (x.right_kind = 'ref_work' and x.right_id = r.id)
                or (x.left_kind = 'ref_work' and x.left_id = r.id))"""


def _stage(conn: psycopg.Connection, name: str, cols: dict[str, str], rows: list[tuple]) -> None:
    conn.execute(f"create temp table {name} ({', '.join(f'{c} {t}' for c, t in cols.items())}) on commit drop")
    with conn.cursor() as cur, cur.copy(f"copy {name} ({', '.join(cols)}) from stdin") as copy:
        for row in rows:
            copy.write_row(row)
    conn.execute(f"analyze {name}")


def _refresh_table(conn: psycopg.Connection, table: str, rows: list[dict], snapshot: str) -> dict[str, int]:
    cols = TABLES[table]
    _stage(conn, f"new_{table}", {"source_key": "text", **cols},
           [(r["source_key"], *(r[c] for c in cols)) for r in rows])
    # A missing pinyin harvest must not erase keys an earlier one gave.
    value = {c: f"coalesce(n.{c}, r.{c})" if c == "pinyin_key" else f"n.{c}" for c in cols}
    match = f"from new_{table} n where r.source = 'openlibrary' and r.source_key = n.source_key"
    differs = " or ".join(f"r.{c} is distinct from {value[c]}" for c in cols)
    one = lambda sql, *a: conn.execute(sql, a).fetchone()[0]  # noqa: E731
    kept = one(f"select count(*) from public.{table} r, new_{table} n "
               "where r.source = 'openlibrary' and r.source_key = n.source_key")
    changed = one(f"select count(*) from public.{table} r, new_{table} n "
                  f"where r.source = 'openlibrary' and r.source_key = n.source_key and ({differs})")
    conn.execute(f"update public.{table} r set snapshot_id = %s, "
                 f"{', '.join(f'{c} = {value[c]}' for c in cols)} {match}", (snapshot,))
    inserted = conn.execute(
        f"insert into public.{table} (source, source_key, snapshot_id, {', '.join(cols)}) "
        f"select 'openlibrary', n.source_key, %s, {', '.join(f'n.{c}' for c in cols)} from new_{table} n "
        f"where not exists (select 1 from public.{table} r "
        "where r.source = 'openlibrary' and r.source_key = n.source_key)", (snapshot,)).rowcount
    return {"kept": kept, "changed": changed, "inserted": inserted}


def _ids(conn: psycopg.Connection, table: str) -> dict[str, int]:
    return dict(conn.execute(
        f"select source_key, id from public.{table} where source = 'openlibrary'").fetchall())


def _check_preconditions(conn: psycopg.Connection, snapshot: str) -> None:
    for table in TABLES:
        dup = conn.execute(
            f"select count(*) from (select 1 from public.{table} where source = 'openlibrary' "
            "group by source_key having count(*) > 1) d").fetchone()[0]
        if dup:
            raise Refused(f"{table}: {dup} keys have more than one row; a second slice was loaded "
                          "beside the first, which this refresh cannot untangle")
    newest = conn.execute("select max(snapshot_id) from public.ref_works").fetchone()[0]
    if newest is None:
        raise Refused("no reference slice is loaded; use scripts/seed/load_slice.py first")
    if snapshot <= newest:
        raise Refused(f"snapshot {snapshot} is not newer than {newest}")


def apply_snapshot(conn: psycopg.Connection, data_dir: Path, snapshot: str) -> dict:
    """Returns per-table counts. One transaction; raises without writing."""
    rows = load_slice.build_rows(data_dir)
    if not rows["works"] or not rows["editions"]:
        raise Refused("the new slice is empty")
    hashes = [(r["work_key"], r["text_hash"]) for r in embed_works.load_work_recipes(data_dir)]
    out: dict = {"snapshot": snapshot}
    with conn.transaction():
        _check_preconditions(conn, snapshot)

        out["ref_authors"] = _refresh_table(conn, "ref_authors", rows["authors"], snapshot)
        author_ids = _ids(conn, "ref_authors")
        _stage(conn, "new_aliases",
               {"author_ref_id": "bigint", "alias": "text", "alias_key": "text", "script": "text", "source": "text"},
               [(author_ids[a["author_key"]], a["alias"], a["alias_key"], a["script"], a["source"])
                for a in rows["aliases"]])
        # Only sources the new slice carries: without the Wikidata file its
        # aliases are unknown, not gone.
        out["ref_author_aliases"] = {
            "deleted": conn.execute(
                "delete from public.ref_author_aliases x using public.ref_authors r "
                "where r.id = x.author_ref_id and r.snapshot_id = %s "
                "and x.source in (select distinct source from new_aliases) "
                "and not exists (select 1 from new_aliases n where n.author_ref_id = x.author_ref_id "
                "and n.alias_key = x.alias_key and n.source = x.source)", (snapshot,)).rowcount,
            "inserted": conn.execute(
                "insert into public.ref_author_aliases (author_ref_id, alias, alias_key, script, source) "
                "select author_ref_id, alias, alias_key, script, source from new_aliases "
                "on conflict (author_ref_id, alias_key, source) do nothing").rowcount,
        }

        out["ref_works"] = _refresh_table(conn, "ref_works", rows["works"], snapshot)
        work_ids = _ids(conn, "ref_works")
        slice_works = {w["source_key"] for w in rows["works"]}
        out["ref_editions"] = _refresh_table(
            conn, "ref_editions",
            [{**e, "work_ref_id": work_ids[e["work_key"]] if e["work_key"] in slice_works else None}
             for e in rows["editions"]], snapshot)
        edition_ids = _ids(conn, "ref_editions")

        # A vector describes the text it was made from. When that text
        # changed the vector is wrong, so it goes; re-embedding is a
        # separate, costed step (scripts/live-apply/write_ref_vectors.py).
        _stage(conn, "new_hashes", {"source_key": "text", "text_hash": "text"}, hashes)
        out["ref_works"]["vectors_cleared"] = conn.execute(
            "update public.ref_works r set embedding = null, embedding_model = null, embedding_recipe = null, "
            "embedding_text_hash = null, embedded_at = null from new_hashes n "
            "where r.source = 'openlibrary' and r.source_key = n.source_key and r.embedding is not null "
            "and r.embedding_text_hash is distinct from n.text_hash").rowcount

        # The new slice owns every ISBN it names and every edition it has.
        _stage(conn, "new_isbns", {"isbn13": "char(13)", "edition_ref_id": "bigint"},
               [(i["isbn13"], edition_ids[i["edition_key"]]) for i in rows["isbn_index"]])
        conn.execute("delete from public.isbn_index i using public.ref_editions r "
                     "where r.id = i.edition_ref_id and r.snapshot_id = %s", (snapshot,))
        conn.execute("delete from public.isbn_index i where i.isbn13 in (select isbn13 from new_isbns)")
        out["isbn_index"] = {"inserted": conn.execute(
            "insert into public.isbn_index (isbn13, edition_ref_id, snapshot_id) "
            "select isbn13, edition_ref_id, %s from new_isbns on conflict do nothing", (snapshot,)).rowcount}

        # Display projection: text from the slice; summaries stay.
        _stage(conn, "new_projection",
               {"work_ref_id": "bigint", "title": "text", "author_display": "text", "categories": "text[]"},
               [(work_ids[p["work_key"]], p["title"], p["author_display"], p["categories"])
                for p in rows["projection"]])
        out["works"] = {"changed": conn.execute(
            "update public.works w set title = n.title, author_display = n.author_display, "
            "categories = n.categories from new_projection n where w.work_ref_id = n.work_ref_id "
            "and (w.title, w.author_display, w.categories) "
            "is distinct from (n.title, n.author_display, n.categories)").rowcount,
            "inserted": conn.execute(
                "insert into public.works (work_ref_id, title, author_display, categories) "
                "select work_ref_id, title, author_display, categories from new_projection "
                "on conflict (work_ref_id) do nothing").rowcount}

        # Retire: delete what nothing names, keep the rest. Editions first,
        # so a work is only held by editions that stay.
        gone = "r.source = 'openlibrary' and r.snapshot_id <> %s"
        out["ref_editions"]["deleted"] = conn.execute(
            f"delete from public.ref_editions r where {gone} and not ({EDITION_IN_USE})", (snapshot,)).rowcount
        conn.execute("delete from public.works w using public.ref_works r "
                     f"where w.work_ref_id = r.id and {gone} and not ({WORK_IN_USE})", (snapshot,))
        out["ref_works"]["deleted"] = conn.execute(
            f"delete from public.ref_works r where {gone} and not ({WORK_IN_USE})", (snapshot,)).rowcount
        for table in TABLES:
            out[table]["retired"] = conn.execute(
                f"select count(*) from public.{table} r where {gone}", (snapshot,)).fetchone()[0]
            loaded = conn.execute(
                f"select count(*) from public.{table} where snapshot_id = %s", (snapshot,)).fetchone()[0]
            want = len(rows[{"ref_authors": "authors", "ref_works": "works", "ref_editions": "editions"}[table]])
            if loaded != want:
                raise Refused(f"{table}: {loaded} rows carry {snapshot}, the slice has {want}")
    return out
