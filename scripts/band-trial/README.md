# Band trial (WP-J1)

Jev ranks the live review band offline, and the owner's own band decisions score it (plan §16.3 J1). It is read-only against live and never links anything.

```bash
set -a; source "$HOME/Library/Application Support/bookstore/secrets.env"; set +a
export DATA_DIR=<repo>/temp/smart-bookstore-seed-data
python scripts/band-trial/trial.py --dry-run     # print the Jev requests; no call, no spend
python scripts/band-trial/trial.py               # ask Jev, log, score
python -m pytest scripts/band-trial              # offline tests
```

- **Wording** lives only in `questions.py`. Its hash goes into every log line. Tune it on B-mask, never on shelf items.
- **Decisions** are in `trial.decide`: a band is settled when one work is a clear yes (≥ 0.7) and the rest clear no (≤ 0.3), settled-none when nothing fits, and otherwise unsettled.
- **Record:** `$DATA_DIR/out/band_trial/runs.jsonl`. With `LANGSMITH_API_KEY` set, each Jev call is mirrored to the LangSmith project `smart-bookstore-j1`.
- **Spend cap:** $5 across runs (owner, 2026-11-29), kept in `spend.json`. The run stops before a call that would start over the cap.

## Tuning the wording (`tune.py`)

Cases come from the live reference, never the shelf: a reference edition typed in as a listing (full, or title and author only), its live band proposals, and its own edition hidden from the candidates (B-mask). B-open removes the true work as well. Every variant in `questions.VARIANTS` is asked side by side in one request over the same state, and each answer records `questions_hash` and `state_recipe` (edition order, `MAX_WORKS`, `EDITIONS_PER_WORK`), as `trial.run`'s log does.

```bash
python scripts/band-trial/tune.py build --n 300            # set 1 ("tune")
python scripts/band-trial/tune.py --set r2 build --n 300   # a fresh set: one edition per book, no book from earlier sets
python scripts/band-trial/tune.py prune                    # drop cases whose proposals hold an OL twin
python scripts/band-trial/tune.py ask v0 v1 --split tune
python scripts/band-trial/tune.py report --split holdout --show wrong [--work-disjoint]
```

- **Splits.** Set 1 split by edition-id hash, so 10 of its 261 books had editions on both sides; `--work-disjoint` leaves those out. Later sets split by work-id hash.
- **Adjudication.** Duplicates that `is_twin` cannot see (a translated title, say) are found by reading and listed with their reason in `label_noise.json`. `report` prints raw wrong and adjudicated wrong side by side; a wrong "none" is never noise.

**Set 1 (2026-11-30, LangSmith `smart-bookstore-j1-tune`):** v1 is live.

| Split | v0 settled | v0 wrong raw / adjudicated | v1 settled | v1 wrong raw / adjudicated |
|---|---|---|---|---|
| tune (167) | 81% | 0 / 0 | 90% | 0 / 0 |
| holdout (166) | 82% | 4 / 3 | 89% | 4 / 1 |
| holdout, work-disjoint (154) | 82% | 4 / 3 | 88% | 4 / 1 |

Showing each work's editions in Path B's order rather than oldest-first fixed v0's two tune misses. v1's one adjudicated holdout miss is a generic "Sudoku Puzzle Book" from another publisher, a case the owner's band review exists for.
