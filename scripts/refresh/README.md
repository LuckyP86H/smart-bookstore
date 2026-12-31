# scripts/refresh: snapshot-refresh drill (WP-9B)

Plan: `docs/P4-BOOKS-FINAL-PLAN.md` §3.6, §4.2 step 8, §9 Step 10. Build log:
`docs/PHASE-REFRESH-DRILL-BUILD-LOG.md`.

A newer Open Library slice arrives; every listing's identity is derived again; no assertion is lost.

| File | Job |
|---|---|
| `apply_snapshot.py` | Applies the newer slice to the reference tables, in place, in one transaction |
| `refresh_driver.ts` | Re-derives every listing through the real Worker code (Path A, assertions, Path B, pairs, residue groups) |
| `drill.py` | Runs both, checks the gate properties, writes the diff report |
| `simulate.py` | Makes a **simulated** newer slice from a real one. Its edits are invented |
| `gate.py`, `run_gate.sh` | The gate on scratch Postgres |

**Scratch databases only.** Every entry point refuses a host other than `127.0.0.1` / `localhost`,
and refuses to run while `PGHOSTADDR` or `PGSERVICE` is set, since either can redirect a local URL.
Refreshing the live database is not supported and needs the owner's decision.

## Why the refresh is in place

Assertions, evidence, links and receipts name reference rows by database id, and `assertions` has
no foreign key. So a row keeps its id for as long as its Open Library key exists:

| The row is… | What happens |
|---|---|
| in both slices | updated, stamped with the new snapshot id |
| new | inserted |
| gone, but something names it | kept, still stamped with the old snapshot id ("retired") |
| gone, and nothing names it | deleted (authors are always kept) |

Loading the new slice beside the old one does not work: `isbn_index` is not scoped by snapshot, so
every shared ISBN names two editions and Path A calls it ambiguous. The gate shows this.

A work whose title, authors or first ten subjects changed loses its embedding, because the vector
describes the old text. `drill.py` reports how many (`vectors_cleared`). Re-embedding is a separate step.

## Running it

```bash
# scratch cluster, as for the residue gate (port 55431)
export RESIDUE_GATE_PYTHON=/path/to/venv/bin/python   # psycopg 3, pyarrow
scripts/refresh/run_gate.sh &                         # 30 checks, about 5 s
scripts/refresh/run_gate.sh --slice "$DATA_DIR" &     # 8 checks, about 25 s
wait
```

With a real newer slice (built by `scripts/catalogue`), on a scratch database that already holds the
old slice, listings and assertions:

```bash
python scripts/refresh/drill.py --data-dir "$NEW_DATA_DIR" \
  --database-url postgres://postgres@127.0.0.1:55431/scratch --report diff.md
```

## Limits

- The slice selection may drop a work that a listing uses, because it samples. Such rows are kept as
  retired and listed in the report. They look the same as works Open Library merged or deleted.
- No network. On an ISBN-index miss, Path A normally asks Open Library which edition the ISBN names.
  Here the answer is the edition already linked, so the link is re-checked against the refreshed row.
  If that edition moved to another work, the relink receipt says `source: open_library`.
- Listings in a running reversibility demo (`demo_split`) are skipped and counted.
