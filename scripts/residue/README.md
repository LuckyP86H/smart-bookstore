# scripts/residue — Path C residue grouping gate (WP-9A)

Plan: `docs/P4-BOOKS-FINAL-PLAN.md` §3.1 (Path C), §3.2 rule 5, §3.6, §9 Step 10.
Code: `worker/src/db/residue.ts` (+ `residue.test.ts`). Build log: `docs/WP-9A-BUILD-LOG.md`.

## What the module does

| Concern | Where | Rule |
|---|---|---|
| Residue population | `readInputs` | `listing_links` of the "local alone" shape, membership status from `works.ts` `MEMBER_STATUS_SQL`, on local works `created_from = 'residue'` |
| Must-link | `groupResidue` | a listing↔listing `same` assertion (work level, or edition level, since same edition implies same work) |
| Cannot-link | `groupResidue` | a listing↔listing work-level `not_same`, or a **work** veto in listing↔listing evidence. Edition vetoes and edition-level `not_same` do not bind works (two veto sets) and are reported |
| Group-level check | `groupResidue` | constraint-checked union-find: a merge is refused if any cannot-link pair spans the two groups, and the refusal is reported with the blocking pair and its source |
| Order | `groupResidue` | edges in the order people made them (first `same` of the pair's current run). Latest assertion per pair wins. Row order never matters |
| Small change | `planResidueChanges` | each local work hosts at most one group (most overlap wins, greedy: rare ties can mint an extra local work where a maximum-weight matching would not); unmatched groups get a new local work + `works` projection row; emptied local works are kept |
| Receipts | `deriveResidueGroups` | one `identity_events` row per changed group, `group_merge` or `group_split`, `listing_id` NULL, `local_work_id` = host, `actor` = `path-c-residue@1`, manifest = assertion ids, cannot-links (a work-veto row's edition vetoes too, as `edition_vetoes`), refused merges, prior groups |
| Idempotence | `deriveResidueGroups` | no change means no writes, not even an `ai_runs` row |
| Fences | `readInputs` | never writes assertions or evidence; never reads ref links for writing; skips `demo_split` local works and any group pinned by a `local_work`-kind assertion |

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
The gate drops and recreates `sb_wp9a_gate` and `sb_wp9a_gate_b` and refuses any non-local
host. Postgres binaries: `RESIDUE_GATE_PGBIN` (default Homebrew `postgresql@18`).

The gate runs the real `residue.ts` through the real `db/client.ts` (postgres.js). It
bundles `derive_driver.ts` with esbuild and applies **all** migrations in filename order.
Only these labelled substitutions are made, and the gate prints their counts:
S1 skips the `vector` extension, S2 makes vector/halfvec columns `real[]`, S3 skips hnsw
indexes. P1 is a prelude that creates the Supabase-provided `anon` / `authenticated` roles
and a stub `rls_auto_enable()`.

If the bootstrap start fails with "postmaster became multithreaded during startup", set
`LC_ALL=en_US.UTF-8` (any valid locale) before running.

Expected result: `WP-9A gate: 18/18 PASS`.
