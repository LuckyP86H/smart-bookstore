# WP-H4 build log: wave-2 leftovers (hygiene lane)

**Status: branch built, not pushed, no PR opened.** Branch `feat/p4-wp-h4`, cut from
`feat/worker-native-route-b` @ `fe43353`. Built 2026-11-27. Nothing was written to a live
database, nothing was deployed, no secret was used, and no network call was made to Cloudflare
or Supabase. Wrangler was not run.

## Scope vs plan

The governing text is the §16.3 row for H4. Scope: §16.6 items 32–36. Its gate reads: *"npm and
worker typecheck green; `scripts/enzh` 21 + 3; 9A gate 18/18 plus the folded checks."*

Owned paths: `worker/src/identity/shortlist.ts` (comment and type only),
`scripts/catalogue/pathb.py` (`embed_case_texts` comment only), `scripts/pathb-online/README.md`,
`scripts/enzh/test_*.py`, `scripts/residue/gate.py`, `scripts/residue/README.md`, and this log.
`scripts/residue/derive_driver.ts` was also edited, under the dispatch note that a bundled TS
entry point for the folded checks goes under `scripts/residue/` (see deviation 1).

This WP is machinery and docs only. It has no user-visible surface, so it has no visual (the PR 7
precedent).

## What shipped, mapped to the plan

| §16.6 item | Shipped | Where |
|---|---|---|
| 32: stale comment in `shortlist.ts` | The comment saying pathb.ts does not export `CandidateRow` or carry the shortlist fields is gone. `ShortlistEdition` is now typed from `RankedCandidate` alone: `Pick<RankedCandidate, "editionId" \| "editionTitle" \| "isbn13">` plus `Partial<Pick<RankedCandidate, "publisher" \| "publishYear" \| "pageCount" \| "unifiedBookNumber">>`, plus the two fields no reference source carries. The resulting type is the same as before (each optional field is still `T \| null \| undefined`), so the `ListingForPathB` import was dropped and nothing else changed | `worker/src/identity/shortlist.ts:63`, `:74-80` |
| 33: stale `embed_case_texts` comment | The comment now says that since WP-H2 `embed_works` imports everywhere; off the VM without `$CLOUDFLARE_API_TOKEN`, `verify_token()` raises before any request and the function degrades to `{}`; and off the VM **with** the token set, the run does call Workers AI (verify, F7 probe, embed batches). Comment only | `scripts/catalogue/pathb.py:808-816` |
| 34: README for the dry run and token path | New section "Running `reembed_books.py` (F2)": the dry run is network-free (no Workers AI call, no credential, no account id) but still opens and reads the database named by `DATABASE_URL`; `--apply` needs `CLOUDFLARE_ACCOUNT_ID` and runs the F7 probe before the database is opened; credentials per call from `embed_works.py` (surrogate on the VM wins; off the VM `CLOUDFLARE_API_TOKEN`, Bearer to `api.cloudflare.com` only, never printed). The token is stripped of surrounding whitespace; one still holding whitespace or control characters is refused as malformed, as is any other host, and redirects are refused | `scripts/pathb-online/README.md:30` |
| 35: H2's three B-shelf strata checks | Committed as `scripts/enzh/test_shelf_strata.py`. They import `_bare_catalogue`, `_random_suite` and `_run_suite` from `test_absent_answer.py` rather than copying them, and locate the repo from `__file__` (no `REPO` env var, no scratchpad path). The test bodies are H2's, unchanged except for type hints and comment case; H2's unused `pathb` and `TH_PROPOSE_ONLY` imports were dropped | `scripts/enzh/test_shelf_strata.py:36`, `:45`, `:58` |
| 36: fold H3's routing and sweep check into 9A's gate | `gate.py` gains `routing_and_sweep()`, which runs H3's 12 routing and sweep steps on a third fresh database, `sb_wp9a_gate_c`, through the gate's own `fresh_db` scaffold (all migrations, labelled S1–S3/P1). H3's 13th step ("migrations apply") is already gate check 1, so it was not repeated. `derive()` takes an optional op, and `derive_driver.ts` dispatches it: no op runs `deriveResidueGroups` as before, `assert` runs `pathb.ts` `assertIdentity`, and `sweep` runs `sweep.ts` `runSweep`. `run_gate.sh` is unchanged. The gate's docstring lists the folded checks and the third database | `scripts/residue/gate.py:21`, `:75`, `:137`, `:267`, `:497`; `scripts/residue/derive_driver.ts:18-20`, `:34`, `:47` |
| 36: "not wired to any caller" | New "Callers" section in `scripts/residue/README.md`: 9A shipped with no caller, and since H3 there are two (`assertIdentity` and sweep step 1c), both exercised by the gate. The gate section names the third database, says checks 1–18 are 9A's and 19–30 are H3's, and now expects `30/30 PASS`. `docs/WP-9A-BUILD-LOG.md` is not edited: it is a historical record | `scripts/residue/README.md:20`, `:48`, `:62-65` |

## Deviations from the brief

1. **`derive_driver.ts` was extended rather than a second entry point added.** H3's scratch check
   had its own driver (`h3_driver.ts`). One driver with an optional op keeps one bundle step and
   leaves `run_gate.sh` (not in the row's paths) untouched. The bundle now also pulls in `pathb.ts`
   and `sweep.ts`: about 2.47 MB (measured with the same esbuild flags), offline only, written to
   the wrapper's temporary directory.
2. **`scripts/residue/README.md` had no literal "not wired to any caller" line.** That wording is in
   `docs/WP-9A-BUILD-LOG.md:22`, which this WP does not edit. The README previously said nothing
   about callers, so the correction is the new "Callers" section.
3. **The scratch-check names were adjusted for the repo.** `assertedBy` is `wp9a-gate`, the sweep
   worker id is `wp9a-gate-sweep`, the store and titles say `routing`, and the ref work's
   source key is `wp9a/routing-w`. The assertions and checks are H3's, unchanged.

## Tests and gates (final head)

Scratch cluster: data dir `…/scratchpad/pg-9a`, 127.0.0.1:55431, Postgres 18
(`/opt/homebrew/opt/postgresql@18/bin`), started for the gate run and stopped afterwards.

| Check | Result (copied from output) |
|---|---|
| `npm test` | `Test Files  35 passed (35)`, `Tests  453 passed (453)` |
| Worker typecheck (`npx tsc -p worker --noEmit`) | exit 0 |
| `derive_driver.ts` typecheck (a scratch tsconfig extending `worker/tsconfig.json`, file list = the driver) | exit 0 |
| Root `npm run build` + zero `localhost` | build exit 0; `grep -r -o localhost frontend/dist \| wc -l` → `0`; no tracked file changed |
| `python -m pytest scripts/enzh` | `24 passed` (21 before + 3 new) |
| 9A gate (`scripts/residue/run_gate.sh`) | `WP-9A gate: 30/30 PASS` (18 9A checks + 12 folded H3 checks) |
| `test_pathb.py` + `test_benchmarks.py` | `36 passed` |
| `test_reembed_books.py` | `23 passed` (no `dynamic_credentials` stub needed since WP-H2; `CLOUDFLARE_API_TOKEN` unset) |
| PR 5 / 6 / 7 Postgres gates | not run (no SQL touched) |
| Catalogue selftest | not run (only a comment in `pathb.py` changed) |
| `scripts/live-apply/tests`, `scripts/photo` | not run (not imported by this WP) |

## Needs from other WPs (proposed changes, not made)

None.

## Parked items and owner questions

None new. `docs/WP-9A-BUILD-LOG.md:22` still says the derivation is "not wired to any caller";
that was true at 9A's merge and is left as history.

## State changes for §16 (for the docs pass, not applied here)

- §16.6: delete items 32, 33, 34, 35 and 36 once this PR merges.
- §16.3: H4's state becomes the PR number once opened; on merge, "merged".
- Wave-1 suite baselines move: `scripts/enzh` 21 → 24; 9A residue gate 18/18 → 30/30.

## Review addendum (before the PR)

**Gate check 24 queues D's rederive directly, so it is independent of H5.** Run on this branch merged with WP-H5 (#96), the 9A gate first gave 28/30: checks 24 and 25 failed. Check 24 deleted D's link out of band and relied on sweep step 1a to re-queue D because of the later listing↔listing assertion. That is exactly the no-op re-derive H5 removes (§16.6 item 39). The fixture now inserts D's `rederive` task itself; 1a's `NOT EXISTS` open-task guard prevents a duplicate under the old behaviour. The check still tests what it claims: `deriveListingInTx` keeps the ref-work `same` over a later listing-kind `same`. Result: `WP-9A gate: 30/30 PASS`, both on this branch alone and merged with H5.

