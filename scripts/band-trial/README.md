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

Cases come from the live reference, never the shelf: a reference edition typed in as a listing (full, or title and author only), its live band proposals, and its own edition hidden from the candidates (B-mask). B-open removes the true work as well. Cases split by edition-id hash into `tune` and `holdout`, and every variant in `questions.VARIANTS` is asked side by side in one request over the same state.

```bash
python scripts/band-trial/tune.py build --n 300
python scripts/band-trial/tune.py prune
python scripts/band-trial/tune.py ask v0 v1 --split tune
python scripts/band-trial/tune.py report --split tune --wrong
```

**Result (2026-11-30, LangSmith `smart-bookstore-j1-tune`, $0.03 in all):** v1 is live. Cases with Open Library twins (one book kept as two works) are dropped, and the three such cases found on holdout by reading (two Odyssey, one Jane Eyre) are counted as label noise.

| Split | v0 settled | v0 real wrong | v1 settled | v1 real wrong |
|---|---|---|---|---|
| tune (167) | 81% | 0 | 90% | 0 |
| holdout (166) | 82% | 3 | 89% | 1 |

Showing each work's editions in Path B's order rather than oldest-first fixed v0's two tune misses. v1's one holdout miss is a generic "Sudoku Puzzle Book" from another publisher, a case the owner's band review exists for.
