-- verify_live.sql — READ-ONLY post-condition checks for the WP-L1 runbook.
--
-- One SELECT, no writes, no DDL, no temp objects: it reads the system
-- catalogs and counts rows. It is safe to paste into the Supabase SQL
-- editor (the editor shows this one result grid) or to run with psql in
-- a read-only session:
--
--   psql "$DATABASE_URL" -X -1 -v ON_ERROR_STOP=1 \
--     -c 'SET TRANSACTION READ ONLY' -f scripts/live-apply/verify_live.sql
--
-- (Not PGOPTIONS: the Supabase pooler drops startup options silently.)
--
-- It never references an object that may not exist yet: optional
-- objects are probed through to_regclass / to_regprocedure /
-- information_schema, so it runs unchanged before, during and after
-- the runbook.
--
-- Columns:
--   id          check id, referenced from RUNBOOK.md
--   check_name  what is checked
--   actual      what the database says now
--   expect_now  the value on 2026-11-25 (plan §16.1, before any step)
--   flips_at    the RUNBOOK step that changes it ('-' = never changes)
--   expect_done the value after the whole runbook
--
-- Expected values per step (S1 = 130600, S2 = 130700 + reembed,
-- S3 = 130800, S4 = backfill_pinyin, S5 = write_ref_vectors,
-- S6 = seed accounts + synthetic listings + link_seed, S6r = the
-- reembed_books.py --apply re-run after S6): a check reads
-- expect_now until its flips_at step has run, and expect_done after.
-- Store-side counts (V20-V25) assume an otherwise empty store side
-- (true on 2026-11-25); S6 counts are the seed gate's measured numbers
-- on this same slice (scripts/seed/README.md: 4 synthetic stores,
-- 8 synthetic listings, 6 links, 1 demotion, 1 sale, 1 review; the
-- seed assertions require "at least one" rejected evidence row for the
-- demotion, so V25 states >= 1) plus
-- the 3 cloud accounts from `npm run seed:cloud`.
--
-- Replica note: on the WP-L1 scratch cluster (no pgvector) V06 reads
-- `vector_r384 (384)` / `vector_r1024 (1024)` instead of
-- `vector(384) (384)` / `vector(1024) (1024)` (the schema qualifier is
-- stripped either way); the dim it derives is the same.

with
bt as (
  -- Strip any schema qualifier: format_type prints 'extensions.' when that
  -- schema is not on search_path, so V06 must not depend on the session.
  select regexp_replace(format_type(a.atttypid, a.atttypmod), '^[^(]*\.', '') as t
  from pg_attribute a
  where a.attrelid = 'public.books'::regclass
    and a.attname = 'embedding' and not a.attisdropped
),
mv as (
  select count(*) as n,
         bool_and(thresholds -> 'upper' = 'null'::jsonb) as upper_null
  from public.model_versions where name = 'pathb-fs-round2'
)
select * from (values
  -- ---------------------------------------------------------------- S1: 130600
  ('V01', 'function public.pathb_title_band(float8,float8) exists',
   (to_regprocedure('public.pathb_title_band(double precision,double precision)') is not null)::text,
   'false', 'S1', 'true'),
  ('V02', 'function public.pathb_bands(...) exists (19 args)',
   (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.proname = 'pathb_bands' and p.pronargs = 19)::text,
   '0', 'S1', '1'),
  ('V03', 'model_versions pathb-fs-round2 rows / upper threshold NULL (propose-only)',
   (select n || ' / ' || coalesce(upper_null::text, 'n/a') from mv),
   '0 / n/a', 'S1', '1 / true'),
  ('V04', 'index idx_tasks_status_priority exists',
   (to_regclass('public.idx_tasks_status_priority') is not null)::text,
   'false', 'S1', 'true'),
  ('V05', 'assertions_left_kind_check admits ''listing''',
   coalesce((select pg_get_constraintdef(c.oid) like '%listing%'
               from pg_constraint c
              where c.conrelid = 'public.assertions'::regclass
                and c.conname = 'assertions_left_kind_check')::text, 'absent'),
   'false', 'S1', 'true'),
  -- ---------------------------------------------------------------- S2: 130700
  ('V06', 'books.embedding type (dim)',
   (select t || ' (' || coalesce(substring(t from '(\d+)\)?$'), '?') || ')' from bt),
   'vector(384) (384)', 'S2', 'vector(1024) (1024)'),
  ('V07', 'books provenance columns present (embedding_model/_recipe/_text_hash/embedded_at)',
   (select count(*) from information_schema.columns
     where table_schema = 'public' and table_name = 'books'
       and column_name in ('embedding_model', 'embedding_recipe',
                           'embedding_text_hash', 'embedded_at'))::text,
   '0', 'S2', '4'),
  -- V08 counts embedded rows only (V21 has the row count), so it moves
  -- once, at S6r, and every value is a literal.
  ('V08', 'books rows with an embedding (re-embedded at S6r)',
   (select count(embedding) from public.books)::text,
   '0', 'S6r', '8'),
  -- ---------------------------------------------------------------- S3: 130800
  ('V09', 'tables creations + creation_members exist',
   ((to_regclass('public.creations') is not null)
     and (to_regclass('public.creation_members') is not null))::text,
   'false', 'S3', 'true'),
  ('V10', 'identity_events.creation_id column exists',
   exists (select 1 from information_schema.columns
            where table_schema = 'public' and table_name = 'identity_events'
              and column_name = 'creation_id')::text,
   'false', 'S3', 'true'),
  -- ---------------------------------------------------------------- already applied (130500)
  ('V11', 'review_aspects_queue has security_invoker=true',
   coalesce((select 'security_invoker=true' = any(c.reloptions)
               from pg_class c where c.oid = to_regclass('public.review_aspects_queue'))::text,
            'absent'),
   'true', '-', 'true'),
  -- ---------------------------------------------------------------- S4: backfill_pinyin
  ('V12', 'ref_authors rows / with pinyin_key',
   (select count(*) || ' / ' || count(pinyin_key) from public.ref_authors),
   '5070 / 0', 'S4', '5070 / 1109'),
  -- ---------------------------------------------------------------- S5: write_ref_vectors
  ('V13', 'ref_works rows / with embedding',
   (select count(*) || ' / ' || count(embedding) from public.ref_works),
   '4993 / 0', 'S5', '4993 / 4993'),
  ('V14', 'ref_works embedded rows by model|recipe',
   coalesce((select string_agg(m || ' = ' || n, '; ' order by m) from (
       select embedding_model || '|' || embedding_recipe as m, count(*) as n
         from public.ref_works where embedding is not null group by 1) s), 'none'),
   'none', 'S5', '@cf/baai/bge-m3|work-v1:title+author_names+subjects[:10] = 4993'),
  -- ---------------------------------------------------------------- reference slice (unchanged)
  ('V15', 'ref_editions rows', (select count(*) from public.ref_editions)::text, '20000', '-', '20000'),
  ('V16', 'ref_author_aliases rows', (select count(*) from public.ref_author_aliases)::text, '21597', '-', '21597'),
  ('V17', 'isbn_index rows', (select count(*) from public.isbn_index)::text, '13940', '-', '13940'),
  ('V18', 'works projection rows', (select count(*) from public.works)::text, '4993', '-', '4993'),
  ('V19', 'distinct reference snapshots (ref_works)',
   (select string_agg(distinct snapshot_id, ',') from public.ref_works),
   'ol-2026-11-13', '-', 'ol-2026-11-13'),
  -- ---------------------------------------------------------------- S6: store side
  ('V20', 'stores total / synthetic',
   (select count(*) || ' / ' || count(*) filter (where is_synthetic) from public.stores),
   '0 / 0', 'S6', '7 / 4'),
  ('V21', 'books total / synthetic',
   (select count(*) || ' / ' || count(*) filter (where is_synthetic) from public.books),
   '0 / 0', 'S6', '8 / 8'),
  ('V22', 'sales rows', (select count(*) from public.sales)::text, '0', 'S6', '1'),
  ('V23', 'reviews rows', (select count(*) from public.reviews)::text, '0', 'S6', '1'),
  ('V24', 'listing_links rows by status',
   coalesce((select string_agg(coalesce(status, 'null') || ' = ' || n, '; ' order by status)
              from (select status, count(*) n from public.listing_links group by status) s),
            'none'),
   'none', 'S6', 'automatic = 6'),
  ('V25', 'evidence rows by outcome',
   coalesce((select string_agg(outcome || ' = ' || n, '; ' order by outcome)
              from (select outcome, count(*) n from public.evidence group by outcome) s),
            'none'),
   'none', 'S6', 'auto_linked = 6; rejected >= 1 (the demoted lying-ISBN listing)')
) as v(id, check_name, actual, expect_now, flips_at, expect_done)
order by id;
