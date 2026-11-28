# scripts/residue — Path C residue grouping gate (WP-9A)

Plan: `docs/P4-BOOKS-FINAL-PLAN.md` §3.1 (Path C), §3.2 rule 5, §3.6, §9 Step 10.
Code: `worker/src/db/residue.ts` (+ `residue.test.ts`). Build log: `docs/WP-9A-BUILD-LOG.md`.

## What the module does

| Concern | Where | Rule |
|---|---|---|
| Residue population | `readInputs` | `listing_links` of the "local alone" shape, membership status from `works.ts` `MEMBER_STATUS_SQL`, on local works `created_from = 'residue'` |
| Must-link | `groupResidue` | a listing↔listing `same` assertion (work level, or edition level, since same edition implies same work) |
| Cannot-link | `groupResidue` | a listing↔listing work-level `not_same`, or a **work** veto in the **newest** listing↔listing evidence row of the pair (§16.6 item 42; older rows are history). Edition vetoes and edition-level `not_same` do not bind works (two veto sets) and are reported |
| Group-level check | `groupResidue` | constraint-checked union-find: a merge is refused if any cannot-link pair spans the two groups, and the refusal is reported with the blocking pair and its source |
| Order | `groupResidue` | edges in the order people made them (first `same` of the pair's current run). Latest assertion per pair wins. Row order never matters |
| Small change | `planResidueChanges` | each local work hosts at most one group (most overlap wins, greedy: rare ties can mint an extra local work where a maximum-weight matching would not); unmatched groups get a new local work + `works` projection row; emptied local works are kept |
| Receipts | `deriveResidueGroups` | one `identity_events` row per changed group, `group_merge` or `group_split`, `listing_id` NULL, `local_work_id` = host, `actor` = `path-c-residue@2` (@1 unioned the vetoes of every stored row), manifest = assertion ids, cannot-links (a work-veto row's edition vetoes too, as `edition_vetoes`), refused merges, prior groups |
| Idempotence | `deriveResidueGroups` | no change means no writes, not even an `ai_runs` row |
| Fences | `readInputs` | never writes assertions or evidence; never reads ref links for writing; skips `demo_split` local works and any group pinned by a `local_work`-kind assertion |

## Callers

WP-9A shipped `deriveResidueGroups` with no caller (its build log records that state). Since
WP-H3 it has two:

- **`assertIdentity`** (`worker/src/db/pathb.ts`, the one assertion write path). A
  listing↔listing assertion runs the derivation in the same transaction. A residue listing's
  `local_work` `same` is written as a listing↔listing `same` against a member of that local work,
  so it goes through the group check and pins nothing. Decision 40 routes an unlinked or
  ref-linked listing the same way (it is minted a singleton first), and a listing↔listing
  `same` mints any unlinked endpoint (§16.6 item 38).
- **The cron sweep** (`worker/src/db/sweep.ts`, step 1c). It enqueues one `residue_regroup` task
  when listing↔listing input is newer than the last residue receipt and the last completed
  regroup, and the claim loop runs the derivation for it.

Both callers are exercised on real Postgres by the gate's routing and sweep checks (below).

**The veto input's producer** (§16.6 item 11): `resolveListingPathB` (the `pathb_resolve`
task, and the resolve RPC) scores a listing with no reference link against up to
`RESIDUE_BLOCK_K` (10) other non-reference listings, through the same `pathb_bands` call as
the edition evidence, and writes `candidate_listing_id` evidence. A work veto in those bands
is a cannot-link here while it sits in the pair's newest row; a proposed newest row appears in the
review band, which asserts it with `candidate_kind = 'listing'`. The bands carry
`bands_recipe` (`pathb.ts` `LISTING_BANDS_RECIPE`): when the comparison changes, the recipe is
bumped and sweep step 1d re-scores every pair whose newest row carries another one
(`rescoreResiduePairs`), so a veto the new comparison no longer produces stops binding. 9B calls
`rescoreResiduePairs({ all: true })` after a reference refresh, which can change alias data.

## Running the gate

```bash
# once: the gate bundles with the repo's esbuild
npm ci
# the python needs psycopg 3
RESIDUE_GATE_BOOTSTRAP=1 RESIDUE_GATE_PYTHON=/path/to/venv/bin/python \
  scripts/residue/run_gate.sh
```

With `RESIDUE_GATE_BOOTSTRAP=1` the wrapper initdb's a scratch cluster under
`RESIDUE_GATE_PGDATA` (default `${TMPDIR}/sb-wp9a-pg`), on 127.0.0.1:55431 over TCP only,
and stops it on exit. Without it, point `RESIDUE_GATE_ADMIN` at your own scratch cluster.
The gate drops and recreates `sb_wp9a_gate` and `sb_wp9a_gate_b` … `sb_wp9a_gate_e` and refuses
any non-local host. Postgres binaries: `RESIDUE_GATE_PGBIN` (default Homebrew `postgresql@18`).

The gate runs the real `residue.ts`, and its two callers (`pathb.ts` `assertIdentity` and
`sweep.ts` `runSweep`), through the real `db/client.ts` (postgres.js). It bundles
`derive_driver.ts` with esbuild and applies **all** migrations in filename order.
Only these labelled substitutions are made, and the gate prints their counts:
S1 skips the `vector` extension, S2 makes vector/halfvec columns `real[]`, S3 skips hnsw
indexes. P1 is a prelude that creates the Supabase-provided `anon` / `authenticated` roles
and a stub `rls_auto_enable()`.

If the bootstrap start fails with "postmaster became multithreaded during startup", set
`LC_ALL=en_US.UTF-8` (any valid locale) before running.

Checks 1–18 are WP-9A's grouping checks. Checks 19–30 are WP-H3's routing and sweep checks,
folded in by WP-H4 on a third fresh database (`sb_wp9a_gate_c`). Checks 31–37 are decision
40's: both halves (unlinked, #98; ref-linked, #102) on a fourth fresh database
(`sb_wp9a_gate_d`). Checks 38–46 are items 11 and 38's on a fifth (`sb_wp9a_gate_e`): the
resolve pass (sweep with Path B on) writes the listing↔listing evidence, its work veto refuses a
merge, and the review band's `listing` assertions mint and suppress. Checks 47–50 are the
latest-wins phase's, on the same database: a corrected author plus a full re-score lifts a stale
veto (47), a stale-recipe row drives sweep step 1d once (48), the review band shows only a pair's
newest row (49), and a ref `same` then `not_same` on the same work unlinks (50, item 41).

Expected result: `WP-9A gate: 50/50 PASS`.
