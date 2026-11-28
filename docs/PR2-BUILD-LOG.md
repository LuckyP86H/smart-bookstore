# PR 2 build log — smart-bookstore P4 Step 2 (thin platform + schema)

**Status: merged** into `feat/worker-native-route-b` as PR #63, merge `2555ff8`, 2026-11-15.

Branch: `feat/p4-pr2-schema-platform` off `feat/worker-native-route-b`
@ `5d0e5eab92c01d9b20e89093a5b7c0bb823c05cb` (verified before branching).
Baseline in this tree before any change: `npm test` = **123/123** (2026-11-11).
Governing spec: `P4-BOOKS-FINAL-PLAN.md` §2, §3.6, §6, §9 Step 2, §12, §15 PR 2.

## Decisions (delegated judgment; plan-level scope untouched)

- **D-R1 — `ai_runs` is a CREATE, not an ALTER.** The plan calls Step 2's
  ai_runs work an "upgrade" (D6), but no `ai_runs` table exists anywhere in
  this repo (grep over ts/sql/go/py: only BASELINES.md mentions it). PR 2
  creates it directly in the upgraded shape (§3.6: `parent_run_id`, full
  input/output). Flagged as plan-vs-repo discrepancy in the PR report.
- **D-R2 — The "384-dim assertion" is the column type.** In this codebase the
  dimension assertion is `books.embedding extensions.vector(384)` itself
  (plus its HNSW index). PR 2 replaces it with `vector(1024)`; the gate
  proves a 384-dim insert now fails loud and a 1024-dim insert succeeds.
  The Python ai-service (`settings.py` EMBEDDING_DIM=384) and the Go backend
  (`database.go` ALTER … vector(384)) still say 384 — they are the container
  stack that stays until P5 (decision 12) and the Go parity surface frozen
  at P3 (§12 item 8), so PR 2 does not touch them. Flagged in the report.
  **Correction (2026-11-13, PR #63 review round 1; confirmed round 2,
  2026-11-14): this decision was reversed before merge.** The 384→1024
  switch is DEFERRED to P5, when the Python ai-service retires: migration
  20261111130400 no longer touches `books.embedding`, which stays
  `vector(384)`, and the gate now proves the opposite of the sentence
  above — a 384-dim insert SUCCEEDS and a 1024-dim insert fails with
  pgvector's dimension error. The live ai-service contract (384 in,
  384 out) is the reason: switching the column under it would have
  broken semantic search the moment the migration was applied. The
  Python/Go 384 references above are therefore not stale leftovers;
  they are the contract the deferral protects.
- **D-R3 — Scratch Postgres = local apt PostgreSQL 16 + pgvector**, one
  instance, shut down after the gate. No Docker exists in the VM; the repo's
  vitest suite is stub-based and never opens a DB, so the gate harness is
  bash + psql under `scripts/schema/`. If the distro pgvector is < 0.7
  (no `halfvec`), build pgvector 0.8.x from source against the distro
  server-dev headers. (Outcome recorded below.)
- **D-R4 — Supabase scaffolding for rehearsal.** Vanilla Postgres lacks
  three things Supabase pre-provides and the existing migrations assume:
  the `extensions` schema (migration 1 does `create extension … with
  schema extensions`), `public.rls_auto_enable()` (migrations 2–3
  revoke execute on it), and the `anon` / `authenticated` roles (the
  same revoke statements name them). The harness creates all three as
  *environment scaffolding* before applying any repo migration, and
  says so in its output. This replicates Supabase, it is not part of
  any migration file.
  (Correction 2026-11-15, review round 3: this paragraph originally
  counted two. The roles were always created by `scaffolding.sql` and
  disclosed in the Child A section below; only the count here was off.)
- **D-R5 — Migration tracking mirrors Supabase.** The harness keeps a
  `p4_gate.applied_migrations` table and applies each file exactly once;
  a second harness run is a no-op (that is the idempotency the repo's
  forward-only, no-down-file convention supports — there are no down
  migrations anywhere in this repo to test).
- **D-R6 — FK delete behaviour.** Derived-from-listing rows
  (`listing_facets`, `listing_links`) are `ON DELETE CASCADE` — facets and
  links are rebuildable derivations, and `RemoveBook` (P3 parity) must keep
  working on listings that have them. `evidence` also cascades: a rejected
  pair whose listing is deleted is moot, and blocking P3 deletes would
  break parity; "kept forever" (§3.6) governs live listings. `tasks` use
  `ON DELETE SET NULL` (a sweep row may outlive its listing; the payload
  carries the context). `identity_events` is an append-only receipt log:
  `listing_id` is a plain nullable column, no FK, so receipts survive.
  Assertions never reference listings (work/edition-level stable ids only,
  §3.6), so they never conflict with listing deletion.
- **D-R7 — `isbn_index` is slice-scoped and snapshot-carrying.** PR 1
  measured 34,612,211 distinct ISBN-13s in the full map; §4.2 step 3 keeps
  the full map off-database, so the loadable index covers the slice's
  editions (~20k) plus headroom, keyed by `(snapshot_id, isbn13)`. An
  ISBN-13 can name more than one edition record (PR 1: 37.17M map rows vs
  34.61M distinct), so the index is not unique on isbn13 alone.
- **D-R8 — `pg_trgm` joins `vector` in the `extensions` schema**, qualified
  the same way migration 1 qualifies `extensions.vector_cosine_ops`
  (`extensions.gin_trgm_ops`). §4.3 puts a trigram index on the reference
  records; §3.7's `show_trgm` probe is part of the gate.
- **D-R9 — `is_synthetic` on `books` and on `stores`.** §4.4's rule is
  about listings; fixture stores are equally synthetic, and the Step 3 UI
  disclosure reads listings through their store. Both flags
  `boolean not null default false`.
- **D-R10 — Model id is config (§6).** `EMBEDDING_MODEL` becomes a
  wrangler var (`@cf/baai/bge-m3`); `worker/src/ai/embeddings.ts` reads it
  from env and validates the returned dimension against 1024, throwing
  loud on mismatch. The `AI` binding is added to wrangler.jsonc; the
  container declarations are NOT touched (decision 12).
- **D-R11 — `updated_at` is maintained by a shared trigger, not by
  writers (2026-11-15, review round 4).** Six tables declare
  `updated_at` (`listing_facets`, `local_works`, `listing_links`,
  `tasks`, `works`, `review_aspects`) and nothing wrote it — the
  column would have silently equalled `created_at` forever. Options
  were a trigger or dropping the column; the trigger wins: the
  schema's intent is evident (six tables independently declare the
  column), and every future consumer will expect it to move. One
  shared function, `public.set_updated_at()`, is defined in
  20261111130100 (the first migration that needs it); each migration
  adds the triggers for its own tables. The gate proves the wiring
  (assertions.sql §11, all six) and the behaviour
  (fixture_assertions.sql §8: an UPDATE advances `updated_at` past
  `created_at` on probe rows).
- **D-R12 — `evidence.outcome` is NOT NULL (2026-11-15, review
  round 4).** Found by the round-4 sweep of nullable state columns,
  applying the same criterion as the review's `tasks.status` item: a
  column whose NULL makes the row invisible to its consumer. The
  derivation reads filter evidence by outcome (`auto_linked` drives
  links, `rejected` is the negative lineage), so a NULL-outcome row
  would be invisible to both. Every producer writes the outcome
  atomically with the bands (fixtures, the §4 gate probe, PR 3's
  typed `insertEvidence`), so the constraint is free while the
  migration is unapplied. The same sweep cleared the other two
  nullable state columns deliberately: `listing_links.status` is
  read as an attribute of a row looked up by `listing_id` (unique),
  and `identity_events.event_type` belongs to an append-only log
  whose rows are enumerated, not filtered — a NULL there loses an
  attribute, it does not hide the row.

## Schema contract (what the migration files must implement)

All new tables in `public`, `bigint generated always as identity` PKs,
`enable row level security` with no policies (repo convention — the app
connects as owner and bypasses RLS). Timestamps `timestamptz not null
default now()` unless noted. Reference rows carry `source text not null
default 'openlibrary'`, `source_key text not null`, `snapshot_id text not
null`, unique `(source, source_key, snapshot_id)`.

Migration files (forward-only, repo naming convention, ordered):

1. `20261111130000_p4_reference_catalogue.sql`
   - `create extension if not exists pg_trgm with schema extensions;`
   - `ref_works`: title text not null, title_key text, first_publish_year
     int, subjects text[] not null default '{}', embedding
     extensions.halfvec(1024), embedding_model/recipe/text_hash text,
     embedded_at timestamptz. Indexes: gin (title_key
     extensions.gin_trgm_ops); hnsw (embedding
     extensions.halfvec_cosine_ops).
   - `ref_editions`: work_ref_id bigint → ref_works (nullable — PR 1 found
     7 edition→work keys with no works row), isbn13 char(13), title text
     not null, title_key text, publisher text, publish_year int, language
     text, page_count int. Index: (isbn13); gin title_key trgm.
   - `ref_authors`: name text not null, name_key text, pinyin_key text,
     birth_year int, death_year int.
   - `ref_author_aliases`: author_ref_id → ref_authors cascade, alias text
     not null, alias_key text, script text, source text not null default
     'wikidata'; unique (author_ref_id, alias_key, source).
   - `isbn_index`: isbn13 char(13) not null, edition_ref_id → ref_editions
     cascade, snapshot_id text not null; unique (snapshot_id, isbn13,
     edition_ref_id); index (isbn13).
2. `20261111130100_p4_listing_facets.sql`
   - `books`: add `categories text[] not null default '{}'`,
     `is_synthetic boolean not null default false`.
   - `stores`: add `is_synthetic boolean not null default false`.
   - `listing_facets`: listing_id → books cascade, PK (listing_id);
     isbn13 char(13); title_key text; author_keys text[] not null default
     '{}'; part text; edition_statement text; format text;
     companion_marker boolean not null default false; language
     varchar(50); unified_book_number text (§3.1 witness identifier);
     updated_at.
     (Round 4 addition, 2026-11-15: this file also defines the shared
     `public.set_updated_at()` trigger function (D-R11) and the
     `listing_facets` trigger; every later file adds its own tables'
     triggers against that one function.)
3. `20261111130200_p4_identity_store.sql`
   - `model_versions`: name text unique not null, weights jsonb,
     thresholds jsonb, comparison_defs jsonb, benchmark_results jsonb.
   - `evidence`: listing_id → books cascade; candidate columns
     candidate_edition_id → ref_editions, candidate_work_id → ref_works,
     candidate_local_work_id → local_works (defined below — order the
     file so local_works comes first or add FK after), candidate_listing_id
     → books; CHECK exactly one candidate column non-null; bands jsonb not
     null; weights jsonb; total_score numeric; model_version_id →
     model_versions; outcome text CHECK in
     ('auto_linked','proposed','rejected'); created_at.
     (Correction 2026-11-15, review round 4: `outcome` is also
     `not null` in the shipped migration — D-R12, the audit-found
     sibling of the `tasks.status` fix below.)
   - `assertions`: left_kind/right_kind text not null CHECK in
     ('ref_work','ref_edition','local_work'), left_id/right_id bigint not
     null, relation text not null CHECK in ('same','not_same'), level
     text not null CHECK in ('work','edition'), asserted_by text not
     null, reason text, created_at. Index on (left_kind, left_id,
     right_kind, right_id).
     (Correction 2026-11-15, review round 3: the four kind/relation/
     level columns were always NOT NULL in the shipped migration —
     assertions.sql §9 asserts it, and this round re-confirmed it with
     live NULL-insert probes against the gate DB, all rejected. Only
     this contract line omitted the NOT NULLs.)
   - `local_works`: title text, created_from text not null default
     'residue', variant_of_ref_work_id → ref_works (the §3.3 abridgement
     variant-under-same-reference-work mechanism).
   - `listing_links`: listing_id → books cascade, unique (listing_id);
     edition_ref_id → ref_editions, work_ref_id → ref_works,
     local_work_id → local_works; CHECK exactly one target shape:
     local alone, edition+work, or work alone; status text CHECK in
     ('automatic','confirmed','proposed'); derivation_run_id → ai_runs
     (added by FK in the ai_platform migration, since ai_runs is created
     there — or create ai_runs first in file order; see file 5 note);
     created_at/updated_at.
   - `identity_events`: listing_id bigint (no FK, D-R6), local_work_id →
     local_works (nullable, set null), event_type text CHECK in
     ('link','unlink','relink','group_merge','group_split'), from_state
     jsonb, to_state jsonb, evidence_ids bigint[] not null default '{}',
     manifest jsonb, model_version_id → model_versions, actor text not
     null, created_at.
   - `tasks`: kind text not null, listing_id → books set null, payload
     jsonb not null default '{}', status text CHECK in
     ('pending','claimed','done','failed','dead') default 'pending',
     attempts int not null default 0, claimed_by text, claimed_at
     timestamptz, run_after timestamptz not null default now(),
     last_error text, created_at/updated_at. Index (status, run_after).
     NO Queue objects anywhere — this table is the Act 1 job mechanism.
     **Correction (2026-11-14, review round 2): two plan §5 columns were
     missing from this contract and from the migration** — `priority
     integer not null default 0` (the sweep claims `ORDER BY priority`)
     and `locked_until timestamptz` (the claim visibility timeout).
     Both are now in migration 20261111130200, with gate assertions.
     The migration also gained a comment clarifying the status
     vocabulary: 'failed' is the terminal state (§5's dead-letter);
     'dead' stays in the CHECK but no producer writes it.
     **Correction (2026-11-15, review round 4): `status` is now also
     `not null`** in the shipped migration — a NULL-status task
     satisfies no equality, so the sweep (`WHERE status = 'pending'`)
     would never see the row. assertions.sql §10 asserts the
     nullability/default in the catalog and proves it with a live
     NULL-insert probe. This file's three `updated_at` tables
     (`local_works`, `listing_links`, `tasks`) also gained their
     D-R11 triggers here.
4. `20261111130300_p4_works_projection.sql`
   - `works`: work_ref_id → ref_works unique nullable, local_work_id →
     local_works unique nullable, CHECK exactly one non-null; title text
     not null, author_display text, categories text[] not null default
     '{}', summary_en text, summary_zh text, created_at/updated_at.
     (Rollups are computed at read time per §3.6 — not stored.)
     (Round 4 addition, 2026-11-15: the `works` D-R11
     `set_updated_at` trigger is added in this file.)
5. `20261111130400_p4_ai_platform.sql`
   - `prompts`: key text not null, version int not null, body text not
     null, description text, created_at; unique (key, version).
   - `ai_runs`: parent_run_id → ai_runs, kind text not null, provider
     text, model text, prompt_id → prompts, prompt_version int, input
     jsonb, output jsonb, input_tokens int, output_tokens int, neurons
     numeric, status text not null default 'ok' CHECK in ('ok','error'),
     error text, listing_id → books set null, created_at. Comment in SQL:
     payload retention is a job (prune payloads after 90 days, §4.3), not
     a schema property. (D6: this table is the only observability record —
     no Langfuse columns, no dual-write hooks.)
     **Correction (2026-11-13, review round 1): the shipped status shape
     is a lifecycle, not the two-state contract above** — status defaults
     to `'running'`, the CHECK admits `('running','ok','error')`, and a
     `finished_at timestamptz` column records completion, so a crashed
     run reads as unfinished instead of 'ok'. `runs.ts` stamps
     `finished_at` in `finishRun`, which refuses to finish a run that is
     not still 'running'.
   - FK from file 3: `alter table listing_links add constraint …
     foreign key (derivation_run_id) references ai_runs(id) on delete
     set null` (column itself declared in file 3 without the FK).
   - `books` embedding switch: drop index `idx_books_embedding`; alter
     column `embedding` type `extensions.vector(1024)`; add provenance
     columns embedding_model/recipe/text_hash text, embedded_at
     timestamptz; recreate `idx_books_embedding` hnsw
     (embedding extensions.vector_cosine_ops).
     **Correction (2026-11-13, review round 1): NOT shipped.** The whole
     switch — type change, provenance columns, HNSW rebuild — is deferred
     to P5 (see the D-R2 correction above). Migration 20261111130400 as
     merged-bound creates only `prompts`, `ai_runs`, `review_aspects`
     (+ view) and the deferred listing_links FK; the gate asserts
     `books.embedding` stays at dimension 384 and that the provenance
     columns are ABSENT from books (they exist only on `ref_works`,
     from file 1, where they were always planned).
   - `review_aspects`: review_id → reviews cascade, unique (review_id);
     aspects jsonb; status text not null default 'pending' CHECK in
     ('pending','extracted','failed'); model text; created_at/updated_at.
     Plus view `review_aspects_queue` joining reviews + books (the Act 3
     extraction job's input — substrate only, D5: NO job in this PR).
     (Round 4 addition, 2026-11-15: the `review_aspects` D-R11
     `set_updated_at` trigger is added in this file.)

## Worker contract (`worker/src/ai/`)

- `embeddings.ts`: `embedTexts(env, texts)` → reads model id from
  `env.EMBEDDING_MODEL` (falls back to throwing if unset — config, not
  code, per §6/D-R10); calls `env.AI.run(model, { text: texts })`;
  validates every returned vector has length 1024, throws loud otherwise;
  returns `{ model, vectors }`.
- `runs.ts`: `startRun(db, {kind, provider, model, promptId?,
  promptVersion?, parentRunId?, listingId?, input?})` → inserts an
  ai_runs row, returns its id; `finishRun(db, id, {output?, inputTokens?,
  outputTokens?, neurons?, status?, error?})` → updates it. Uses the
  `Db`/`QueryRunner` shape from `worker/src/db/client.ts` so it is
  stub-testable like queries.ts.
- `prompts.ts`: `loadPrompt(db, key)` → latest version row from
  `prompts`; throws loud when the key is absent (a missing prompt is a
  programming error, never a silent empty string).
- `env.ts`: add `AI: Ai;` and `EMBEDDING_MODEL?: string;`.
  wrangler.jsonc: add `"ai": { "binding": "AI" }` and var
  `"EMBEDDING_MODEL": "@cf/baai/bge-m3"`. Containers untouched.
- Unit tests in the repo's vitest style for all three modules (stub
  runner / stub AI), including the 384-length rejection case.

## Gate (executed by the coordinator after integration)

1. Fresh DB: scaffolding (D-R4) → all 8 migrations (3 existing + 5 new)
   in filename order → gate assertions SQL.
2. Live-equivalent DB: scaffolding → the 3 existing migrations (= the
   live schema; live tables hold 0 rows, owner recheck 2026-11-10, so
   schema-equivalence is the honest rehearsal) → the 5 new migrations →
   fixtures → assertions, including: Path A control join resolves;
   1024-dim insert succeeds; **384-dim insert fails** (script asserts
   the failure).
   **Correction (2026-11-13, review round 1): reversed with the
   deferral** — the shipped dimension test proves a 384-dim insert
   succeeds and a 1024-dim insert fails, and the harness grew to 8
   steps (it also captures the vitest run to npm-test.log and records
   each migration apply's exit code separately).
3. Harness re-run is a no-op (D-R5).
4. `npm test` (full suite) + `npm run typecheck` green; new total
   reported against the 123 baseline.

## Run record

- **Scratch Postgres (D-R3 outcome).** Distro candidate for
  `postgresql-16-pgvector` is **0.6.0** — no `halfvec` (needs ≥ 0.7), so
  per D-R3's fallback, pgvector **v0.8.0 was built from source** against
  `postgresql-server-dev-16` (16.15) and `make install`ed. Scratch cluster
  in `/tmp/pg2-scratch` (the workspace mount refuses chown, so the
  throwaway cluster lives outside `~/workspace`; the gate logs still land
  in the data dir), unix socket `/tmp/pg2-scratch/run`, port 54329,
  locale C.utf8 (vs Supabase's en_US.UTF-8 — pg_trgm probe results are
  read with that caveat, §3.7). `create extension vector` → 0.8.0;
  `'[1,2,3]'::halfvec(3)` works. This also matches the live DB's pgvector
  major line (0.8.x; Supabase reports 0.8.2 per plan §4.3).
- **Child B (Worker) complete:** `worker/src/ai/{embeddings,runs,prompts}.ts`
  + 12 tests (full suite sanity 135/135, typecheck green); `env.ts` gained
  `AI` + `EMBEDDING_MODEL`; wrangler.jsonc gained the `ai` binding + var,
  containers verified untouched.
  (Correction 2026-11-15, review round 3: as-built counts. Round 1's
  lifecycle / pass-through tests brought the ai/ total to 17 and the
  full suite to 140/140 — see the Child B section's corrected per-file
  counts below; re-verified by running vitest at the round-3 head.)
- **Child A (SQL) complete:** 5 migrations (17 new tables), harness +
  fixtures + assertions under `scripts/schema/`. Its flagged catch: the
  contract said "13 new tables" in one sentence but listed 17 — the 17
  govern. Its D-R4 extension: scaffolding also creates the `anon` /
  `authenticated` roles (migrations 2–3 revoke from them; vanilla PG
  lacks them) — same Supabase-replication category, accepted.
- **GATE — PASS (coordinator-run, twice).** `run_gate.sh` against the
  scratch cluster: 7/7 steps, 24 individual PASS lines per run, and a
  second cold invocation reproduced 7/7 with the apply step a no-op
  (D-R5). Highlights: all 17 tables + RLS on both DBs; `books.embedding`
  atttypmod = 1024; Path A control join resolves store A's Effective
  Java → Effective Java work; the lying-ISBN fixture joins to the
  Effective Java edition (mismatch is the data, as designed); evidence
  and listing_links CHECKs reject bad inserts inside DO blocks; the
  `resolve_path_b` task is claimable; **384-dim insert fails with
  `ERROR: expected 1024 dimensions, not 384`, 1024-dim insert
  succeeds.**
  **Correction (2026-11-13, review round 1; extended 2026-11-14,
  round 2): the paragraph above is the pre-review run record and its
  dimension claims are reversed in the shipped branch.** After the
  deferral the gate is 8/8 steps; `books.embedding` atttypmod = 384;
  a 384-dim insert succeeds and a 1024-dim insert fails with pgvector's
  `expected 384 dimensions, not 1024`. Round 1 also changed the
  assertions self-pair fixture (see the Child A correction below) and
  the ai_runs lifecycle. Round 2 (2026-11-14) adds the plan §5
  `tasks.priority` / `tasks.locked_until` columns with gate assertions
  for both, and fail-loud fixture-lookup guards on the
  fixture_assertions.sql rejection probes (§4, §5, §7).
  **Round 3 addendum (2026-11-15): the individual PASS-line count is
  29** — assertions.sql's 10 PASS lines × 2 DBs + fixture_assertions'
  7 + the dimension test's 2; the "24 PASS lines" in the paragraph
  above is the pre-review count. Re-running the gate into the same log
  directory exposed a reporting wart: `dimensions.log` was appended
  to, so a second run double-counted the dimension lines (31).
  `run_gate.sh` now truncates that log per run, and a cold re-run
  reports the same 29 (verified this round, from scratch and cold).
  **Round 4 addendum (2026-11-15): the individual PASS-line count is
  now 33** — assertions.sql grew §11 (the D-R11 trigger wiring), so
  11 × 2 DBs, and fixture_assertions grew §8 (the `updated_at`
  behaviour proof) and §9 (the `works` exactly-one-source rejection
  probe), so 9, plus the dimension test's 2. Round 4 also closed the
  append-mode wart for the remaining logs: `gate.log`,
  `fresh-setup.log`, `live-setup.log` and `noop-rerun.log` are
  truncated at the start of every run, so the log directory always
  holds exactly one run. Verified by running the gate twice into the
  same log directory: both runs report 8/8 steps and 33 PASS lines,
  and the second run's setup logs contain none of the first run's
  lines (zero `applying:` lines; the NO-OP prepare lines only) —
  which is also what keeps `make_gifs.py`'s first-match picks on the
  current run.
- **§3.7 probe, measured:** `extensions.show_trgm('红楼梦')` returns
  exactly **4 trigrams** — the plan's quantitative claim ("a 3-character
  title yields ~4 trigrams") confirmed on the rehearsal DB (locale
  C.utf8 caveat noted above).
- **Full suite (coordinator-run): `npm test` 135/135** (123 baseline +
  12 new ai/ tests), iteration-literal guard clean; `npm run typecheck`
  green. wrangler.jsonc diff is +9/−1 (ai binding + EMBEDDING_MODEL var
  + comments); containers/durable_objects/exports byte-identical.
  **Correction (2026-11-13, review round 1): the suite is now 140/140**
  — round 1 added 5 tests for the ai_runs lifecycle and the payload
  pass-through (and updated 2 tests that had encoded the old
  stringified-payload contract). Typecheck still green.
- **GIFs:** `scripts/schema/gifs/01…04` (0.09–0.24 MB), PIL-rendered
  from the real gate/test logs by `scripts/schema/make_gifs.py`,
  disclosure footer on every frame, linked from `scripts/schema/README.md`
  ("Watch it run (replays)"). Final frames visually QC'd (CJK renders via
  Noto Sans CJK).
  (Regenerated 2026-11-15, review round 3, from that day's gate run:
  the previous renderings were the round-1 run and showed 27 PASS
  lines / 9 assertion sections. `make_gifs.py` no longer hardcodes
  the assertions count — it reads it from the run's
  `assertions-fresh.log`. Regenerated again 2026-11-15, review
  round 4, from that round's run — 33 PASS lines / 11 assertion
  sections; the fraction's denominator is now read from
  `assertions.sql`'s own section count, so a partial run would
  render as a partial fraction instead of n/n.)
- **Round 3 (2026-11-15, PR #63 review): full claim audit of this
  log.** Every count in this log was re-verified by execution at head
  `a9d679a2`: vitest 140/140 (ai/ 17), typecheck green, gate from
  scratch 8/8 steps with 29 PASS lines, cold re-run identical. The
  round-2 mutated-fixture negative test is now a repo script
  (`scripts/schema/negative_test.sh`), so the guard proof is
  re-runnable: with the §4 lookups mutated, the guarded file fails
  loud (psql exit 3, guard message) and the guard-stripped variant
  exits 0 printing the false PASS line. Scratch environment rebuilt
  again after a VM restart (PostgreSQL 16.15, pgvector 0.8.0 built
  from source, cluster `/tmp/pg2-scratch` port 54329).
- **Round 4 (2026-11-15, PR #63 review): the four findings + two
  nits, fixed with the same audit discipline.** (1) The append-mode
  log wart is closed for all per-run logs, not just
  `dimensions.log` — see the Round 4 gate addendum above for the
  two-runs-one-log-directory proof. (2) `tasks.status` is NOT NULL
  (contract correction above; assertions.sql §10 now asserts it in
  the catalog and with a live NULL-insert probe). (3) `updated_at`
  is trigger-maintained on all six tables (D-R11; wiring asserted
  in assertions.sql §11, behaviour proven in
  fixture_assertions.sql §8). (4) The §6 claimable probe now
  applies the full §5 claim predicate — `locked_until` included —
  and pins both directions with probe rows (future-locked and
  future-dated tasks are NOT claimable; a past-locked one is). The
  audit sweep beyond the findings: `evidence.outcome` gained NOT
  NULL as the same-class sibling (D-R12); the `works`
  exactly-one-source CHECK gained its missing rejection probe
  (fixture_assertions.sql §9, closing finding F13);
  `make_gifs.py`'s fraction denominator now comes from
  `assertions.sql`'s section count; and `negative_test.sh`'s
  variant-A failure path now prints the captured output inline
  instead of referencing a path its own EXIT trap deletes
  (failure path exercised with a renamed guard message: exit 1,
  output dumped, no dangling path). Executed this round, at the
  round-4 head: gate from scratch 8/8 steps / 33 PASS lines, cold
  re-run into the same log directory 8/8 / 33, `negative_test.sh`
  PASS, vitest 140/140, typecheck green. Scratch environment
  rebuilt again after a VM restart (same recipe: PostgreSQL 16.15,
  pgvector 0.8.0 from source, `/tmp/pg2-scratch` port 54329).
- **Pre-merge nit pass (2026-11-15, after Lily's approval at
  `44156e2d`).** The two trivial follow-ups in her approval body plus
  her README suggestion, addressed before merge at the owner's
  request. (1) The §6 claimable comment no longer calls the predicate
  "the plan §5 claim WHERE clause": §5 gives the claim mechanism
  (pending rows claimed with FOR UPDATE SKIP LOCKED, in priority
  order, `locked_until` as the visibility timeout) but never writes
  the clause, so the comment now says the predicate is derived from
  those semantics. The round-4 entry above ("applies the full §5
  claim predicate") overstates the plan the same way and stands
  corrected by this note. (2) The §8 `updated_at` behaviour probe now
  exercises all six triggered tables, not two: `tasks` and
  `local_works` keep fresh probe rows, the other four reuse their
  fixture rows, and the update/check steps run as data-driven loops
  over (table, statement) pairs so the six cannot drift apart; §11's
  wiring assertions are unchanged. Proven to bite: on a pristine
  fixture DB with the `works` trigger dropped, the probe fails loud
  naming `works` — a table that previously rested on §11 alone.
  (3) `scripts/schema/README.md` gained an "At a glance" section
  (six pieces, one line each; her sketch corrected where it lumped
  `listing_facets` into the reference catalogue — it is the identity
  store's listing-side input, its own migration — and omitted
  `ref_editions` / `ref_authors`). Executed this pass: gate from
  scratch 8/8 steps / 33 PASS lines (the §8 extension still emits one
  PASS line, so the arithmetic is unchanged), cold re-run 8/8 / 33,
  `negative_test.sh` PASS, vitest 140/140, typecheck green; GIFs
  regenerated from this pass's fresh run. Scratch environment rebuilt
  again after a VM restart (PostgreSQL 16.15, pgvector 0.8.0 from
  source, `/tmp/pg2-scratch` port 54329).
- Scratch cluster shut down after the gate (D-R3).

## Child B — Worker half (`worker/src/ai/` + env/wrangler wiring)

Files produced:

- `worker/src/ai/embeddings.ts` — `embedTexts(env, texts)` per the Worker
  contract: model id read from `env.EMBEDDING_MODEL` (throws loud naming
  the missing config when unset/empty/whitespace), calls
  `env.AI.run(model, { text: texts })`, validates the `{ shape, data }`
  response (count === input count, every vector exactly
  `EMBEDDING_DIMENSIONS = 1024`, numeric components, `shape` cross-check
  when present), returns `{ model, vectors }`.
- `worker/src/ai/runs.ts` — `startRun(db, init)` (INSERT … `RETURNING id`,
  `$n` placeholders, input serialised to JSON) and `finishRun(db, id,
  outcome)` (UPDATE of output/input_tokens/output_tokens/neurons/status/
  error by id; status defaults `ok`, flips to `error` when an error is
  given without an explicit status). Column names match the SQL contract
  exactly.
  (Correction 2026-11-13, review round 1: `startRun` no longer
  serialises the input — payloads pass through as values, see the jsonb
  bullet below — and leaves status to the DB default `'running'`;
  `finishRun` also stamps `finished_at` and only updates a row still in
  'running', throwing otherwise. The 'ok'/'error' outcome semantics of
  finishRun are unchanged.)
- `worker/src/ai/prompts.ts` — `loadPrompt(db, key)`: highest-version row
  (`ORDER BY version DESC LIMIT 1`), throws loud naming the key when absent.
- Tests: `embeddings.test.ts` (4), `runs.test.ts` (10), `prompts.test.ts`
  (3) — repo stub style (stub Db capturing `(text, values)`, stub AI in
  the documented `{ shape, data }` shape), including the 384-length
  rejection, count-mismatch, and unset-`EMBEDDING_MODEL` cases.
- `worker/src/env.ts` — added `AI: Ai;` (Route B P4 comment) and
  `EMBEDDING_MODEL?: string;` among the plain settings; no other lines
  touched (the two unindented secret lines left exactly as they were).
- `wrangler.jsonc` — added `"ai": { "binding": "AI" }` and var
  `"EMBEDDING_MODEL": "@cf/baai/bge-m3"`; containers, durable_objects and
  exports sections untouched (verified by parse + diff).

Results: `npm run typecheck` green; `npx vitest run worker/src/ai` =
17/17; full `npm test` also run as a sanity check = 135/135 (123 baseline
+ 12 new), iteration-literal guard clean.
(Correction 2026-11-13, review round 1: full suite is 140/140 after the
ai_runs lifecycle + payload pass-through tests; see the Run record
correction above. Correction 2026-11-15, review round 3: the ai/ total
above originally read 12/12 and the per-file counts in the Tests line
read runs (6) / prompts (2) — those were the as-built Child B numbers;
round 1's added tests brought them to runs 10 / prompts 3 / ai/ 17,
verified by running vitest at the round-3 head.)

Judgment calls (with reasons):

- `embedTexts` accepts `Pick<Env, "AI" | "EMBEDDING_MODEL">` (exported as
  `EmbeddingEnv`), not the whole `Env` — the same stub-testability move
  as `Db`/`QueryRunner` in db/client.ts; a real `Env` satisfies it
  structurally.
- `finishRun` adds `RETURNING id` and throws when no row carries the id.
  The contract says only "updates it"; this mirrors queries.ts
  (`updateStock`/`deleteBook` fail loud on a missing row) so finishing a
  run that was never started cannot fail silently. Covered by a test.
- jsonb payloads (`input`/`output`) are passed through as values —
  postgres.js serialises them to jsonb itself; absent/null stores SQL
  NULL. A sanitiser keeps the JSONB contract total: BigInt → string,
  circular references → `"[Circular]"`, non-finite numbers → NULL.
  **Corrected 2026-11-14 (review round 2): this bullet originally said
  the payloads are `JSON.stringify`-serialised by runs.ts. That was the
  double-encoding bug PR 3's gate later caught in real rows (payloads
  landed as JSON strings, not objects); review round 1 (2026-11-13)
  removed the stringify and made payloads pass through as values.**
- Id-shaped fields (`promptId`, `parentRunId`, `listingId`) accept
  `number | bigint` (listing ids are bigint elsewhere in the codebase);
  `startRun` returns `number`, normalising postgres.js's
  number|string|bigint id.
- No cast was needed at the `Ai.run` call site: a runtime-string model
  routes TypeScript to `Ai.run`'s unknown-model overload, whose
  `Record<string, unknown>` result is then validated defensively as
  `unknown` — looser typing contained by validation, not by an `any`.
- One self-inflicted test bug found and fixed during the run: the stub
  helper's default parameter swallowed an explicit `undefined` model,
  masking the unset-config case; the helper now takes the model
  explicitly at every call site.

## Child A — SQL half (migrations + gate harness)

Files produced (branch `feat/p4-pr2-schema-platform`, uncommitted —
the coordinator runs the gate and commits):

Migrations in `supabase/migrations/`:
- `20261111130000_p4_reference_catalogue.sql` — pg_trgm extension;
  ref_works / ref_editions / ref_authors / ref_author_aliases /
  isbn_index, with the contracted indexes (gin trgm on title_key,
  hnsw halfvec_cosine on ref_works.embedding).
- `20261111130100_p4_listing_facets.sql` — books.categories +
  books.is_synthetic + stores.is_synthetic; listing_facets (PK =
  listing_id).
- `20261111130200_p4_identity_store.sql` — model_versions, local_works
  (created before its dependents), evidence (exactly-one-candidate
  CHECK), assertions, listing_links (one-target-shape CHECK,
  derivation_run_id declared without FK), identity_events, tasks.
- `20261111130300_p4_works_projection.sql` — works projection.
- `20261111130400_p4_ai_platform.sql` — prompts, ai_runs, the deferred
  listing_links.derivation_run_id FK, the books embedding switch to
  vector(1024) + 4 provenance columns, review_aspects +
  review_aspects_queue view.
  (Correction 2026-11-13, review round 1: the embedding switch and the
  4 books provenance columns are NOT in the shipped file — deferred to
  P5; see the D-R2 correction. The file creates prompts, ai_runs,
  review_aspects + the view, and the listing_links FK.)

Gate harness in `scripts/schema/`: `scaffolding.sql`,
`run_gate.sh` (executable), `fixtures.sql`, `assertions.sql`,
`fixture_assertions.sql`, `README.md` (with the
`## Watch it run (replays)` placeholder for the coordinator's GIFs).

Judgment calls beyond the contract, with reasons:
- **Table count is 17, not 13.** The task text said "all 13 new tables"
  but listed 17 names; assertions.sql asserts the 17 listed/created
  tables. Flagged, not silently redesigned.
- **Scaffolding also creates the `anon` / `authenticated` roles.**
  D-R4 names only the extensions schema and the rls_auto_enable()
  stub, but migrations 2–3 revoke execute from those roles, which do
  not exist on vanilla Postgres — the revokes would fail without
  them. Same D-R4 category: Supabase pre-provides them; clearly
  commented in scaffolding.sql.
- **Provenance column names** are `embedding_model`,
  `embedding_recipe`, `embedding_text_hash`, `embedded_at` on both
  books and ref_works (the contract's "embedding_model/recipe/
  text_hash" shorthand, expanded symmetrically; these are the "4
  provenance columns" assertions.sql checks on books).
  (Correction 2026-11-13, review round 1: the four columns exist only
  on ref_works. On books they were part of the deferred switch and
  were removed with it; assertions.sql now asserts their ABSENCE from
  books.)
- **All three fixture stores and all fixture listings are flagged
  is_synthetic.** The task phrase "one store flagged is_synthetic"
  was read against D-R9 ("fixture stores are equally synthetic"):
  flagging everything satisfies "at least one store flagged" and
  §4.4's disclosure rule.
- **The rejected evidence row is the lying listing's pair** (store B
  'Design Patterns' → Effective Java edition, isbn band exact,
  title/author mismatch, outcome 'rejected') — the "Effective Java
  listings" plural read as the two listings carrying that ISBN, and
  it is the negative-lineage case that matters.
- **The 'same'/'work' assertions fixture row pairs the Effective Java
  ref work with itself.** The fixture set contains exactly two
  distinct ref works, so no non-degenerate 'same' pair exists; the
  row exercises the assertion shape against real row ids and says so
  in fixtures.sql.
  (Correction 2026-11-13, review round 1: superseded. Round 1 added a
  self-pair CHECK to `assertions`, so the self-pairing fixture row
  would now be rejected by the schema it feeds. The fixture instead
  pairs the two distinct ref works as 'not_same', and
  fixture_assertions.sql §7 probes that a true self-pair insert is
  rejected.)
- **ISBN-10 → ISBN-13 facet conversion computed and verified:**
  '080442957x' → 9780804429573 (978 + first 9 digits + recomputed
  check digit 3). Both contracted ISBN-13s verified checksum-valid.
- **Harness DB lifecycle vs D-R5:** DB names are fixed
  (`sb_p4_fresh` / `sb_p4_live`) so a re-run can find the tracked
  state. A complete DB is left untouched and the re-run prints NO-OP
  (migrations/fixtures skipped; only read-only assertions re-run);
  an incomplete DB (interrupted run) is dropped+recreated for
  determinism, and `GATE_FRESH=1` forces drop+recreate. Each run
  also re-invokes the apply step internally to demonstrate the no-op.
  (Correction 2026-11-15, review round 4: the re-run is not
  assertions-only — the dimension test and `npm test` also re-run,
  and the dimension test writes and deletes a probe row.
  `run_gate.sh`'s header now says so too.)
- **NOT NULL discipline:** only where the contract marks it, plus
  FK columns a row is meaningless without (evidence.listing_id,
  listing_links.listing_id, isbn_index.edition_ref_id,
  ref_author_aliases.author_ref_id, review_aspects.review_id).
  tasks.status follows the contract literally (default + CHECK, no
  NOT NULL) where review_aspects/ai_runs status were contracted
  NOT NULL.
  (Correction 2026-11-15, review round 4: `tasks.status` and
  `evidence.outcome` both gained NOT NULL — the review's item and
  the audit's sibling under the invisibility criterion; see the
  round-4 contract corrections and D-R12.)
- **Extra columns the contract's general timestamp rule implies:**
  created_at on the reference tables, isbn_index, model_versions,
  local_works and listing_facets (the contract lists timestamps
  per-table only for some). Harmless supersets; no contracted column
  was omitted or renamed.
- **`review_aspects_queue`** is defined as pending review_aspects rows
  joined to reviews + books (the extraction job's input); the
  contract names the join and the purpose but not the column list.
- **Child ai_run kind** is 'derive_listing_links' (the contract fixes
  only that a child run exists with parent_run_id set); store A's
  Effective Java listing_links row points derivation_run_id at it.
- Not run by Child A (per instructions): no Postgres was started —
  this VM has no psql/postgres binaries at all; the coordinator runs
  the gate. SQL was syntax-reviewed by hand and run_gate.sh passes
  `bash -n`; the live gate is the real verification.
