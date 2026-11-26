# WP-L1 build log: live-apply kit (plan §16.3, row L1)

**Status: merged** into `feat/worker-native-route-b` as PR #88, merge `5831397`, 2026-11-25.

Branch `feat/p4-wp-l1`, cut from `8f70953` (`docs/p4-status-dispatch`,
which is `feat/worker-native-route-b` @ `4cbbc31` plus one docs commit).
Built 2026-11-25; opened as PR #88 (review follow-ups below).
**No live database, Supabase project, Cloudflare account or credential was
touched.** Every database run in this log was against a scratch Postgres 18.3
cluster on `127.0.0.1:55432`, stopped at the end.

## Scope vs plan

§16.3 row L1: *"Scripts the owner runs: `backfill_pinyin.py` (UPDATE
`ref_authors.pinyin_key` WHERE NULL, from the PR 7 harvest);
`write_ref_vectors.py` (the 4,993 bge-m3 vectors PR 4 already computed →
`ref_works.embedding`, no new neurons); one ordered runbook with a
read-only verification query after each step."* Gate: *"Both scripts
dry-run against scratch PG with exact before/after counts; idempotent on
re-run; runbook lists the 16.1 checks as its post-conditions."*

**Completion claim, worded exactly:** the gate is met on scratch Postgres
with a labelled pgvector replica (below). Both scripts dry-run with exact
counts, apply them, and change nothing on re-run. The runbook covers every
§16.1 row through `verify_live.sql` V01–V25. Two parts were rehearsed only
partially: the pgvector-specific behaviour (the replica cannot show it),
and runbook step S6 (Node-based seed steps not run).

## What shipped, mapped to the plan

| Plan item | Shipped (`scripts/live-apply/`) |
|---|---|
| `backfill_pinyin.py` | It imports `load_slice.build_rows`, the loader's own transform, and takes each author's `pinyin_key` from it. The written values are therefore exactly what a fresh load would have inserted, and nothing is re-derived. The default run is a dry run inside a `READ ONLY` transaction: it prints `would_update / already_set / no_key / conflicts / harvest_keys_not_in_db`. `--apply` runs one transaction. The `UPDATE … WHERE pinyin_key IS NULL` is keyed by `(source, source_key, snapshot_id)`. The updated count must equal `would_update`, or the transaction rolls back and the script exits 1. The snapshot is the single openlibrary snapshot present in the table (the `generate_synthetic.py` rule), or `--snapshot-id`. The script refuses to run when the harvest file is absent; otherwise `build_rows` would silently yield NULL keys |
| `write_ref_vectors.py` | It copies `out/ref_work_embeddings.parquet` into `ref_works.embedding` plus the four provenance columns. It makes no API call and imports no HTTP client (a test proves this in a subprocess). Before connecting, it refuses: a missing EMBED_SCHEMA column; a model other than `@cf/baai/bge-m3`; a recipe other than `work-v1:title+author_names+subjects[:10]`; any dimension other than 1024; non-finite values or values beyond halfvec range; duplicate keys or malformed hashes; an `embedded_at` that is not a datetime or ISO-8601 string; and `embed_run.json` disagreeing on model/recipe/dim/rows. It has the same dry-run / one-transaction / count-equality / WHERE-NULL contract, and writes in batches of 250 inside the single transaction |
| `verify_live.sql` | One read-only `SELECT`, 25 checks, usable in the SQL editor or with `psql` under `default_transaction_read_only=on`. Each row carries `actual / expect_now (§16.1) / flips_at / expect_done`. Optional objects are probed through `to_regclass` / `to_regprocedure` / `information_schema`, so the query parses at every step. Coverage: 130600 functions, model row and propose-only threshold, index, `listing` kind (V01–V05); `books.embedding` type and provenance columns (V06–V07); creations (V09–V10); `security_invoker` (V11); pinyin / `ref_works.embedding` counts (V12–V14); reference counts (V15–V19); store-side counts (V20–V25); books embedded after the S6r re-embed (V08) |
| `RUNBOOK.md` | S0 baseline → S1 130600 → S2 re-embed decision + 130700 + `reembed_books.py` → S3 130800 → S4 backfill → S5 vectors → S6 cloud accounts + synthetic listings + `link_seed` → S7 redeploy + `PATHB_ONLINE_ENABLED` / `WORK_DEMO_ENABLED` → S8 staging gates (Steps 4/6/7). Each step gives its command, its verify rows, the expected output and rollback notes. Dashboard steps are marked **[dashboard]** |
| Tests | `tests/` (pytest, 21 tests): `test_backfill_pinyin.py` 6, `test_write_ref_vectors.py` 13, `test_verify_live.py` 2 |
| `_common.py` | Holds the `$DATABASE_URL` contract (never printed, never on argv), snapshot resolution, and `embed_works_contract()` |

## Reuse decisions (§16.5)

- **Pinyin derivation:** imported (`load_slice.build_rows`), never copied.
  The script imports only `build_rows`; it uses no ISBN helper. H1's
  de-duplication inside `load_slice.py` therefore cannot break it as long
  as `build_rows(data_dir)["authors"][i]["source_key" | "pinyin_key"]`
  stays stable. `build_rows` calls `canonicalise` internally, which H1 is
  redirecting to `build_isbn_map`; WP-L1 adds no ISBN code of its own.
- **Connection handling:** `load_slice.py` has no importable connection
  helper. Its handling is `$DATABASE_URL` → `psycopg.connect`, inline in
  `main`/`run_load`. The kit follows the same contract and drops the
  `--database-url` flag, so the DSN never appears in `ps` or shell history.
  This is listed under "Needs from other WPs".
- **Embedding contract:** `EMBEDDING_MODEL`, `EXPECTED_DIM`, `RECIPE_ID`
  and the EMBED_SCHEMA column names are read from `embed_works.py`'s
  source with `ast.literal_eval`, without executing the module. Importing
  it is impossible off the VM: at import time it loads
  `dynamic_credentials` from `/opt/muse/...`, and that path does not exist
  on this Mac. Importing it would also load a network client into a job
  whose contract is zero API calls. Nothing is copied: a change in
  `embed_works.py` changes what this script accepts.
- **Postgres scaffold:** the repo's own `scripts/schema/scaffolding.sql` +
  the **real migration files** (see the next section). The data dir's
  `pg_bootstrap.sh` is not in the local data copy, so the cluster was
  created with `initdb`/`pg_ctl` directly.
- **No new dependency.** Everything runs on the data venv's existing
  packages: psycopg 3.3.9, pyarrow 26.0.1, pytest 9.2.0.

## Labelled replica (pgvector absent)

Homebrew PostgreSQL 18.3 has `pg_trgm` but **no pgvector**, the standing
limitation of the PR 5/6/7 gates. `tests/scratch_schema.py` does not
hand-write tables. It applies the **real** migrations in filename order,
with one mechanical rewrite:
- `create extension … vector` is dropped.
- `extensions.vector(N)` / `halfvec(N)` become text domains
  `extensions.vector_rN` / `halfvec_rN`, in pgvector's `[x,…]` literal
  form, with `CHECK (element count = N)`.
- `create index … using hnsw` is dropped.
- Dimensionless `extensions.vector` / `extensions.halfvec` domains let the
  scripts' `::extensions.halfvec` cast parse unchanged.

Every non-vector column therefore comes from the shipped files. The
dimension is still enforced by the column (a test proves it: `[1,2,3]` is
refused). **What the replica cannot show:** pgvector's own text parser,
float16 rounding, and the HNSW index build. Those happen only on live, in
runbook S5.

The template DB is the §16.1 "live today" state:
- migrations through `130500`;
- the slice loaded by the real `load_slice.run_load`, with `pinyin_key`
  forced to NULL, because live was loaded before PR 7.

Its counts are 5,070 authors / 21,597 aliases / 4,993 works / 20,000
editions / 13,940 ISBN rows / 4,993 projection rows, matching §16.1
exactly. Each test runs on a fresh clone of that template.

**Data:** the read-only seed data dir was copied to the scratchpad. The PR
7 harvest was regenerated there with
`harvest_wikidata_aliases.py --data-dir <copy>`. It reproduced the PR 7
log's counts exactly: 7,983 alias rows (en 4,194 / zh-hans 2,311 /
zh-hant 1,478), 1,296 wikidata rows, 910 cross-script rows, 1,110 pinyin
rows. The real `ref_work_embeddings.parquet` is not in the local data dir,
so **every vector parquet used here is synthetic**: random unit vectors,
written with embed_works' column names and contract values.

## Measured runs (scratch DB `l1_demo`, copied from the run log)

```
backfill_pinyin.py           before: total=5070 already_set=0 would_update=1109 no_key=3961 conflicts=0 harvest_keys_not_in_db=0  (dry run, nothing written)
backfill_pinyin.py --apply   updated: 1109   after: total=5070 already_set=1109 would_update=0 no_key=3961
backfill_pinyin.py --apply   updated: 0      (re-run no-op)
write_ref_vectors.py         parquet: 4993 rows, model=@cf/baai/bge-m3 recipe=work-v1:title+author_names+subjects[:10] dim=1024 (validated)
                             before: total=4993 already_set=0 would_update=4993 no_vector=0 set_other_model=0 parquet_keys_not_in_db=0
write_ref_vectors.py --apply updated: 4993   after: already_set=4993 would_update=0
write_ref_vectors.py --apply updated: 0      (re-run no-op)
bad_dim.parquet   --apply    REFUSED: row 0 (/works/OL1001044W): dimension 384 != 1024            exit=2
bad_model.parquet --apply    REFUSED: row 0 (...): embedding_model '@cf/baai/bge-large-en-v1.5' != '@cf/baai/bge-m3'  exit=2
```

The 1,109 equals PR 7's "1,110 rows covering 1,109 distinct authors" with
pinyin keys. The 3,961 no-key authors are the rest of 5,070. The vector
row is synthetic: 4,993 is the slice size, and the real parquet's row
count has to be confirmed by the owner's dry run (RUNBOOK S5).

`verify_live.sql` was walked through S0→S5 plus the S6 generator
(`test_runbook_walk`). At S0 all 25 rows read `expect_now`. After each
step, exactly the rows whose `flips_at` names it read `expect_done`. V06
read `vector_r384 (384)` → `vector_r1024 (1024)` (schema qualifier
stripped), which is the replica spelling of `vector(384)` → `vector(1024)`.
After the generator: V21 `8 / 8`, V22 `1`, V23 `1`, V20 `4 / 4` (the 3
cloud accounts were not run), V08 `0`. The walk then simulates S6r (the
re-embed re-run, which needs Workers AI) by writing 1024-d vectors the way
`reembed_books.py`'s UPDATE does: V08 `8`. No check is skipped.

## Deviations

1. **The pgvector parts are rehearsed only on the labelled replica.** See
   above.
2. **S6 is rehearsed only in part:** `npm run seed:cloud` and
   `link_seed.ts` need Node + esbuild, and this worktree has no
   `node_modules`. V20's `7 / 4` and V24/V25 are therefore the seed
   gate's documented numbers, not a measurement made here. V25 states
   `rejected >= 1` because the seed assertions require "at least one".
3. **Runbook sequencing addition:** `reembed_books.py --apply` is run
   again after S6. Run only at S2, as DEPLOY.md orders it, the 8 synthetic
   listings would keep NULL embeddings, because `books` is empty at S2.
4. **`reembed_books.py` dry run is not network-free.** It runs the F7
   probe before connecting, and it imports the VM-only credential helper.
   The runbook says so.

## Test tallies (copied from run output)

| Suite | Result |
|---|---|
| `scripts/live-apply/tests` (pytest, scratch PG 18.3, replica), after the review follow-ups | **28 passed** (backfill 7, vectors 19, verify walk 2), 30.6 s |
| Same suite at the original head | 21 passed (backfill 6, vectors 13, verify walk 2), 34.6 s |
| Mutation check (WHERE-NULL guards removed from both UPDATEs) | 4 tests fail as they should (second-apply no-op ×2, overwrite guard, partial fill); restored → 21/21 |
| `test_pathb.py` + `test_benchmarks.py` | **36 passed** (28 + 8; untouched files, regression only) |
| `test_reembed_books.py` | **not run**: collection error off-VM (`dynamic_credentials` is VM-only); file untouched |
| `npm test`, worker typecheck, root build | **not run**: no `node_modules` in this worktree, and WP-L1 changes no TS/JS |
| PR 5/6/7 Postgres gates | **not run**: WP-L1 touches no migration or shipped SQL |
| Catalogue selftest | **not run**: no catalogue file changed |

Toolchain: Python 3.12.14 (data venv) · psycopg 3.3.9 · pyarrow 26.0.1
· pypinyin 0.55.0 · pytest 9.2.0 · PostgreSQL 18.3 (Homebrew; pg_trgm,
no pgvector).

To re-run: start a scratch cluster on `127.0.0.1:55432` (or set
`L1_GATE_ADMIN`; the suite refuses non-loopback hosts). Set `L1_DATA_DIR`
to a copy of the data dir with the harvest regenerated, put `psql` on
`PATH` (the walk test skips without it), and run `python -m pytest scripts/live-apply/tests`.

## Review follow-ups (PR #88 Round 1 "(b)" items, Round 2 nits)

| Item | Done |
|---|---|
| Exit codes vs docstrings | `_common.BadInput(SystemExit)` exits 2 and prints `ERROR: …` to stderr; `write_ref_vectors.Refused` is now a subclass of it (prefix `REFUSED`). Raised from the missing-harvest check, both snapshot-resolution failures and `embed_works_contract`'s missing-constant case. Both `main()`s catch it and return 2, so 1 means only a rolled-back count mismatch. Tests: missing harvest (run + CLI), unknown `--snapshot-id` (CLI, nothing written), contract parse failure, CLI refusal |
| S4 rollback hardcoded `ol-2026-11-13` | Now `snapshot_id = '<snapshot_id>'`, taken from the dry run's `snapshot_id:` line |
| S5 rollback without snapshot filter | Adds `source = 'openlibrary' and snapshot_id = '<snapshot_id>'` |
| V08 non-literal `expect_done` | **Changed shape, same intent.** The literal fix (V08 `8 / 0` at S6 plus V08b `8 / 8`) would leave V08 reading `8 / 8` after the re-embed, which no longer equals its `expect_done`, so the walk would need its skip again and S8's "V01–V14 read `expect_done`" gate would fail. Any one row holding both counts passes through three values. V08 now counts embedded rows only (`count(embedding)`; V21 already has the row count): `0`, flips at the new step **S6r** (the re-embed re-run after S6), `8`. Still 25 rows; every value is a literal; the walk no longer skips V08 and proves the S6r flip by simulating the re-embed's UPDATE |
| `embedded_at` type | `load_vectors` refuses, before connecting, any `embedded_at` that is not a `datetime` or an ISO-8601 string (`Z` suffix accepted on every Python 3). Tests: three bad values (free text, month 13, an int column) and the accepted forms |
| `test_verify_live.py` without `psql` | `PSQL` is `None` when neither `PATH` nor the Homebrew path has it; the walk test is marked `skipif` ("psql not available") |
| Runbook frame vs VM-only re-embed | "Before you start" now says the re-embed steps (S2, S6r) run on the VM; S2's command block is marked **[terminal, on the VM]** |
| Round 2 nit: `verify_live.sql` header "Replica note" | Updated to the stripped spelling `vector_r384 (384)` |
| Round 2 nits on the PR body | "#81's review is still open" → #81 is approved and awaiting merge; the merged #81 head is named as `53b2dbf` (#81 has since moved to `c4361fa`, docs-only) |
| `reembed_books.py` token totals | Not fixed here; see "Needs from other WPs" item 4 |

## Visual

WP-L1 is machinery only (owner scripts, a verification query and a
runbook). It has no user-visible surface, so no visual is staged. This
paragraph is the disclosure (the PR 7 precedent).

## Needs from other WPs

1. **`load_slice.py` (H1 or the owner of `scripts/seed/`):** expose two
   small helpers so L1 does not need the whole `build_rows` transform:
   `pinyin_by_author(data_dir) -> dict` (the harvest read at lines
   ~160–170) and `snapshot_id_from_manifest(manifest)`. Also expose
   `database_url_from_env()` as the one connection contract. L1 would then
   import those three.
2. **`embed_works.py` / the one Workers AI client after H1:** move the
   `dynamic_credentials` import inside the call path, so the module's
   constants are importable off the VM. L1 could then `import` instead of
   parsing.
3. **`reembed_books.py` (H1's client consolidation):** give the owner a
   way to run it off the VM, for example a `CLOUDFLARE_API_TOKEN` env path
   beside the surrogate. Also run the F7 probe only under `--apply`, so the
   dry run is network-free.
4. **`reembed_books.py` token totals (parked here by H1's log, item 3):**
   `main` sums `meta.get("input_tokens")`, but Workers AI reports tokens as
   `cost_metric_value_1` with `cost_metric_name_1 = "input_tokens"` (the
   parsing `embed_works.py` already does), so `ai_runs.input_tokens` for a
   re-embed would record 0; neurons are unaffected. **Not fixed in L1:**
   `scripts/pathb-online/` is outside L1's §16.3 "Owns" (`scripts/live-apply/**`),
   and §16.5 says a change elsewhere is written up, not made. It would not
   conflict textually with #82 (H1 edits lines ~23–80; the sum is at ~150),
   so the owner of `scripts/pathb-online/` (or H1 as a follow-up) can take
   it after #82 merges: read the shared client's parsed usage, or
   `meta.get("cost_metric_value_1")` when `cost_metric_name_1 ==
   "input_tokens"`, with a `test_reembed_books.py` case. It matters only for
   the ledger row of the S2/S6r runs; with 0 then 8 books it is tiny.

## Owner questions

1. Re-embed timing (plan §12): with `books` empty, the two options are
   equivalent today. Do you agree to apply 130700 at S2 and re-embed after
   S6?
2. Before S5, confirm that `out/ref_work_embeddings.parquet` (PR 4, the VM
   data dir) holds 4,993 rows. If the dry run says otherwise, the script
   writes only the keys it holds.

## §16 state change to report (not edited here)

L1: START NOW → built (awaiting review/merge). L2 is unblocked on merge,
plus O8.
