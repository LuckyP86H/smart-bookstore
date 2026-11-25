# B-photo scorer

`score.py` implements the rules in `research/b-photo/PREREGISTRATION.md`
(plan §7.1, §7.3 and §7.4). It is offline and pure. It makes no network
calls and no model calls.

Python: the catalogue data venv. The scorer imports
`scripts/catalogue/{build_isbn_map,enzh_eval,facets}`, so it needs
duckdb, pyarrow, numpy, opencc and pypinyin. pytest is needed only for
the tests.

```sh
# Score a run: truth = WP-S1 capture CSV, answers = JSONL from the runner (WP-8D)
python scripts/photo/score.py score --truth capture.csv --answers answers.jsonl \
    --out results.json [--candidate jev] [--fallback workers_ai_vision]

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
```

- Scored fields: `isbn13`, `publisher`, `year`, `edition_statement`,
  `printing_line`, `unified_book_number`, `edition_key`, `work_key`.
- Measurement fields (§7.3): `candidates_raw`, `candidates_sent`,
  `subrequests`.
- Only `attempt: 1` is scored. Later attempts are counted, not scored.
- To claim "not printed", write `"value": null`. A missing row scores
  `no_answer` and is never exact.

Importable: `score_field`, `isbn_self_grade`, `load_truth`,
`load_answers`, `score`, `decide`, `iou`, `DecisionParams`.
