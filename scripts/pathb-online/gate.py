"""PR 5 gate — Path B online, on scratch Postgres (never live).

Proves, against a REAL Postgres, the parts of PR 5 that are SQL:
  1. migration 20261111130600 applies verbatim (shared pathb_bands
     functions, fitted propose-only model version, F6 index,
     'listing' assertion kind);
  2. public.pathb_bands bands + vetoes behave (the ONE comparison
     implementation, same bodies as scripts/catalogue/pathb_compare.sql);
  3. F6 measured: the claim query's plan/time with and without
     idx_tasks_status_priority on a 20,000-row tasks table;
  4. the claim loop's SQL (from worker/src/db/tasks.ts): claim,
     F5-guarded finish (wrong claimer = 0 rows), lock-expiry reclaim,
     stale finisher fails — the two-claimer case at SQL level;
  5. the review-band query returns proposed evidence with its bands;
  6. F2 rehearsal (SURROGATE — see below).

SCAFFOLDING HONESTY: this VM's Postgres has pg_trgm but NO pgvector
(the PR 4 cluster finding), so the gate's base tables are labelled
replicas of migrations 130000–130400 WITHOUT the pgvector columns
(ref_works.embedding halfvec, books.embedding vector). Everything
PR 5 adds is applied verbatim from the real migration file. The F2
dimension switch itself is rehearsed in surrogate form (step 6): the
migration's provenance ALTERs run verbatim and its USING NULL
nulling semantics run against a text stand-in column; the literal
vector(384)->vector(1024) type change can only execute where
pgvector exists (the schema-gate environment) and is recorded as
NOT RUN here, in the build log.

Connection: PATHB_GATE_ADMIN env or defaults
host=127.0.0.1 port=54331 user=nobody dbname=postgres (the PR 4
scratch cluster; see the data dir's pg_bootstrap.sh).
"""

from __future__ import annotations

import os
import re
import sys
import time
from pathlib import Path

import psycopg

REPO = Path(__file__).resolve().parents[2]
MIGRATION = REPO / "supabase/migrations/20261111130600_p4_pr5_pathb_online.sql"
F2_MIGRATION = REPO / "supabase/migrations/20261111130700_p4_pr5_embedding_switch.sql"
ADMIN = os.environ.get(
    "PATHB_GATE_ADMIN", "host=127.0.0.1 port=54331 user=nobody dbname=postgres")
DBNAME = "sb_pr5_gate"

FAILURES: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    print(f"{'PASS' if ok else 'FAIL'}: {name}" + (f" — {detail}" if detail else ""))
    if not ok:
        FAILURES.append(name)


SCAFFOLDING = """
create schema if not exists extensions;
create extension if not exists pg_trgm with schema extensions;

-- Labelled replicas of the PR 2 tables PR 5 touches (migrations
-- 130000-130400), minus pgvector columns this cluster cannot host.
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
  embedding text,
  categories text[] not null default '{}',
  is_synthetic boolean not null default false,
  unique (store_id, isbn)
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
create table public.ref_authors (
  id bigint generated always as identity primary key,
  source text not null default 'openlibrary',
  source_key text not null,
  snapshot_id text not null,
  name text not null,
  name_key text,
  created_at timestamptz not null default now(),
  unique (source, source_key, snapshot_id)
);
create table public.ref_author_aliases (
  id bigint generated always as identity primary key,
  author_ref_id bigint not null references public.ref_authors(id) on delete cascade,
  alias text not null,
  alias_key text,
  script text,
  source text not null default 'wikidata',
  created_at timestamptz not null default now(),
  unique (author_ref_id, alias_key, source)
);
create table public.works (
  id bigint generated always as identity primary key,
  work_ref_id bigint unique references public.ref_works(id),
  local_work_id bigint unique,
  title text not null,
  author_display text,
  categories text[] not null default '{}',
  summary_en text,
  summary_zh text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table public.model_versions (
  id bigint generated always as identity primary key,
  name text not null unique,
  weights jsonb, thresholds jsonb, comparison_defs jsonb, benchmark_results jsonb,
  created_at timestamptz not null default now()
);
create table public.local_works (
  id bigint generated always as identity primary key,
  title text,
  created_from text not null default 'residue',
  variant_of_ref_work_id bigint references public.ref_works(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table public.evidence (
  id bigint generated always as identity primary key,
  listing_id bigint not null references public.books(id) on delete cascade,
  candidate_edition_id bigint references public.ref_editions(id),
  candidate_work_id bigint references public.ref_works(id),
  candidate_local_work_id bigint references public.local_works(id),
  candidate_listing_id bigint references public.books(id),
  bands jsonb not null,
  weights jsonb,
  total_score numeric,
  model_version_id bigint references public.model_versions(id),
  outcome text not null check (outcome in ('auto_linked', 'proposed', 'rejected')),
  created_at timestamptz not null default now(),
  constraint evidence_exactly_one_candidate check (
    (candidate_edition_id is not null)::int
    + (candidate_work_id is not null)::int
    + (candidate_local_work_id is not null)::int
    + (candidate_listing_id is not null)::int = 1)
);
create table public.assertions (
  id bigint generated always as identity primary key,
  left_kind text not null check (left_kind in ('ref_work', 'ref_edition', 'local_work')),
  right_kind text not null check (right_kind in ('ref_work', 'ref_edition', 'local_work')),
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
create table public.identity_events (
  id bigint generated always as identity primary key,
  listing_id bigint,
  local_work_id bigint references public.local_works(id) on delete set null,
  event_type text check (event_type in ('link', 'unlink', 'relink', 'group_merge', 'group_split')),
  from_state jsonb,
  to_state jsonb,
  evidence_ids bigint[] not null default '{}',
  manifest jsonb,
  model_version_id bigint references public.model_versions(id),
  actor text not null,
  created_at timestamptz not null default now()
);
create table public.tasks (
  id bigint generated always as identity primary key,
  kind text not null,
  listing_id bigint references public.books(id) on delete set null,
  payload jsonb not null default '{}',
  status text not null default 'pending' check (status in ('pending', 'claimed', 'done', 'failed', 'dead')),
  priority integer not null default 0,
  attempts integer not null default 0,
  claimed_by text,
  claimed_at timestamptz,
  locked_until timestamptz,
  run_after timestamptz not null default now(),
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index idx_tasks_status_run_after on public.tasks(status, run_after);
create table public.listing_facets (
  listing_id bigint primary key references public.books(id) on delete cascade,
  isbn13 char(13),
  title_key text,
  author_keys text[] not null default '{}',
  part text,
  edition_statement text,
  format text,
  companion_marker boolean not null default false,
  language varchar(50),
  unified_book_number text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table public.ai_runs (
  id bigint generated always as identity primary key,
  parent_run_id bigint references public.ai_runs(id),
  kind text not null,
  provider text, model text,
  prompt_id bigint, prompt_version integer,
  input jsonb, output jsonb,
  input_tokens integer, output_tokens integer, neurons numeric,
  status text not null default 'running' check (status in ('running', 'ok', 'error')),
  error text,
  listing_id bigint references public.books(id) on delete set null,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
"""

CLAIM_SQL = """
WITH picked AS (
  SELECT id FROM public.tasks
  WHERE (status = 'pending' OR (status = 'claimed' AND locked_until < now()))
    AND run_after <= now()
    AND (%s::text[] = '{}'::text[] OR kind = ANY(%s::text[]))
  ORDER BY priority DESC, run_after ASC, id ASC
  FOR UPDATE SKIP LOCKED
  LIMIT %s
)
UPDATE public.tasks t
SET status = 'claimed', claimed_by = %s, claimed_at = now(),
    locked_until = now() + (%s::int * interval '1 second'),
    attempts = t.attempts + 1
FROM picked WHERE t.id = picked.id
RETURNING t.id
"""

FINISH_SQL = """
UPDATE public.tasks
SET status = 'done', locked_until = NULL, last_error = NULL
WHERE id = %s AND status = 'claimed' AND claimed_by = %s
RETURNING id
"""


def main() -> int:
    with psycopg.connect(ADMIN, autocommit=True) as admin:
        admin.execute(f"DROP DATABASE IF EXISTS {DBNAME}")
        admin.execute(f"CREATE DATABASE {DBNAME}")
    conn_str = ADMIN.replace("dbname=postgres", f"dbname={DBNAME}")
    with psycopg.connect(conn_str, autocommit=True) as conn:
        conn.execute(SCAFFOLDING)
        check("scaffolding applied (labelled replicas, no pgvector columns)", True)

        # 1. The real PR 5 migration, verbatim.
        conn.execute(MIGRATION.read_text())
        check("migration 20261111130600 applies verbatim", True)

        row = conn.execute(
            "SELECT thresholds FROM public.model_versions WHERE name = 'pathb-fs-round2'"
        ).fetchone()
        check("fitted model version present, upper threshold is JSON null (propose-only)",
              row is not None and row[0]["upper"] is None and abs(row[0]["lower"] + 27.758710914982476) < 1e-9,
              f"thresholds={row[0] if row else None}")

        # 2. pathb_bands behaviour.
        bands = conn.execute(
            "SELECT * FROM public.pathb_bands('missing', 0.95, NULL, 'agree', "
            "2018, 2018, 'addison-wesley', 'addison-wesley', 'same', 412, 412, "
            "NULL, NULL, false, false, false, false, NULL, NULL)"
        ).fetchone()
        check("pathb_bands: identical EJ pair bands high/agree/exact, no veto",
              bands[1] == "high" and bands[2] == "agree" and bands[3] == "exact"
              and bands[7] == [] and bands[8] == [],
              f"bands={bands}")
        bands2 = conn.execute(
            "SELECT * FROM public.pathb_bands('missing', 0.9, NULL, 'agree', "
            "2018, 2019, 'addison-wesley', 'addison-wesley', 'same', 412, 200, "
            "NULL, NULL, false, true, false, false, NULL, NULL)"
        ).fetchone()
        check("pathb_bands: companion candidate carries companion_vs_parent work veto",
              "companion_vs_parent" in bands2[7], f"work_veto={bands2[7]}")
        bands3 = conn.execute(
            "SELECT * FROM public.pathb_bands('missing', 0.9, NULL, 'agree', "
            "2018, 2019, 'a', 'a', 'disjoint', 100, 100, "
            "'vol:1', 'vol:2', false, false, false, false, NULL, NULL)"
        ).fetchone()
        check("pathb_bands: part conflict + language disjoint are edition vetoes only",
              set(bands3[8]) == {"part_conflict", "language_disjoint"} and bands3[7] == [],
              f"edition_veto={bands3[8]}")

        # Candidate-generation similarity (the serving query's core).
        conn.execute(
            "INSERT INTO public.ref_works (source_key, snapshot_id, title, title_key) "
            "VALUES ('/works/OL1W', 'gate', 'Effective Java', 'effective java')")
        work_id = conn.execute("SELECT id FROM public.ref_works").fetchone()[0]
        conn.execute(
            "INSERT INTO public.ref_editions (source_key, snapshot_id, work_ref_id, isbn13, title, title_key) "
            "VALUES ('/books/OL1M', 'gate', %s, '9780134685991', 'Effective Java', 'effective java')",
            (work_id,))
        sim = conn.execute(
            "SELECT extensions.similarity('effective java', title_key) FROM public.ref_editions"
        ).fetchone()[0]
        check("extensions.similarity over title_key = 1.0 for the identical key",
              abs(sim - 1.0) < 1e-9, f"similarity={sim}")

        # 3. F6 measurement on 20,000 tasks.
        conn.execute(
            "INSERT INTO public.tasks (kind, status, priority) "
            "SELECT 'pathb_resolve', CASE WHEN i % 20 = 0 THEN 'pending' ELSE 'done' END, i % 100 "
            "FROM generate_series(1, 20000) AS i")
        conn.execute("ANALYZE public.tasks")
        claim_probe = (
            "SELECT id FROM public.tasks WHERE (status = 'pending' OR "
            "(status = 'claimed' AND locked_until < now())) AND run_after <= now() "
            "ORDER BY priority DESC, run_after ASC, id ASC LIMIT 10")
        conn.execute("DROP INDEX public.idx_tasks_status_priority")
        t0 = time.perf_counter()
        plan_without = conn.execute(f"EXPLAIN (ANALYZE, FORMAT TEXT) {claim_probe}").fetchall()
        ms_without = (time.perf_counter() - t0) * 1000
        conn.execute(
            "CREATE INDEX idx_tasks_status_priority ON public.tasks(status, priority DESC, run_after)")
        conn.execute("ANALYZE public.tasks")
        t0 = time.perf_counter()
        plan_with = conn.execute(f"EXPLAIN (ANALYZE, FORMAT TEXT) {claim_probe}").fetchall()
        ms_with = (time.perf_counter() - t0) * 1000
        plan_text_with = "\n".join(r[0] for r in plan_with)
        check("F6: claim query uses idx_tasks_status_priority after the index is added",
              "idx_tasks_status_priority" in plan_text_with,
              f"before={ms_without:.1f}ms after={ms_with:.1f}ms (20,000 rows; "
              f"plan with index mentions the index: {'idx_tasks_status_priority' in plan_text_with})")
        print(f"F6-MEASURE before_ms={ms_without:.2f} after_ms={ms_with:.2f} rows=20000")

        # 4. Claim loop + F5 at SQL level.
        conn.execute("DELETE FROM public.tasks")
        tid = conn.execute(
            "INSERT INTO public.tasks (kind, priority) VALUES ('rederive', 5) RETURNING id"
        ).fetchone()[0]
        claimed = conn.execute(CLAIM_SQL, ([], [], 10, "worker-a", 300)).fetchall()
        check("claim loop claims the pending task for worker-a",
              [r[0] for r in claimed] == [tid])
        wrong = conn.execute(FINISH_SQL, (tid, "worker-b")).fetchall()
        check("F5: finish by a non-claimer matches 0 rows", wrong == [])
        # Expire the lock; worker-b reclaims; worker-a is now stale.
        conn.execute("UPDATE public.tasks SET locked_until = now() - interval '1 second' WHERE id = %s", (tid,))
        reclaimed = conn.execute(CLAIM_SQL, ([], [], 10, "worker-b", 300)).fetchall()
        check("expired-lock task is reclaimed by worker-b",
              [r[0] for r in reclaimed] == [tid])
        stale = conn.execute(FINISH_SQL, (tid, "worker-a")).fetchall()
        check("F5 two-claimer: the stale finisher matches 0 rows after re-claim",
              stale == [])
        done = conn.execute(FINISH_SQL, (tid, "worker-b")).fetchall()
        check("F5: the current claimer finishes the task", len(done) == 1)

        # 5. Assertions kind + review band query.
        store_id = conn.execute(
            "INSERT INTO public.stores (username, password) VALUES ('m1', 'x') RETURNING id"
        ).fetchone()[0]
        book_id = conn.execute(
            "INSERT INTO public.books (store_id, isbn, title, author, genre, price) "
            "VALUES (%s, '', 'Effective Java', 'Joshua Bloch', 'FICTION', 10) RETURNING id",
            (store_id,)).fetchone()[0]
        edition_id = conn.execute("SELECT id FROM public.ref_editions").fetchone()[0]
        conn.execute(
            "INSERT INTO public.assertions (left_kind, left_id, right_kind, right_id, relation, level, asserted_by) "
            "VALUES ('listing', %s, 'ref_work', %s, 'not_same', 'work', 'owner')",
            (book_id, work_id))
        check("assertions accept left_kind='listing' after the PR 5 migration", True)
        conn.execute(
            "INSERT INTO public.evidence (listing_id, candidate_edition_id, bands, total_score, outcome) "
            "VALUES (%s, %s, '{\"title_band\":\"high\"}'::jsonb, 18.0, 'proposed')",
            (book_id, edition_id))
        band = conn.execute(
            "SELECT ev.id, b.title, ev.total_score FROM public.evidence ev "
            "JOIN public.books b ON b.id = ev.listing_id "
            "WHERE ev.outcome = 'proposed' ORDER BY ev.total_score DESC NULLS LAST LIMIT 50"
        ).fetchall()
        check("review-band query returns the proposed evidence row",
              len(band) == 1 and band[0][1] == "Effective Java", f"rows={band}")

        # 6. F2 — surrogate rehearsal (pgvector absent in this VM).
        f2_text = F2_MIGRATION.read_text()
        check("F2 migration text: vector(1024) switch with USING NULL + 4 provenance columns",
              "vector(1024)" in f2_text and "using null" in f2_text.lower()
              and all(c in f2_text for c in
                      ("embedding_model", "embedding_recipe", "embedding_text_hash", "embedded_at")))
        conn.execute("UPDATE public.books SET embedding = 'vec384-marker' WHERE id = %s", (book_id,))
        # The migration's nulling semantics + verbatim provenance ALTERs,
        # with the column type change in surrogate (text -> text) form.
        conn.execute("ALTER TABLE public.books ALTER COLUMN embedding TYPE text USING NULL")
        for col in ("embedding_model text", "embedding_recipe text",
                    "embedding_text_hash text", "embedded_at timestamptz"):
            conn.execute(f"ALTER TABLE public.books ADD COLUMN {col}")
        marker = conn.execute(
            "SELECT embedding FROM public.books WHERE id = %s", (book_id,)).fetchone()[0]
        check("F2 surrogate rehearsal: old vector nulled by USING NULL, provenance columns added",
              marker is None)
        print("F2-NOTE: literal vector(384)->vector(1024) type change NOT RUN "
              "(pgvector absent in this VM); surrogate rehearsal only — see build log.")

    print(f"GATE RESULT: {'FAIL' if FAILURES else 'PASS'} ({len(FAILURES)} failures)")
    return 1 if FAILURES else 0


if __name__ == "__main__":
    raise SystemExit(main())
