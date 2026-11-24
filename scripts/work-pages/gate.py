"""PR 6 gate — work pages completed, on scratch Postgres (never live).

Proves, against a REAL Postgres, the parts of PR 6 that are SQL:
  1. migration 20261111130800 applies verbatim (creations +
     creation_members, identity_events creation_id + the two new
     event types);
  2. the GetWork rollup SQL shape from worker/src/db/works.ts —
     derived membership (status IN ('automatic','confirmed'); a
     'proposed' link is NOT membership), merged reviews with exact
     denominators, the verified subset computed from the sales
     ledger, per-offer denominators, edition receipts via the
     listing's CURRENT link;
  3. the REVERSIBILITY DEMO at SQL level (the same statements
     worker/src/db/demo.ts issues): split a fixture work → the
     merged review set un-merges with correct denominators on both
     sides; rejoin → merged again; and the assertions table is
     BYTE-IDENTICAL before, between and after (the §15 gate's exit
     criterion — a merge reversed without touching an assertion);
  4. born-identified creations (§3.8): the create writes the
     derivation + member snapshots + a creation_create receipt; an
     explicit edit updates members and appends a creation_edit
     receipt with the from/to sets.

SCAFFOLDING HONESTY: as in the PR 5 gate, the base tables are
labelled replicas of the earlier migrations WITHOUT pgvector
columns (this VM's Postgres 16.4 has pg_trgm but no pgvector).
Everything PR 6 adds is applied verbatim from the real migration
file. The demo's fences (synthetic-only, assertion-free, gate flag)
live in TypeScript and are unit-tested in worker/src/db/demo.test.ts;
this gate proves the SQL those fences guard.

Connection: WORK_GATE_ADMIN env or defaults
host=127.0.0.1 port=54331 user=nobody dbname=postgres (the PR 4
scratch cluster; see the data dir's pg_bootstrap.sh).
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

import psycopg

REPO = Path(__file__).resolve().parents[2]
MIGRATION = REPO / "supabase/migrations/20261111130800_p4_pr6_work_pages.sql"
ADMIN = os.environ.get(
    "WORK_GATE_ADMIN", "host=127.0.0.1 port=54331 user=nobody dbname=postgres")
DBNAME = "sb_pr6_gate"

FAILURES: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    print(f"{'PASS' if ok else 'FAIL'}: {name}" + (f" — {detail}" if detail else ""))
    if not ok:
        FAILURES.append(name)


SCAFFOLDING = """
create schema if not exists extensions;
create extension if not exists pg_trgm with schema extensions;

create or replace function public.set_updated_at()
returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end $$;

-- Labelled replicas of the tables PR 6 reads/writes (earlier
-- migrations), minus pgvector columns this cluster cannot host.
create table public.stores (
  id bigint generated always as identity primary key,
  username varchar(255) not null unique,
  password varchar(255) not null,
  is_customer boolean not null default false,
  is_synthetic boolean not null default false
);
create table public.books (
  id bigint generated always as identity primary key,
  store_id bigint not null references public.stores(id),
  isbn varchar(20),
  title varchar(500) not null,
  author varchar(255) not null,
  genre varchar(50) not null,
  publisher varchar(255),
  publication_year integer,
  page_count integer,
  language varchar(50) default 'en',
  cover_image_url text,
  description text,
  price numeric(10,2) not null,
  stock_quantity integer not null default 0,
  total_sold integer not null default 0,
  average_rating numeric(3,2) default 0,
  created_at timestamp not null default now(),
  categories text[] not null default '{}',
  is_synthetic boolean not null default false,
  unique (store_id, isbn)
);
create table public.sales (
  id bigint generated always as identity primary key,
  book_id bigint not null references public.books(id),
  customer_id bigint not null references public.stores(id),
  quantity integer not null,
  price_at_purchase numeric(10,2) not null,
  purchased_at timestamp not null default now()
);
create table public.reviews (
  id bigint generated always as identity primary key,
  book_id bigint not null references public.books(id),
  customer_id bigint not null references public.stores(id),
  rating integer not null check (rating >= 1 and rating <= 5),
  review_text text,
  created_at timestamp not null default now(),
  unique (book_id, customer_id)
);
create table public.ref_works (
  id bigint generated always as identity primary key,
  source text not null default 'openlibrary',
  source_key text not null,
  snapshot_id text not null,
  title text not null,
  title_key text,
  first_publish_year integer,
  subjects text[] not null default '{}',
  created_at timestamptz not null default now(),
  unique (source, source_key, snapshot_id)
);
create table public.ref_editions (
  id bigint generated always as identity primary key,
  source text not null default 'openlibrary',
  source_key text not null,
  snapshot_id text not null,
  work_ref_id bigint references public.ref_works(id),
  isbn13 char(13),
  title text not null,
  title_key text,
  publisher text,
  publish_year integer,
  language text,
  page_count integer,
  created_at timestamptz not null default now(),
  unique (source, source_key, snapshot_id)
);
create table public.local_works (
  id bigint generated always as identity primary key,
  title text,
  created_from text not null default 'residue',
  variant_of_ref_work_id bigint references public.ref_works(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table public.works (
  id bigint generated always as identity primary key,
  work_ref_id bigint unique references public.ref_works(id),
  local_work_id bigint unique references public.local_works(id),
  title text not null,
  author_display text,
  categories text[] not null default '{}',
  summary_en text,
  summary_zh text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- Post-PR 5 shape: 'listing' is a legal assertion kind.
create table public.assertions (
  id bigint generated always as identity primary key,
  left_kind text not null check (left_kind in ('ref_work', 'ref_edition', 'local_work', 'listing')),
  right_kind text not null check (right_kind in ('ref_work', 'ref_edition', 'local_work', 'listing')),
  left_id bigint not null,
  right_id bigint not null,
  relation text not null check (relation in ('same', 'not_same')),
  level text not null check (level in ('work', 'edition')),
  asserted_by text not null,
  reason text,
  created_at timestamptz not null default now(),
  constraint assertions_no_self_pair check (
    not (left_kind = right_kind and left_id = right_id))
);
create table public.listing_links (
  id bigint generated always as identity primary key,
  listing_id bigint not null references public.books(id) on delete cascade,
  edition_ref_id bigint references public.ref_editions(id),
  work_ref_id bigint references public.ref_works(id),
  local_work_id bigint references public.local_works(id),
  status text check (status in ('automatic', 'confirmed', 'proposed')),
  derivation_run_id bigint,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (listing_id)
);
-- Pre-PR 6 shape: no creation_id, the original five event types.
-- The real PR 6 migration must widen both.
create table public.identity_events (
  id bigint generated always as identity primary key,
  listing_id bigint,
  local_work_id bigint references public.local_works(id) on delete set null,
  event_type text check (event_type in ('link', 'unlink', 'relink', 'group_merge', 'group_split')),
  from_state jsonb,
  to_state jsonb,
  evidence_ids bigint[] not null default '{}',
  manifest jsonb,
  model_version_id bigint,
  actor text not null,
  created_at timestamptz not null default now()
);
"""

# The GetWork rollup, mirroring worker/src/db/works.ts: membership is
# listing_links with status IN ('automatic','confirmed') matching the
# (work_ref_id, local_work_id) target; verified is the sales EXISTS.
ROLLUP_SQL = """
SELECT COUNT(*) AS review_count,
       COALESCE(AVG(r.rating), 0) AS mean_rating,
       COUNT(*) FILTER (WHERE EXISTS (
         SELECT 1 FROM public.sales sv
         WHERE sv.book_id = r.book_id AND sv.customer_id = r.customer_id
       )) AS verified_count,
       COALESCE(AVG(r.rating) FILTER (WHERE EXISTS (
         SELECT 1 FROM public.sales sv
         WHERE sv.book_id = r.book_id AND sv.customer_id = r.customer_id
       )), 0) AS verified_mean
FROM public.reviews r
JOIN public.listing_links ll ON ll.listing_id = r.book_id
WHERE ll.work_ref_id IS NOT DISTINCT FROM %s
  AND ll.local_work_id IS NOT DISTINCT FROM %s
  AND ll.status IN ('automatic', 'confirmed')
"""


def rollup(conn, work_ref, local):
    row = conn.execute(ROLLUP_SQL, (work_ref, local)).fetchone()
    return (row[0], round(float(row[1]), 4), row[2], round(float(row[3]), 4))


def assertions_dump(conn) -> str:
    rows = conn.execute(
        "SELECT id, left_kind, left_id, right_kind, right_id, relation, "
        "level, asserted_by, reason, created_at FROM public.assertions ORDER BY id"
    ).fetchall()
    return repr(rows)


def main() -> int:
    with psycopg.connect(ADMIN, autocommit=True) as admin:
        admin.execute(f"DROP DATABASE IF EXISTS {DBNAME}")
        admin.execute(f"CREATE DATABASE {DBNAME}")
    conn_str = ADMIN.replace("dbname=postgres", f"dbname={DBNAME}")
    with psycopg.connect(conn_str, autocommit=True) as conn:
        conn.execute(SCAFFOLDING)
        check("scaffolding applied (labelled replicas, no pgvector columns)", True)

        # 1. The real PR 6 migration, verbatim.
        conn.execute(MIGRATION.read_text())
        check("migration 20261111130800 applies verbatim", True)

        # 2. The creations kind CHECK bites.
        store = conn.execute(
            "INSERT INTO public.stores (username, password, is_customer) "
            "VALUES ('customer', 'x', true) RETURNING id").fetchone()[0]
        try:
            conn.execute(
                "INSERT INTO public.creations (kind, title, created_by_store_id, created_by, derivation) "
                "VALUES ('wishlist', 'bad', %s, 'customer', '{}'::jsonb)", (store,))
            bad_kind_accepted = True
        except Exception:
            bad_kind_accepted = False
        check("creations kind CHECK rejects an unknown kind", not bad_kind_accepted)

        # 3. identity_events learned the creation event types.
        try:
            conn.execute(
                "INSERT INTO public.identity_events (event_type, actor) "
                "VALUES ('bogus_type', 'gate')")
            bogus_accepted = True
        except Exception:
            bogus_accepted = False
        check("identity_events still rejects an unknown event_type", not bogus_accepted)

        # --- Fixture: the demo work (mirrors worker demo.test.ts) ---
        store_a = conn.execute(
            "INSERT INTO public.stores (username, password) VALUES ('demo-store-a', 'x') RETURNING id"
        ).fetchone()[0]
        store_b = conn.execute(
            "INSERT INTO public.stores (username, password) VALUES ('demo-store-b', 'x') RETURNING id"
        ).fetchone()[0]
        other_customer = conn.execute(
            "INSERT INTO public.stores (username, password, is_customer) "
            "VALUES ('customer2', 'x', true) RETURNING id").fetchone()[0]
        work_id = conn.execute(
            "INSERT INTO public.ref_works (source_key, snapshot_id, title, title_key) "
            "VALUES ('/works/OL31W', 'gate', 'Refactoring', 'refactoring') RETURNING id"
        ).fetchone()[0]
        edition_id = conn.execute(
            "INSERT INTO public.ref_editions (source_key, snapshot_id, work_ref_id, isbn13, title, title_key, publisher, publish_year) "
            "VALUES ('/books/OL41M', 'gate', %s, '9780134757599', 'Refactoring', 'refactoring', 'Addison-Wesley', 2018) RETURNING id",
            (work_id,)).fetchone()[0]
        conn.execute(
            "INSERT INTO public.works (work_ref_id, title, author_display) "
            "VALUES (%s, 'Refactoring', 'Martin Fowler')", (work_id,))
        book61 = conn.execute(
            "INSERT INTO public.books (store_id, isbn, title, author, genre, price, stock_quantity, is_synthetic) "
            "VALUES (%s, '9780134757599', 'Refactoring', 'Martin Fowler', 'TECHNOLOGY', 30.00, 2, true) RETURNING id",
            (store_a,)).fetchone()[0]
        book62 = conn.execute(
            "INSERT INTO public.books (store_id, isbn, title, author, genre, price, stock_quantity, is_synthetic) "
            "VALUES (%s, '9780134757599', 'Refactoring', 'Martin Fowler', 'TECHNOLOGY', 25.00, 4, true) RETURNING id",
            (store_b,)).fetchone()[0]
        for book in (book61, book62):
            conn.execute(
                "INSERT INTO public.listing_links (listing_id, edition_ref_id, work_ref_id, status) "
                "VALUES (%s, %s, %s, 'automatic')", (book, edition_id, work_id))
            conn.execute(
                "INSERT INTO public.sales (book_id, customer_id, quantity, price_at_purchase) "
                "VALUES (%s, %s, 1, 30.00)", (book, store))
        conn.execute(
            "INSERT INTO public.reviews (book_id, customer_id, rating, review_text) "
            "VALUES (%s, %s, 5, 'fixture review')", (book61, store))
        conn.execute(
            "INSERT INTO public.reviews (book_id, customer_id, rating, review_text) "
            "VALUES (%s, %s, 2, 'fixture review')", (book62, store))
        # Assertions that must survive untouched: one on an unrelated
        # third listing's behalf (a ref-work pair), planted BEFORE.
        conn.execute(
            "INSERT INTO public.assertions (left_kind, left_id, right_kind, right_id, relation, level, asserted_by, reason) "
            "VALUES ('ref_work', %s, 'ref_work', 999, 'not_same', 'work', 'owner', 'gate fixture')",
            (work_id,))
        assertions_before = assertions_dump(conn)

        # 4-5. Merged rollup + verified subset, exact.
        got = rollup(conn, work_id, None)
        check("merged rollup exact: 2 reviews, mean 3.5",
              got[0] == 2 and got[1] == 3.5, f"rollup={got}")
        check("verified subset exact: 2 verified, mean 3.5",
              got[2] == 2 and got[3] == 3.5, f"rollup={got}")

        # 6. An unverified review (no sale) moves the total only.
        conn.execute(
            "INSERT INTO public.reviews (book_id, customer_id, rating, review_text) "
            "VALUES (%s, %s, 1, 'no sale behind this one')", (book61, other_customer))
        got = rollup(conn, work_id, None)
        check("unverified review: total 3 / mean 2.6667, verified still 2 / 3.5",
              got == (3, 2.6667, 2, 3.5), f"rollup={got}")

        # 7. Per-offer denominator: listing 61 now has 2 reviews.
        n61 = conn.execute(
            "SELECT COUNT(*) FROM public.reviews WHERE book_id = %s", (book61,)
        ).fetchone()[0]
        check("per-offer review denominator for listing 61 is 2", n61 == 2)

        # 8. A 'proposed' link is not membership.
        book63 = conn.execute(
            "INSERT INTO public.books (store_id, isbn, title, author, genre, price, stock_quantity, is_synthetic) "
            "VALUES (%s, '9780000000002', 'Refactoring', 'Martin Fowler', 'TECHNOLOGY', 20.00, 1, true) RETURNING id",
            (store_a,)).fetchone()[0]
        conn.execute(
            "INSERT INTO public.listing_links (listing_id, edition_ref_id, work_ref_id, status) "
            "VALUES (%s, %s, %s, 'proposed')", (book63, edition_id, work_id))
        conn.execute(
            "INSERT INTO public.sales (book_id, customer_id, quantity, price_at_purchase) "
            "VALUES (%s, %s, 1, 20.00)", (book63, store))
        conn.execute(
            "INSERT INTO public.reviews (book_id, customer_id, rating, review_text) "
            "VALUES (%s, %s, 1, 'proposed-link review')", (book63, store))
        got = rollup(conn, work_id, None)
        check("'proposed' link excluded from the rollup (still 3 / 2.6667)",
              got == (3, 2.6667, 2, 3.5), f"rollup={got}")

        # --- The reversibility demo at SQL level (demo.ts shapes) ---
        # SPLIT listing 62 onto a new local work.
        local_id = conn.execute(
            "INSERT INTO public.local_works (title, created_from) "
            "VALUES ('Refactoring', 'demo_split') RETURNING id").fetchone()[0]
        conn.execute(
            "INSERT INTO public.works (local_work_id, title, author_display, categories) "
            "VALUES (%s, 'Refactoring', 'Martin Fowler', '{}')", (local_id,))
        conn.execute(
            "UPDATE public.listing_links SET edition_ref_id = NULL, "
            "work_ref_id = NULL, local_work_id = %s WHERE listing_id = %s",
            (local_id, book62))
        conn.execute(
            "INSERT INTO public.identity_events (listing_id, local_work_id, event_type, actor, from_state, to_state, manifest) "
            "VALUES (%s, %s, 'group_split', 'work-demo', "
            "'{\"edition_ref_id\": \"%s\", \"work_ref_id\": \"%s\", \"local_work_id\": null, \"status\": \"automatic\"}'::jsonb, "
            "'{\"edition_ref_id\": null, \"work_ref_id\": null, \"local_work_id\": \"%s\", \"status\": \"automatic\"}'::jsonb, "
            "'{\"demo\": true}'::jsonb)",
            (book62, local_id, edition_id, work_id, local_id))

        got = rollup(conn, work_id, None)
        check("after split: original work un-merged — 2 reviews, mean 3.0, verified 1 / 5.0",
              got == (2, 3.0, 1, 5.0), f"rollup={got}")
        got_local = rollup(conn, None, local_id)
        check("after split: split-off work — 1 review, mean 2.0, verified 1 / 2.0",
              got_local == (1, 2.0, 1, 2.0), f"rollup={got_local}")

        # Edition receipt follows the listing's CURRENT link: after
        # the split, listing 62's review has no edition receipt.
        receipt = conn.execute(
            "SELECT e.title FROM public.reviews r "
            "JOIN public.listing_links ll ON ll.listing_id = r.book_id "
            "LEFT JOIN public.ref_editions e ON e.id = ll.edition_ref_id "
            "WHERE r.book_id = %s", (book62,)).fetchone()[0]
        check("after split: split-off review's edition receipt is empty (link is local)",
              receipt is None, f"receipt={receipt}")

        check("assertions byte-identical after the split",
              assertions_dump(conn) == assertions_before)

        # REJOIN from the receipt's from_state; remove the empty local work.
        conn.execute(
            "UPDATE public.listing_links SET edition_ref_id = %s, "
            "work_ref_id = %s, local_work_id = NULL WHERE listing_id = %s",
            (edition_id, work_id, book62))
        conn.execute(
            "INSERT INTO public.identity_events (listing_id, local_work_id, event_type, actor, from_state, to_state, manifest) "
            "VALUES (%s, NULL, 'group_merge', 'work-demo', "
            "'{\"edition_ref_id\": null, \"work_ref_id\": null, \"local_work_id\": \"%s\", \"status\": \"automatic\"}'::jsonb, "
            "'{\"edition_ref_id\": \"%s\", \"work_ref_id\": \"%s\", \"local_work_id\": null, \"status\": \"automatic\"}'::jsonb, "
            "'{\"demo\": true}'::jsonb)",
            (book62, local_id, edition_id, work_id))
        conn.execute("DELETE FROM public.works WHERE local_work_id = %s", (local_id,))
        conn.execute("DELETE FROM public.local_works WHERE id = %s", (local_id,))

        got = rollup(conn, work_id, None)
        check("after rejoin: merged again — 3 reviews, mean 2.6667, verified 2 / 3.5",
              got == (3, 2.6667, 2, 3.5), f"rollup={got}")
        receipt = conn.execute(
            "SELECT e.title FROM public.reviews r "
            "JOIN public.listing_links ll ON ll.listing_id = r.book_id "
            "LEFT JOIN public.ref_editions e ON e.id = ll.edition_ref_id "
            "WHERE r.book_id = %s", (book62,)).fetchone()[0]
        check("after rejoin: edition receipt restored ('Refactoring')",
              receipt == "Refactoring", f"receipt={receipt}")
        check("assertions byte-identical after the rejoin",
              assertions_dump(conn) == assertions_before)
        splits = conn.execute(
            "SELECT COUNT(*) FROM public.identity_events WHERE event_type IN ('group_split', 'group_merge')"
        ).fetchone()[0]
        check("one group_split + one group_merge receipt recorded", splits == 2)

        # --- Born-identified creations (§3.8) ---
        import json as _json
        derivation = _json.dumps({
            "kind": "bundle", "title": "Refactoring bundle",
            "created_by": "customer",
            "members": [
                {"listing_id": str(book61), "edition_ref_id": str(edition_id),
                 "work_ref_id": str(work_id)},
                {"listing_id": str(book62), "edition_ref_id": str(edition_id),
                 "work_ref_id": str(work_id)},
            ],
        })
        creation_id = conn.execute(
            "INSERT INTO public.creations (kind, title, created_by_store_id, created_by, derivation) "
            "VALUES ('bundle', 'Refactoring bundle', %s, 'customer', %s::jsonb) RETURNING id",
            (store, derivation)).fetchone()[0]
        for book in (book61, book62):
            conn.execute(
                "INSERT INTO public.creation_members (creation_id, listing_id, edition_ref_id, work_ref_id) "
                "VALUES (%s, %s, %s, %s)", (creation_id, book, edition_id, work_id))
        conn.execute(
            "INSERT INTO public.identity_events (creation_id, event_type, actor, from_state, to_state, manifest) "
            "VALUES (%s, 'creation_create', 'customer', %s::jsonb, %s::jsonb, %s::jsonb)",
            (creation_id,
             _json.dumps({"members": []}),
             _json.dumps({"members": [str(book61), str(book62)]}),
             _json.dumps({"kind": "bundle"})))
        members = conn.execute(
            "SELECT listing_id FROM public.creation_members WHERE creation_id = %s ORDER BY listing_id",
            (creation_id,)).fetchall()
        created_event = conn.execute(
            "SELECT COUNT(*) FROM public.identity_events "
            "WHERE creation_id = %s AND event_type = 'creation_create'", (creation_id,)
        ).fetchone()[0]
        check("creation born identified: derivation stored, 2 member snapshots, creation_create receipt",
              [r[0] for r in members] == [book61, book62] and created_event == 1,
              f"members={members}, events={created_event}")

        # Explicit edit: remove 61, add 63 — one creation_edit receipt.
        conn.execute(
            "DELETE FROM public.creation_members WHERE creation_id = %s AND listing_id = %s",
            (creation_id, book61))
        conn.execute(
            "INSERT INTO public.creation_members (creation_id, listing_id, edition_ref_id, work_ref_id) "
            "VALUES (%s, %s, %s, %s)", (creation_id, book63, edition_id, work_id))
        conn.execute(
            "INSERT INTO public.identity_events (creation_id, event_type, actor, from_state, to_state, manifest) "
            "VALUES (%s, 'creation_edit', 'customer', %s::jsonb, %s::jsonb, %s::jsonb)",
            (creation_id,
             _json.dumps({"members": [str(book61), str(book62)]}),
             _json.dumps({"members": [str(book62), str(book63)]}),
             _json.dumps({"added": [str(book63)], "removed": [str(book61)]})))
        members = conn.execute(
            "SELECT listing_id FROM public.creation_members WHERE creation_id = %s ORDER BY listing_id",
            (creation_id,)).fetchall()
        edit_event = conn.execute(
            "SELECT to_state FROM public.identity_events "
            "WHERE creation_id = %s AND event_type = 'creation_edit'", (creation_id,)
        ).fetchone()
        check("explicit edit: members now {62, 63} with a creation_edit receipt carrying the to-set",
              [r[0] for r in members] == [book62, book63]
              and edit_event is not None
              and edit_event[0]["members"] == [str(book62), str(book63)],
              f"members={members}")

    print(f"GATE RESULT: {'FAIL' if FAILURES else 'PASS'} ({len(FAILURES)} failures)")
    return 1 if FAILURES else 0


if __name__ == "__main__":
    raise SystemExit(main())
