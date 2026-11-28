# WP-H2 build log — offline follow-ups from wave 1

Branch `feat/p4-wp-h2`, cut from `feat/worker-native-route-b` at `d7788b4`.
Scope is plan §16.6 items 2–5. Item 1 (the re-embed token total) was
merged as #89 and is not redone here. Item 29 (seed NFKC) has not been
adopted by the owner, so `generate_synthetic.py` and the two `nfkc=False`
calls are untouched.

## Scope vs plan

| §16.6 item | Plan ask | Shipped |
|---|---|---|
| 2 | `reembed_books.py`: probe only under `--apply`; add an off-VM token path | Done (commit `bf32834`) |
| 3 | `embed_works.py`: move the `dynamic_credentials` import into the call path | Done (commit `bf32834`) |
| 4 | `load_slice.py`: expose `pinyin_by_author`, `snapshot_id_from_manifest`, `database_url_from_env`; import them in `scripts/live-apply/` | Done (commit `68bf37a`) |
| 5 | Carry `isbn_masked` through `pathb.Catalogue.case_record`; B-shelf reports per stratum | Done (commit `b16f4a2`). B-enzh unchanged, shown by a before/after run on a **synthetic** data dir (below) |

## What shipped, mapped to plan items

### Item 3: credentials at call time (`scripts/catalogue/embed_works.py`)

- At module load the file now imports neither `dynamic_credentials` nor
  `urllib.request` / `urllib.error`. Both load inside the call path.
- `_load_surrogate()` (line 107) returns the VM helper, or `None` when it
  is not installed.
- `_authorise(req)` (line 118) picks the credential for each call:
  1. When the surrogate helper is importable, it uses the helper with
     `allowed_hosts=["api.cloudflare.com"]`. This is the VM path, the same
     as before.
  2. Otherwise it reads `$CLOUDFLARE_API_TOKEN` and sends it as a Bearer
     header. It sends it only when the request host is `api.cloudflare.com`,
     and refuses any other host. The token is never printed.
  3. With neither, it raises `RuntimeError("no Cloudflare credentials: …")`
     before any request is opened.
- `cf_call` (line 144) builds `_NoRedirect` locally, so redirects are still
  refused and a credential never follows one.
- Every consumer of the client picks up the token path with no edit:
  `reembed_books.py`, `second_opinion.py` and `pathb.embed_case_texts`.

### Item 2: network-free dry run (`scripts/pathb-online/reembed_books.py`)

- `f7_probe` (line 92) and `connect` (line 105) are factored out, and
  `main(argv)` (line 113) runs as follows:
  - **Dry run (no `--apply`):** it makes no Workers AI call and prints
    `F7 probe: not run (dry run, network-free; …)`. It needs no
    `CLOUDFLARE_ACCOUNT_ID` and no credential. Its only database
    statement is the `SELECT`.
  - **`--apply`:** it requires `CLOUDFLARE_ACCOUNT_ID` (exit 2 without
    it). It runs the F7 probe **before the database is opened**, so it
    probes before any write or batch spend, as before. A wrong dimension
    exits 1 with nothing connected.
  - The SQL, the recipe, the hash and the token totalling (#89) are
    unchanged.
- Off-VM token path: this is the shared client's `$CLOUDFLARE_API_TOKEN`
  path (item 3). The docstring documents both paths.
- `scripts/live-apply/RUNBOOK.md`: "Before you start", S2 and S6r no longer
  say the re-embed runs only on the VM, and S2's dry-run command drops
  `CLOUDFLARE_ACCOUNT_ID`.
- `test_reembed_books.py`: the 11 original tests are unchanged, and 11 new
  tests are added, for 22 in total.
  - `NetworkFreeDryRunTests` (3 tests): no `cf_call`, only a `SELECT`, no
    commit, and the run works with no account id or credential.
  - `ApplyProbeOrderTests` (3 tests):
    - The probe's `cf_call` is event 0 and `connect` is event 1, so the
      probe runs before the first INSERT or UPDATE.
    - A failed probe produces the events `["cf_call"]` only, with no
      connection.
    - `--apply` with no account id has no events at all.
  - `OffVmTokenPathTests` (5 tests):
    - The module imports in a subprocess with `PYTHONPATH` stripped, and
      loads no `dynamic_credentials`, `urllib.request` or `http.client`.
    - The token path sets `Authorization: Bearer …`.
    - The surrogate wins when it is present.
    - The token is refused for a non-Cloudflare host.
    - With no credential, `cf_call` raises and `build_opener` is never
      called.

### Item 4: `load_slice.py` helpers, used by the live-apply kit

- `scripts/seed/load_slice.py` adds three helpers:
  - `HARVEST_PATH` (line 127) and `pinyin_by_author(data_dir)` (line 130)
    are the former inline harvest read from `build_rows`, verbatim.
  - `snapshot_id_from_manifest(manifest)` (line 150) is
    `"ol-" + manifest["generated_at"][:10]`.
  - `database_url_from_env()` (line 156) is `os.environ.get("DATABASE_URL")`.
- `build_rows` and `main` call these helpers, so the loader behaves exactly
  as before.
- `scripts/live-apply/` uses them:
  - `backfill_pinyin.harvest_targets` (line 85) is now
    `load_slice.pinyin_by_author(data_dir)`. It no longer runs the full
    `build_rows` transform just to read the harvest. `HARVEST` (line 45)
    is the loader's own `HARVEST_PATH`.
  - `_common.database_url` (line 68) wraps `database_url_from_env()` and
    keeps the kit's pre-H2 rule that a blank value becomes `None`.
  - `tests/conftest.py` derives the template snapshot with
    `snapshot_id_from_manifest`.
  - `_common.embed_works_contract` (line 124) **imports** `embed_works`
    instead of parsing it with `ast`. This is possible because of item 3.
    A path other than the real file is loaded privately, which keeps the
    fake-file test meaningful.
- `tests/test_write_ref_vectors.py::test_no_http_client_imported` (line 71)
  is stronger than before. In a subprocess with `PYTHONPATH` stripped, it
  imports `write_ref_vectors`, resolves `embed_works_contract()` and
  `database_url()`, and asserts two things:
  - none of `urllib.request`, `http.client`, `dynamic_credentials` and
    `requests` is loaded;
  - `embed_works` and `load_slice` are loaded.

  The one relaxation is that `embed_works` was removed from the
  forbidden list. It is now imported on purpose, and the test proves the
  import is network-client-free.
- New test file `tests/test_load_slice_helpers.py` (10 tests):
  - Each helper is compared with an oracle that copies the pre-H2 inline
    code verbatim. `pinyin_by_author` is checked over 40 random synthetic
    harvests, plus the first-key-wins rule and the absent harvest. The
    snapshot and DSN helpers are checked over the edge values.
  - On the real slice, the backfill targets equal the targets derived
    through `build_rows`.

### Item 5: `isbn_masked`, and B-shelf per stratum

- `scripts/catalogue/pathb.py` changes only in `Catalogue.case_record`
  (line 520), which adds `"isbn_masked": case.get("isbn_masked")`. Nothing
  in comparison or blocking reads it.
- `scripts/catalogue/enzh_eval.py` touches the B-shelf strata only:
  - `SHELF_STRATA` (line 225) is `zh, non_zh, pre1987_zh, no_isbn,
    with_isbn`. The tags overlap.
    - Language comes from `facets.language_tags`.
    - `pre1987_zh` means zh and `publish_year < 1987` (`PRE_ISBN_ZH_YEAR`).
    - The ISBN tags come from `isbn_masked` being exactly `False` or
      `True`. An unrecorded value is in neither.
  - `shelf_strata` (line 229) and `stratum_members` (line 243) are pure
    functions.
  - `evaluate_suite(…, by_stratum=False)` (line 301) runs
    `account_variant` over each stratum subset inside the existing variant
    loop. It reuses the suite's own candidates and scores, so nothing is
    re-blocked or re-scored. It emits `out["strata"]` only when
    `by_stratum` is set.
  - Only the B-shelf call in `main` passes `by_stratum=True` (line 645).
    B-enzh's call is untouched.

## Reuse decisions (§16.5)

- **One Workers AI client:** the token path lives in
  `embed_works._authorise`, not in a second client inside
  `reembed_books.py`.
- **No copies of the loader's logic:** the live-apply kit imports the three
  helpers, and the `ast` parse is gone. The only copies are the test
  oracles in `test_load_slice_helpers.py`, labelled as oracles. They
  follow the S1 precedent of a frozen oracle in `test_absent_answer.py`.
- **Strata reuse the scorer:** `account_variant`, `prop`/`wilson`,
  `facets.language_tags` and `is_present_answer`. There is no parallel
  record path.
- **No new dependency.** No package, lockfile or `package.json` change.

## B-enzh unchanged: the before/after run

The VM data dir (`b_enzh.parquet`, `pathb_model.json`, full-dump parquets)
is not on this machine, so the **real B-enzh rerun is not run**. In its
place, `enzh_eval.main` was run end to end twice on the same **synthetic**
data dir, with real scratch Postgres for `pathb_compare.sql` banding and
`pg_trgm` blocking:

- **Before:** `scripts/catalogue` + `scripts/enzh` at `d7788b4`, from `git archive`.
- **After:** this branch.

The synthetic data dir was built by the scratchpad script
`h2_proof/build_fixture.py`:

- The slice parquets, also standing in as the "full dump".
- 200 masked B-enzh-shaped cases (160 zh), drawn from slice editions.
- 60 B-shelf-shaped cases with printed-name author keys, 9 absent-answer,
  and mixed `isbn_masked`.
- A synthetic `pathb_model.json`.

None of its numbers is a result. Comparison output (`h2_proof/compare.py`):

```
b_enzh: before 4ff9d0d6e540277e after 4ff9d0d6e540277e identical=True
author_cross_script_probe: before dcaa3ebf50c56ed6 after dcaa3ebf50c56ed6 identical=True
model: before eec8ea6c2fc51b48 after eec8ea6c2fc51b48 identical=True
reference_editions: before 876c9b16254e157d after 876c9b16254e157d identical=True
b_enzh serialised (key order kept): 3504 / 3504 bytes, sha256 cc2cebfdf886b0e5 / cc2cebfdf886b0e5, byte_identical=True
author_cross_script_probe serialised (key order kept): 800 / 800 bytes, sha256 b7de6724b6ff1f2c / b7de6724b6ff1f2c, byte_identical=True
b_enzh stdout bytes (log lines dropped): before 3505 sha256 081b791482d31673 / after 3505 sha256 081b791482d31673 byte_identical=True
b_enzh keys: ['author_band_movement_vs_base', 'embedding_coverage', 'n_cases', 'suite', 'variants']
b_shelf keys added: ['strata']
b_shelf otherwise identical: True
zh+non_zh == n_cases: True
```

- The raw stdout files differ only in the four `log_progress` lines, which
  carry wall-clock timestamps. The comparison drops those lines and nothing
  else.
- B-shelf gains the `strata` block and is otherwise identical.

## Network-free dry run: a CLI run

This was run against a 3-row scratch `public.books` in the `h2_enzh` scratch
database on 127.0.0.1:55432. The harness was
`h2_proof/dryrun_guarded.py`, which refuses every non-loopback Python socket
connect. The run had no `PYTHONPATH`, no `CLOUDFLARE_API_TOKEN` and no
`CLOUDFLARE_ACCOUNT_ID`:

```
F7 probe: not run (dry run, network-free; it runs first under --apply)
rows needing (re-)embedding: 2
dry run — pass --apply to write (owner gate for live data)
exit=0 connects=[] dynamic_credentials_loaded=False urllib.request_loaded=False
```

- `connects=[]` covers Python sockets only. psycopg's libpq connection to
  the loopback database does not pass through them.
- `--apply` with a placeholder account id and no credential ended with
  `RuntimeError: no Cloudflare credentials: …` raised from the probe.
  `books` still had 2 rows with a NULL embedding afterwards, so nothing
  was written.

## Test tallies (copied from run output)

| Suite | Result |
|---|---|
| `npm test` (after `npm ci`) | **33 files passed, 430 tests passed** |
| worker typecheck (`npm run typecheck`) | exit 0 |
| root build (`npm run build`) | exit 0; `grep -rl localhost frontend/dist` → 0 files |
| `test_pathb.py` + `test_benchmarks.py` | **36 passed** |
| `test_reembed_books.py` at `d7788b4`, no stub | **collection error** (`dynamic_credentials` import), the baseline this WP fixes |
| `test_reembed_books.py` at `d7788b4`, with `credstub` | 11 passed |
| `test_reembed_books.py`, this branch, **with** `credstub` on `PYTHONPATH` | **22 passed** |
| `test_reembed_books.py`, this branch, **without** stub (pytest) | **22 passed** |
| `test_reembed_books.py`, this branch, without stub (`python -m unittest`) | `Ran 22 tests … OK` |
| `scripts/live-apply/tests` (scratch PG 18.3 on 127.0.0.1:55432, `L1_DATA_DIR` = local slice copy with harvest, `psql` on PATH) | **38 passed** (28 existing + 10 new), 29.43 s, 0 skipped |
| `scripts/enzh` | **21 passed** |
| `scripts/photo` | **57 passed** |
| Item 5 checks (`h2_proof/test_shelf_strata.py`, scratchpad only, see Deviations) | 3 passed |
| B-enzh before/after (synthetic data dir, above) | byte-identical `b_enzh` block |
| Real B-enzh rerun on the VM data dir | **not run** (data dir not on this machine) |
| PR 5/6/7 Postgres gates | **not run**: no migration or shipped SQL touched |
| 9A residue gate | **not run**: no 9A file imported or changed |
| Catalogue selftest | **not run**: needs the full dumps; it imports none of the changed modules (`duckdb`, `build_isbn_map` only) |

The Python runs above had no `CLOUDFLARE_API_TOKEN` set, and none had the
stub except the two rows that say "with `credstub`".

Toolchain:
- Python 3.12.14 (data venv), pytest 9.2.0, pyarrow 26.0.1, psycopg 3.3.9,
  duckdb 2.0.0
- PostgreSQL 18.3 (Homebrew; pg_trgm, no pgvector)
- Node v26.13.1, npm 12.2.2, protoc 33.2

## Deviations

1. **The item-5 tests are not in the repo.**
   - The natural home is `scripts/enzh/`, where `test_absent_answer.py`
     already holds `_run_suite` / `_random_suite`, but that directory is
     outside H2's "Owns".
   - The three checks below were written in the scratchpad and run against
     this branch (3 passed). They are offered under "Needs from other WPs":
     - `case_record` carries `True` / `False` / `None`;
     - the `shelf_strata` tags;
     - the `strata` block is absent unless asked for, the rest of the output
       is unchanged, and each stratum equals the suite path run on that
       subset alone.
   - The before/after run exercises the new code end to end.
2. **`embed_works` is no longer forbidden in the no-HTTP test.** Item 4's
   "no `ast` parse" means `write_ref_vectors` now imports `embed_works` on
   purpose. The guard moved to what mattered: no HTTP client and no
   credential helper is loaded, even after the contract and DSN are
   resolved.
3. **`pathb.embed_case_texts` off the VM.** Before, `import embed_works`
   failed off the VM and the function degraded to `{}`. Now the import
   succeeds.
   - With no credential, `verify_token()` raises "no Cloudflare
     credentials" inside the same `try`, so the function still degrades to
     `{}` and no request is opened.
   - With `CLOUDFLARE_API_TOKEN` set, a fitting run off the VM **would**
     call Workers AI. That is the intended capability, but it is new
     off-VM behaviour.
   - The comment at `pathb.py` ~lines 804–806 ("cannot be imported at
     all") is now stale. It is outside `case_record`, so it is left as is
     (see Needs).
4. **`backfill_pinyin` targets come from `pinyin_by_author`, not
   `build_rows`.**
   - On the slice the two are equal (1,109 keys; asserted by
     `test_backfill_targets_equal_build_rows_on_the_slice`).
   - In general, a harvest key for an author that `build_rows` skips (no
     usable name) is now counted in `harvest_keys_not_in_db` instead of
     being dropped silently. It is never written in either version.
5. **The dry run no longer requires `CLOUDFLARE_ACCOUNT_ID`.** It is
   required with `--apply` only (exit 2 without it). This is a small
   loosening, documented in the runbook.

## Visual

WP-H2 is machinery only (offline scripts and their tests). It has no
user-visible surface, so no visual is staged. This paragraph is the
disclosure (the PR 7 precedent).

## Needs from other WPs

1. **`scripts/enzh/` (S1's tests):** add the three item-5 checks from
   `h2_proof/test_shelf_strata.py`, either as a new test file or appended
   to `test_absent_answer.py`. They reuse that file's helpers. The text is
   in the PR body.
2. **`scripts/catalogue/pathb.py` outside `case_record`:** refresh the
   `embed_case_texts` comment (~lines 804–806), which says
   `embed_works` "cannot be imported at all" off the VM. It now imports
   everywhere and degrades through `verify_token()` instead.
3. **`scripts/pathb-online/README.md`:** optionally note the network-free
   dry run and the `CLOUDFLARE_API_TOKEN` path. Only `reembed_books.py`
   and its test are in H2's paths.

## Parked owner items

1. To run `reembed_books.py --apply` off the VM, supply a Cloudflare API
   token with Workers AI access as `CLOUDFLARE_API_TOKEN`, in the
   environment only. On the VM nothing changes.
2. §16.6 item 29 (seed NFKC) is still open. H2 did not touch it.

## State changes for §16 (for the post-merge docs pass)

- §16.6 items 2, 3, 4 and 5 close when this merges.
- §16.3: the H2 row becomes done.
- `make_dispatch_visuals.py`: H2 moves to merged once the owner merges.
