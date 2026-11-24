-- 20261111130600_p4_pr5_pathb_online.sql
-- P4 Step 6 (PR 5): Path B online + review band platform.
-- Implements P4-BOOKS-FINAL-PLAN.md §3.2 (one comparison implementation
-- for fit and serve), §3.6 (evidence / assertions / receipts), §5 (task
-- table + claim loop; NO Cloudflare Queue objects, per decision D2),
-- §9 Step 6, §12 decision 6 (second opinion stays OFF), §15 PR 5.
-- Carry-ins from PHASE-1-3-SUMMARY §7: F5 (claim guard lives in the
-- Worker claim loop, mirroring ai_runs.finishRun), F6 ((status,
-- priority) index, measured in this PR — see docs/PR5-BUILD-LOG.md).
--
-- PROPOSE-ONLY: the fitted model version inserted below carries the
-- PR 4 round-2 thresholds verbatim from
-- scripts/catalogue/PATHB.md / the fitting artefact
-- (out/pathb_results.json): upper threshold is NULL. There is no
-- auto-link threshold in this system; no code path may invent one.

-- ---------------------------------------------------------------------------
-- 1. The ONE shared SQL comparison implementation, installed in the DB.
-- The function bodies below are the bodies of
-- scripts/catalogue/pathb_compare.sql (the fitting implementation),
-- moved into the public schema with qualified names. Fit (scratch
-- Postgres, pathb.py loads that file) and serve (this migration) run
-- the same band logic; a change to one MUST be mirrored in the other
-- and is caught by worker tests that pin the band thresholds.
-- ---------------------------------------------------------------------------

create or replace function public.pathb_title_band(trgm double precision,
                                            emb double precision)
returns text
language sql immutable as $$
    select case
        when trgm is null and emb is null then 'missing'
        else (array['none', 'low', 'mid', 'high'])[
            greatest(
                case when trgm is null then 0
                     when trgm >= 0.85 then 4
                     when trgm >= 0.65 then 3
                     when trgm >= 0.40 then 2
                     else 1 end,
                case when emb is null then 0
                     when emb >= 0.88 then 4
                     when emb >= 0.78 then 3
                     when emb >= 0.65 then 2
                     else 1 end
            )]
    end
$$;

create or replace function public.pathb_bands(
    id_state text,
    title_trgm double precision,
    title_emb double precision,
    author_verdict text,
    year_a integer,
    year_b integer,
    publisher_a text,
    publisher_b text,
    lang_relation text,
    pages_a integer,
    pages_b integer,
    part_a text,
    part_b text,
    companion_a boolean,
    companion_b boolean,
    abridged_a boolean,
    abridged_b boolean,
    stmt_a text,
    stmt_b text
)
returns table (
    identifier_band text,
    title_band text,
    author_band text,
    year_band text,
    publisher_band text,
    language_band text,
    pages_band text,
    work_veto text[],
    edition_veto text[]
)
language sql immutable as $$
    select
        coalesce(id_state, 'missing'),
        public.pathb_title_band(title_trgm, title_emb),
        coalesce(author_verdict, 'missing'),
        case
            when year_a is null or year_b is null then 'missing'
            when abs(year_a - year_b) <= 1 then 'exact'
            when abs(year_a - year_b) <= 3 then 'near'
            when abs(year_a - year_b) <= 10 then 'far'
            else 'distant'
        end,
        case
            when publisher_a is null or publisher_b is null
                 or publisher_a = '' or publisher_b = '' then 'missing'
            when publisher_a = publisher_b then 'agree'
            else 'disagree'
        end,
        coalesce(lang_relation, 'missing'),
        case
            when pages_a is null or pages_b is null
                 or pages_a <= 0 or pages_b <= 0 then 'missing'
            when least(pages_a, pages_b)::float
                 / greatest(pages_a, pages_b) >= 0.9 then 'exact'
            when least(pages_a, pages_b)::float
                 / greatest(pages_a, pages_b) >= 0.75 then 'near'
            else 'far'
        end,
        array_remove(array[
            case when companion_a is distinct from companion_b
                 then 'companion_vs_parent' end,
            case when abridged_a is distinct from abridged_b
                 then 'abridgement_mismatch' end,
            case when author_verdict = 'conflict'
                 then 'author_conflict' end
        ], null),
        array_remove(array[
            case when part_a is not null and part_b is not null
                 and part_a <> 'marker' and part_b <> 'marker'
                 and part_a <> part_b
                 then 'part_conflict' end,
            case when lang_relation = 'disjoint'
                 then 'language_disjoint' end,
            case when stmt_a is not null and stmt_b is not null
                 and stmt_a <> stmt_b
                 then 'edition_statement_conflict' end
        ], null)
$$;

-- ---------------------------------------------------------------------------
-- 2. The fitted model version (PR 4 round 2, propose-only verdict).
-- Weights/thresholds copied verbatim from the fitting artefact; the
-- upper threshold is JSON null — propose-only is data, not a comment.
-- ---------------------------------------------------------------------------

insert into public.model_versions (name, weights, thresholds, comparison_defs, benchmark_results)
values (
  'pathb-fs-round2',
  '{"identifier":{"agree":-14.609532276366123,"disjoint":-28.49150654883534,"missing":0.6836727862557245},"title":{"high":8.406707897731057,"low":5.463856005300581,"mid":8.10763388889543,"missing":-14.609460148826816,"none":-0.15947636972826265},"author":{"agree":5.722780226389395,"alias":-0.5794264855288406,"conflict":-0.07887175222061163,"missing":-0.32510690007499404,"partial":-1.680678271336417},"year":{"distant":0.08760036561752142,"exact":0.5161545632326301,"far":-0.289496819766097,"missing":-0.6220280885173729,"near":-0.19999483852828012},"publisher":{"agree":1.317535701503122,"disagree":-0.07753804805690155,"missing":-0.3238920915889355},"language":{"disjoint":-1.4918402734113483,"missing":0.09079264619160785,"overlap":-0.5048035986739255,"same":0.31471624183848995},"pages":{"exact":0.7397457589082225,"far":0.2735305159396237,"missing":-0.12537621991939318,"near":0.38615901747488424}}'::jsonb,
  '{"upper":null,"lower":-27.758710914982476}'::jsonb,
  '{"source":"scripts/catalogue/pathb_compare.sql","serving_function":"public.pathb_bands"}'::jsonb,
  '{"verdict":"propose-only","candidate_recall":1.0,"auto_links":0,"b_open_false_link_rate":0.0,"band_share":1.0,"round":"round2"}'::jsonb
)
on conflict (name) do nothing;

-- ---------------------------------------------------------------------------
-- 3. F6 — the (status, priority) claim index (audit C-c). The existing
-- idx_tasks_status_run_after predates the priority column; the claim
-- loop orders by priority within status, so the index must too.
-- Measured before/after in this PR (docs/PR5-BUILD-LOG.md).
-- ---------------------------------------------------------------------------

create index idx_tasks_status_priority on public.tasks(status, priority desc, run_after);

-- The review band reads proposed evidence per listing, newest first.
create index idx_evidence_listing_outcome on public.evidence(listing_id, outcome, created_at desc);

-- ---------------------------------------------------------------------------
-- 4. Assertions learn to name a listing. PR 2's kinds
-- (ref_work / ref_edition / local_work) cannot express the review
-- band's core statement — "THIS listing is / is not THIS work" — and
-- §3.6 assertions are the only write path the band is allowed to use.
-- 'listing' names public.books(id) as a plain bigint, exactly like the
-- existing kinds name their tables (no FK, so assertions survive the
-- listing, mirroring identity_events' no-FK listing_id, D-R6).
-- ---------------------------------------------------------------------------

alter table public.assertions drop constraint if exists assertions_left_kind_check;
alter table public.assertions drop constraint if exists assertions_right_kind_check;
alter table public.assertions
  add constraint assertions_left_kind_check
  check (left_kind in ('ref_work', 'ref_edition', 'local_work', 'listing'));
alter table public.assertions
  add constraint assertions_right_kind_check
  check (right_kind in ('ref_work', 'ref_edition', 'local_work', 'listing'));
