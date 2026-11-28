# Schema gate harness — P4 Step 2 (PR 2)

Rehearses the P4 schema migrations against a scratch Postgres and proves
they behave, before anything is applied to the real Supabase project.
The harness is bash + `psql` for the schema half (decision D-R3 in
`docs/PR2-BUILD-LOG.md`: no Docker in the rehearsal environment, and
the repo's vitest suite never opens a database); the same script also
runs `npm test` once at the end and captures it to `npm-test.log`, so
every log the GIF renderer consumes comes from one harness run.

## How to run it

Prerequisites: a reachable Postgres 16 with **pgvector ≥ 0.8**
(`halfvec` support) and **pg_trgm** available, and a role that can
create databases. The server is scratch — the harness creates and may
drop `sb_p4_fresh` / `sb_p4_live` on it.

```sh
# connection via standard libpq environment:
PGHOST=localhost PGPORT=5432 PGUSER=postgres \
  scripts/schema/run_gate.sh

# …or pass an admin connection string as the first argument:
scripts/schema/run_gate.sh 'postgres://postgres@localhost:5432/postgres'

# choose a log directory (default scripts/schema/gate-logs/):
GATE_LOG_DIR=/tmp/p4-gate-logs scripts/schema/run_gate.sh

# force a from-scratch rehearsal even if a previous run completed:
GATE_FRESH=1 scripts/schema/run_gate.sh

# prove the rejection-probe guards bite (own throwaway DB, same
# connection conventions):
scripts/schema/negative_test.sh
```

Exit code is 0 only when every gate step passes. Per-step output lands
in the log directory: `fresh-setup.log`, `live-setup.log`,
`assertions-fresh.log`, `assertions-live.log`, `fixture-assertions.log`,
`dimensions.log`, `npm-test.log`, `noop-rerun.log`, and the running
`gate.log`. Every per-run log is truncated at the start of a run, so
the log directory always holds exactly the latest run's output —
nothing accumulates across runs.

## Watch it run (replays)

Terminal replays rendered from the real run logs of the 2026-11-15 gate
run (PostgreSQL 16.15 + pgvector 0.8.0, scratch cluster; the PR #63
pre-merge nit-pass run — 8/8 steps, 33 individual PASS lines) — each GIF
carries the disclosure in its footer; regenerate with
`GATE_LOG_DIR=<log dir> python3 scripts/schema/make_gifs.py`
(Pillow pinned in `scripts/schema/requirements.txt`).

- ![Migrations applied to a fresh database](gifs/01-migrations-fresh.gif)
- ![Migrations rehearsed on the live-equivalent schema](gifs/02-migrations-live-rehearsal.gif)
- ![Fixture assertions and the dimension test](gifs/03-fixtures-and-dimensions.gif)
- ![Full test suite](gifs/04-test-suite.gif)
