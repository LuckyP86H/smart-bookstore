-- assertions.sql — schema-level gate assertions for P4 Step 2 (PR 2).
--
-- These assertions hold on ANY database that has applied all migrations
-- in supabase/migrations/ (they never look at fixture data), so the gate
-- harness runs this file against both the fresh DB and the
-- live-equivalent DB. Data-dependent checks live in
-- fixture_assertions.sql instead.
--
-- Pattern: each check is a DO block that raises an exception on failure
-- (the harness runs psql with ON_ERROR_STOP, so a failure stops the file
-- and fails the gate), followed by a SELECT that prints its PASS line.
--
-- Note on the table count: the PR 2 contract text says "13 new tables"
-- but then lists 17 names. This file asserts the 17 that are listed and
-- created: ref_works, ref_editions, ref_authors, ref_author_aliases,
-- isbn_index, listing_facets, model_versions, evidence, assertions,
-- local_works, listing_links, identity_events, tasks, works, prompts,
-- ai_runs, review_aspects.

-- 1. all 17 new tables exist -------------------------------------------------

do $$
declare
  t text;
begin
  foreach t in array array[
    'ref_works', 'ref_editions', 'ref_authors', 'ref_author_aliases',
    'isbn_index', 'listing_facets', 'model_versions', 'evidence',
    'assertions', 'local_works', 'listing_links', 'identity_events',
    'tasks', 'works', 'prompts', 'ai_runs', 'review_aspects'
  ] loop
    if not exists (
      select 1 from pg_tables
      where schemaname = 'public' and tablename = t
    ) then
      raise exception 'assertions: missing public table %', t;
    end if;
  end loop;
end
$$;

select 'PASS: all 17 new public tables exist' as gate;

-- 2. books.embedding is vector(1024) -------------------------------------------
-- PR 5 (F2) landed the deferred 384 -> 1024 switch in migration
-- 20261111130700: books.embedding is now vector(1024) (bge-m3), with
-- the provenance columns asserted in §4. (Before PR 5 this section
-- asserted the inverse — that the switch was still deferred.)
-- for a vector column, pg_attribute.atttypmod IS the dimension.

do $$
declare
  v_dim integer;
begin
  select atttypmod into v_dim
  from pg_attribute
  where attrelid = 'public.books'::regclass and attname = 'embedding';
  if v_dim is distinct from 1024 then
    raise exception 'assertions: books.embedding dimension is %, expected 1024 (F2 switch, PR 5)', v_dim;
  end if;
end
$$;

select 'PASS: books.embedding is vector(1024) (atttypmod = 1024; F2 switch landed in PR 5)' as gate;

-- 3. ref_works.embedding is halfvec(1024) -------------------------------------

do $$
declare
  v_dim integer;
begin
  select atttypmod into v_dim
  from pg_attribute
  where attrelid = 'public.ref_works'::regclass and attname = 'embedding';
  if v_dim is distinct from 1024 then
    raise exception 'assertions: ref_works.embedding dimension is %, expected 1024', v_dim;
  end if;
end
$$;

select 'PASS: ref_works.embedding is halfvec(1024) (atttypmod = 1024)' as gate;

-- 4. books gained categories + is_synthetic — and, since PR 5's F2
-- switch, the four embedding provenance columns as well.

do $$
declare
  v_count integer;
begin
  select count(*) into v_count
  from information_schema.columns
  where table_schema = 'public' and table_name = 'books'
    and column_name in ('categories', 'is_synthetic');
  if v_count <> 2 then
    raise exception 'assertions: books has % of the 2 expected new columns (categories, is_synthetic)', v_count;
  end if;
  select count(*) into v_count
  from information_schema.columns
  where table_schema = 'public' and table_name = 'books'
    and column_name in (
      'embedding_model', 'embedding_recipe', 'embedding_text_hash', 'embedded_at'
    );
  if v_count <> 4 then
    raise exception 'assertions: books has % embedding provenance columns; the F2 switch (PR 5) adds all 4', v_count;
  end if;
  select count(*) into v_count
  from information_schema.columns
  where table_schema = 'public' and table_name = 'stores'
    and column_name = 'is_synthetic';
  if v_count <> 1 then
    raise exception 'assertions: stores.is_synthetic is missing';
  end if;
end
$$;

select 'PASS: books has categories + is_synthetic and the 4 embedding provenance columns (F2, PR 5); stores has is_synthetic' as gate;

-- 5. pg_trgm probe (§3.7): show_trgm on a 3-character Chinese title -----------

do $$
declare
  v_len integer;
begin
  v_len := array_length(extensions.show_trgm('红楼梦'), 1);
  if v_len is null or v_len = 0 then
    raise exception 'assertions: extensions.show_trgm(''红楼梦'') returned an empty array';
  end if;
end
$$;

select 'PASS: pg_trgm probe — extensions.show_trgm(''红楼梦'') returned '
  || array_length(extensions.show_trgm('红楼梦'), 1)::text
  || ' trigrams (non-empty)' as gate;

-- 6. isbn_index is NOT unique on isbn13 alone (D-R7) ---------------------------

do $$
declare
  v_attnum smallint;
begin
  select attnum into v_attnum
  from pg_attribute
  where attrelid = 'public.isbn_index'::regclass and attname = 'isbn13';
  if exists (
    select 1 from pg_index
    where indrelid = 'public.isbn_index'::regclass
      and indisunique
      and indnatts = 1
      and indkey[0] = v_attnum
  ) then
    raise exception 'assertions: isbn_index has a unique index on isbn13 alone';
  end if;
end
$$;

select 'PASS: isbn_index is not unique on isbn13 alone' as gate;

-- 7. RLS is enabled on every new table -----------------------------------------

do $$
declare
  t text;
begin
  foreach t in array array[
    'ref_works', 'ref_editions', 'ref_authors', 'ref_author_aliases',
    'isbn_index', 'listing_facets', 'model_versions', 'evidence',
    'assertions', 'local_works', 'listing_links', 'identity_events',
    'tasks', 'works', 'prompts', 'ai_runs', 'review_aspects'
  ] loop
    if not exists (
      select 1 from pg_class
      where relnamespace = 'public'::regnamespace
        and relname = t
        and relrowsecurity
    ) then
      raise exception 'assertions: row level security is not enabled on %', t;
    end if;
  end loop;
end
$$;

select 'PASS: row level security is enabled on all 17 new tables' as gate;

-- 8. the deferred listing_links -> ai_runs foreign key arrived in file 5 -------

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'listing_links_derivation_run_id_fkey'
      and conrelid = 'public.listing_links'::regclass
      and contype = 'f'
  ) then
    raise exception 'assertions: listing_links.derivation_run_id foreign key is missing';
  end if;
  if not exists (
    select 1 from information_schema.views
    where table_schema = 'public' and table_name = 'review_aspects_queue'
  ) then
    raise exception 'assertions: view public.review_aspects_queue is missing';
  end if;
end
$$;

select 'PASS: listing_links.derivation_run_id FK exists; review_aspects_queue view exists' as gate;

-- 9. ai_runs lifecycle + assertions column discipline ---------------------------
-- ai_runs: status defaults to 'running', the CHECK admits 'running', and
-- finished_at exists — a crashed run must read as unfinished, not 'ok'.
-- assertions: left_kind / right_kind / relation / level are NOT NULL, so
-- an id can never be left uninterpretable by a NULL kind.

do $$
declare
  v_default text;
  v_check text;
  v_count integer;
begin
  select column_default into v_default
  from information_schema.columns
  where table_schema = 'public' and table_name = 'ai_runs' and column_name = 'status';
  if v_default is null or v_default not like '%running%' then
    raise exception 'assertions: ai_runs.status default is %, expected a ''running'' default', v_default;
  end if;
  select pg_get_constraintdef(oid) into v_check
  from pg_constraint
  where conrelid = 'public.ai_runs'::regclass and contype = 'c'
    and pg_get_constraintdef(oid) like '%status%';
  if v_check is null or v_check not like '%running%' then
    raise exception 'assertions: ai_runs status CHECK does not admit ''running'': %', v_check;
  end if;
  select count(*) into v_count
  from information_schema.columns
  where table_schema = 'public' and table_name = 'ai_runs' and column_name = 'finished_at';
  if v_count <> 1 then
    raise exception 'assertions: ai_runs.finished_at is missing';
  end if;
  select count(*) into v_count
  from information_schema.columns
  where table_schema = 'public' and table_name = 'assertions'
    and column_name in ('left_kind', 'right_kind', 'relation', 'level')
    and is_nullable = 'NO';
  if v_count <> 4 then
    raise exception 'assertions: % of the 4 assertions kind/relation/level columns are NOT NULL, expected 4', v_count;
  end if;
end
$$;

select 'PASS: ai_runs starts ''running'' with finished_at present; assertions kind/relation/level are NOT NULL' as gate;

-- 10. tasks carries the plan §5 claim columns --------------------------------
-- status (text, NOT NULL, default 'pending') is the sweep's filter:
-- a NULL status satisfies no equality and the row would be invisible
-- to its only consumer (PR #63 review round 4 — asserted here both in
-- the catalog and with a live NULL-insert probe).
-- priority (integer, NOT NULL, default 0) is how "resolve the fast
-- sellers first" is said — the sweep claims ORDER BY priority.
-- locked_until (timestamptz, nullable) is the claim visibility timeout:
-- NULL while unclaimed, set when a worker claims the row.

do $$
declare
  v_type text;
  v_nullable text;
  v_default text;
  v_inserted boolean := false;
begin
  select data_type, is_nullable, column_default into v_type, v_nullable, v_default
  from information_schema.columns
  where table_schema = 'public' and table_name = 'tasks' and column_name = 'status';
  if v_type is null then
    raise exception 'assertions: tasks.status is missing (plan §5)';
  end if;
  if v_type <> 'text' or v_nullable <> 'NO' or v_default is null or v_default not like '%pending%' then
    raise exception 'assertions: tasks.status is % nullable=% default=%, expected text NOT NULL default ''pending''', v_type, v_nullable, v_default;
  end if;
  begin
    insert into public.tasks (kind, status) values ('gate_probe', null);
    v_inserted := true;
  exception when not_null_violation then
    v_inserted := false;
  end;
  if v_inserted then
    raise exception 'assertions: tasks insert with NULL status unexpectedly succeeded';
  end if;
  select data_type, is_nullable, column_default into v_type, v_nullable, v_default
  from information_schema.columns
  where table_schema = 'public' and table_name = 'tasks' and column_name = 'priority';
  if v_type is null then
    raise exception 'assertions: tasks.priority is missing (plan §5)';
  end if;
  if v_type <> 'integer' or v_nullable <> 'NO' or v_default is null or v_default not like '0%' then
    raise exception 'assertions: tasks.priority is % nullable=% default=%, expected integer NOT NULL default 0', v_type, v_nullable, v_default;
  end if;
  select data_type, is_nullable into v_type, v_nullable
  from information_schema.columns
  where table_schema = 'public' and table_name = 'tasks' and column_name = 'locked_until';
  if v_type is null then
    raise exception 'assertions: tasks.locked_until is missing (plan §5)';
  end if;
  if v_type <> 'timestamp with time zone' or v_nullable <> 'YES' then
    raise exception 'assertions: tasks.locked_until is % nullable=%, expected timestamptz (nullable)', v_type, v_nullable;
  end if;
end
$$;

select 'PASS: tasks has status (text, NOT NULL, default ''pending''; NULL insert rejected), priority (integer, NOT NULL, default 0) and locked_until (timestamptz, nullable) — plan §5' as gate;

-- 11. updated_at is trigger-maintained on all six tables that carry it --------
-- listing_facets, local_works, listing_links, tasks, works and
-- review_aspects each declare updated_at; D-R11 maintains the column
-- with a BEFORE UPDATE trigger calling the shared
-- public.set_updated_at() (defined in 20261111130100), so no writer
-- has to remember it. The behavioural proof (an UPDATE actually
-- advances updated_at) lives in fixture_assertions.sql §8; this
-- section asserts the wiring exists on every one of the six.

do $$
declare
  t text;
begin
  if not exists (
    select 1 from pg_proc
    where pronamespace = 'public'::regnamespace and proname = 'set_updated_at'
  ) then
    raise exception 'assertions: function public.set_updated_at() is missing (D-R11)';
  end if;
  foreach t in array array[
    'listing_facets', 'local_works', 'listing_links', 'tasks', 'works', 'review_aspects'
  ] loop
    if not exists (
      select 1
      from pg_trigger tg
      join pg_class c on c.oid = tg.tgrelid
      join pg_proc p on p.oid = tg.tgfoid
      where c.relname = t
        and c.relnamespace = 'public'::regnamespace
        and p.proname = 'set_updated_at'
        and not tg.tgisinternal
    ) then
      raise exception 'assertions: table % has no set_updated_at trigger (D-R11)', t;
    end if;
  end loop;
end
$$;

select 'PASS: set_updated_at() exists and a trigger calls it on all six updated_at tables (listing_facets, local_works, listing_links, tasks, works, review_aspects)' as gate;

-- 12. PR 5 (Step 6): F6 index, fitted model, shared bands, listing assertions --
-- idx_tasks_status_priority exists (F6); the fitted model version
-- 'pathb-fs-round2' is present with a NULL upper threshold
-- (propose-only is data); public.pathb_bands exists (the shared
-- comparison implementation, in-DB); assertions accept 'listing' as
-- a kind (the review band's write path) — proven with a live insert
-- that is deleted again inside this same gate run.

do $$
declare
  v_thresholds jsonb;
begin
  if not exists (
    select 1 from pg_indexes
    where schemaname = 'public' and indexname = 'idx_tasks_status_priority'
  ) then
    raise exception 'assertions: idx_tasks_status_priority is missing (F6, PR 5)';
  end if;
  select thresholds into v_thresholds
  from public.model_versions where name = 'pathb-fs-round2';
  if v_thresholds is null then
    raise exception 'assertions: model version pathb-fs-round2 is missing (PR 5)';
  end if;
  if v_thresholds -> 'upper' <> 'null'::jsonb then
    raise exception 'assertions: pathb-fs-round2 upper threshold is %, expected JSON null (propose-only)', v_thresholds -> 'upper';
  end if;
  if not exists (
    select 1 from pg_proc
    where pronamespace = 'public'::regnamespace and proname = 'pathb_bands'
  ) then
    raise exception 'assertions: function public.pathb_bands() is missing (PR 5 shared comparison)';
  end if;
  insert into public.assertions
    (left_kind, left_id, right_kind, right_id, relation, level, asserted_by)
  values ('listing', 1, 'ref_work', 1, 'same', 'work', 'schema-gate-probe');
  delete from public.assertions where asserted_by = 'schema-gate-probe';
end
$$;

select 'PASS: PR 5 — F6 index exists; pathb-fs-round2 present with upper threshold NULL (propose-only); public.pathb_bands exists; assertions accept the listing kind' as gate;

-- 13. PR 6 (Step 7): born-identified creations --------------------------------
-- creations + creation_members exist with RLS on (§3.8); creations
-- carries its derivation as jsonb; identity_events gained creation_id
-- and admits the creation_create / creation_edit event types —
-- proven with a live insert that is deleted again inside this same
-- gate run. (The behavioural proof — derivation snapshots, edit
-- receipts, the reversibility rollup — lives in
-- scripts/work-pages/gate.py.)

do $$
begin
  if not exists (
    select 1 from pg_tables
    where schemaname = 'public' and tablename = 'creations'
  ) then
    raise exception 'assertions: missing public table creations (PR 6)';
  end if;
  if not exists (
    select 1 from pg_tables
    where schemaname = 'public' and tablename = 'creation_members'
  ) then
    raise exception 'assertions: missing public table creation_members (PR 6)';
  end if;
  if not exists (
    select 1 from pg_class
    where relnamespace = 'public'::regnamespace
      and relname in ('creations', 'creation_members')
      and relrowsecurity
    having count(*) = 2
  ) then
    raise exception 'assertions: row level security is not enabled on the PR 6 creations tables';
  end if;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'creations'
      and column_name = 'derivation' and data_type = 'jsonb'
  ) then
    raise exception 'assertions: creations.derivation jsonb column is missing (PR 6)';
  end if;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'identity_events'
      and column_name = 'creation_id'
  ) then
    raise exception 'assertions: identity_events.creation_id column is missing (PR 6)';
  end if;
  insert into public.identity_events (event_type, actor)
  values ('creation_create', 'schema-gate-probe');
  delete from public.identity_events where actor = 'schema-gate-probe';
end
$$;

select 'PASS: PR 6 — creations + creation_members exist with RLS; creations.derivation is jsonb; identity_events has creation_id and admits creation_create' as gate;
