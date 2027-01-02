# scripts/photo — B-photo benchmark

`run_benchmark.py` asks the models (WP-8D). `score.py` scores the answers
(WP-8A).

## Running the benchmark

Needs the catalogue venv, Node and `npm ci`. HEIC photos also need
`pip install pillow-heif`. How it works and why:
`research/b-photo/PROTOCOL.md`.

Try it on generated pages first. Only `run` needs a key:

```sh
python scripts/photo/run_benchmark.py rehearse /tmp/shelf
python scripts/photo/run_benchmark.py run /tmp/shelf/capture.csv --systems jev  # spends real Jev credit
python scripts/photo/run_benchmark.py verify /tmp/shelf/capture.csv
python scripts/photo/run_benchmark.py report /tmp/shelf/capture.csv
```

The real run, with `capture.csv` beside its `photos/` folder, kept outside
the repo (the photos carry EXIF; only `PHOTO_HASHES.json` is committed):

| Step | Command | Needs |
|---|---|---|
| While photographing | `check capture.csv --write-hashes`, then commit `PHOTO_HASHES.json` | – |
| Before paying | `shortlist capture.csv`: prints the best score any model could get | `DATABASE_URL` (only read) |
| Ask | `run capture.csv --rules-approved 2027-01-15` | `TYPESAFE_API_KEY`, `CLOUDFLARE_API_TOKEN` |
| Check | `verify capture.csv`: rebuilds every answer from the record, offline | – |
| Write up | `report capture.csv`: writes `research/b-photo/RESULTS.md` | – |

- `run` can be stopped and started again. It carries on where it was.
- A real `run` refuses to start while `check` reports problems, and
  before the pre-registered minima are met unless `--allow-incomplete`
  is passed. The spending limits are per run folder and estimated from
  token counts, so they are guardrails, not hard billing caps.
- It stops at $1 of Jev in all (`--max-usd`) and 6,000 Workers AI neurons a day
  (`--max-neurons`), which leaves the live site 4,000 of the free 10,000. Run it
  again the next day.
- The pair that decides is asked first. `--systems` leaves the extras out.
- Everything sent and answered is in `b-photo-run/`, which git ignores.

Tests: `python -m pytest scripts/photo -q`. The shortlist test also needs
`BPHOTO_TEST_DATABASE_URL`, a local scratch Postgres with the schema.

## The scorer

`score.py` implements the rules in `research/b-photo/PREREGISTRATION.md`
(plan §7.1, §7.3 and §7.4; amendment A1). It is offline and pure. It
makes no network calls and no model calls.

Python: the catalogue data venv. The scorer imports
`scripts/catalogue/{build_isbn_map,enzh_eval,facets}` and WP-S1's
`scripts/enzh/capture_to_cases.py` (the capture contract). So it needs
duckdb, pyarrow, numpy, opencc and pypinyin. pytest is needed only for
the tests.

```sh
# Score a run: truth = WP-S1 capture CSV, answers = JSONL from the runner (WP-8D)
python scripts/photo/score.py score --truth capture.csv --answers answers.jsonl \
    --out results.json [--candidate jev] [--fallback workers_ai_vision] \
    [--not-before 2026-11-26]

# One-off: ISBN self-grader vs every single-digit corruption of N real ISBN-13s
python scripts/photo/score.py selfgrade-check --parquet $DATA_DIR/parquet/slice_editions.parquet --n 1000

# Wilson 95% widths by n (the table in the pre-registration)
python scripts/photo/score.py n-table

# Tests (synthetic fixtures; no data dir needed)
python -m pytest scripts/photo/test_score.py -q
```

Answers JSONL, one object per line:

```json
{"system": "jev", "flow": "a", "case_id": "c001", "field": "isbn13", "value": "978-7-02-000220-7", "attempt": 1}
{"system": "jev", "flow": "a", "case_id": "c001", "field": "box_isbn13", "value": "0.10 0.72 0.62 0.76", "attempt": 1}
```

- Scored fields: `isbn13`, `publisher`, `year`, `edition_statement`,
  `printing_line`, `unified_book_number`, `edition_key`, `work_key`.
- Box fields (PR-5): `box_isbn13`, `box_unified_book_number`,
  `box_edition_statement`, `box_printing_line`. The value is
  `x0 y0 x1 y1` (or a 4-number list) as fractions of the upright image.
  These are scored by IoU against the capture CSV's `box_*` columns.
- Measurement fields (§7.3): `candidates_raw`, `candidates_sent`,
  `subrequests`.
- Only `attempt: 1` is scored. Later attempts are counted, not scored.
- To claim "not printed", write `"value": null`. A missing row scores
  `no_answer` and is never exact.
- Date proof (PR-10): photographed rows without a `captured_at` on or
  after `--not-before` are not scored. They are listed under
  `date_proof.excluded`.
- The template's `EXAMPLE*` rows are skipped (S1's rule) and counted in
  `inputs.example_rows_skipped`. Answer rows (scored or Box) whose
  `case_id` is not in the truth file are counted in `unknown_case_ids`.

Importable: `score_field`, `score_box`, `isbn_self_grade`, `load_truth`
(returns `(cases, date_proof, examples_skipped)`), `load_box_targets`, `load_answers`,
`score`, `decide`, `iou`, `DecisionParams`.
