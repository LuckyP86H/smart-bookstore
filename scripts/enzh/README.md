# PR 7 — EN/ZH stratum: gate + B-shelf harness

## Postgres gate

`gate.py` (runner: `run_gate.sh`) proves the SQL-level parts of
PR 7 on the scratch Postgres cluster (the data dir's
`pg_bootstrap.sh`; never live): the shared `pathb_compare.sql`
applies verbatim, the §3.2 rule-3 trigram/embedding fold behaves,
OpenCC-before-trigram holds end to end at SQL level, and the
serving alias/pinyin lookup shapes from `worker/src/db/pathb.ts`
find the right author. PR 7 adds no migration (see the build log),
so the gate uses labelled replicas in the PR 5/6 pattern.

## B-enzh evaluation

`scripts/catalogue/enzh_eval.py` executes B-enzh against the frozen
PR 4 model with a per-witness ablation ladder and Wilson 95%
intervals, and writes `out/enzh_results.json` in the data dir. See
its module docstring for the protocol.

## B-shelf — PENDING OWNER DATA

B-shelf (~150 hand-checked books from the owner's own shelf,
including ISBN-less and pre-1987 Chinese items) is owner-provided
data (plan §10 item 6). It has NOT been provided, so PR 7 does not
execute it and fabricates nothing. What a future run needs is one
step:

1. The owner enters the shelf as a store (the §4.4 path) or hands
   over an equivalent list; it is converted to a case file with
   the benchmark case columns (`case_id, title, subtitle,
   author_keys, publish_year, publishers, number_of_pages,
   languages, true_edition_key, true_work_key, isbn_masked`) plus
   the optional `unified_book_number` column the PR 7 machinery
   already reads, and written to
   `$DATA_DIR/parquet/benchmarks/b_shelf.parquet`.
   For hand-checked local works (the pre-1987 items that resolve
   or rest as local works BY DECISION, §9 Step 8), `true_work_key`
   names the OL work when one exists and is null when the decided
   answer is "no reference work".
2. Run `enzh_eval.py` — it detects `b_shelf.parquet` automatically
   and evaluates it through the same code path as B-enzh (same
   variants, same intervals), replacing the
   `PENDING OWNER DATA` marker in `out/enzh_results.json`. One
   adaptation is owed at that point, recorded here so it is not
   forgotten: null-true-work cases need the absent-answer
   treatment (their correct outcome is "no link proposed above
   threshold", B-open style), which the current per-case top-1 /
   recall accounting does not special-case.
3. Report the B-shelf section of the build log from that output.

Until step 1 happens, every B-shelf number in PR 7's records is
the marker above, not a measurement.
