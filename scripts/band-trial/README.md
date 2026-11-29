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
