# scripts/seed — P4 Step 3 seed load + Step 4 Path A gate

`load_slice.py` loads the PR 1 Open Library slice into the reference schema,
`generate_synthetic.py` adds synthetic demo listings (every row `is_synthetic = true`),
`link_seed.ts` runs the Worker's Path A linker over them, and `run_gate.sh` is the full
local gate on a scratch database. Build log: `docs/PR3-BUILD-LOG.md`.

## Live status and the owner's steps

Done on live (as recorded on 2026-11-25): P4 migrations
`130000`–`130500` (including `130500`, the F1 fix that recreates
`review_aspects_queue` WITH `security_invoker = true`) and the reference
slice, loaded by `load_slice.py` on 2026-11-21. The remaining steps, including the synthetic listings
below, are in order in `scripts/live-apply/RUNBOOK.md` (step S6).

### Running the loader

Needs the PR 1 data venv plus `pip install "psycopg[binary]"`. Use your
own connection string (Supabase dashboard → Connect); it never goes
through chat or any file.

```sh
DATA_DIR=<dir holding parquet/ + out/> \
DATABASE_URL=<your Supabase connection string> \
    <data-dir>/venv/bin/python scripts/seed/load_slice.py
```

Expected report (snapshot `ol-2026-11-13`): `ref_authors` 5,070 ·
`ref_author_aliases` 21,597 · `ref_works` 4,993 · `ref_editions` 20,000
· `isbn_index` 13,940 · `works` projection 4,993, ending in
`RESULT: PASS`. The loader only inserts rows that are absent, so a
re-run inserts 0 rows and an interrupted run is safe to repeat. It does
**not** fill `ref_authors.pinyin_key` on rows that already exist; that
is `scripts/live-apply/backfill_pinyin.py`.

### Synthetic demo listings (staging only)

```sh
DATA_DIR=<same> DATABASE_URL=<same> \
    <data-dir>/venv/bin/python scripts/seed/generate_synthetic.py --staging
# then link them with the shipped Path A code:
npx esbuild scripts/seed/link_seed.ts --bundle --platform=node \
  --format=esm --outfile=scripts/seed/.link_seed.bundle.mjs
DATABASE_URL=<same> node scripts/seed/.link_seed.bundle.mjs
```

- The generator refuses to run without `--staging` (or
  `SEED_STAGING_CONFIRM=staging`), because it writes to whatever
  `DATABASE_URL` names. Re-running it without `--reset` is a no-op;
  `--reset` removes what it created.
- The seed stores are data fixtures and **cannot log in**: their
  password record is the plaintext `seed-password`, which the Worker
  rejects as a malformed record. The login accounts come from
  `npm run seed:cloud` (see `DEPLOY.md`).
- The generator picks its anchors from the loaded slice (the work with
  the most editions becomes the multi-store hub) and prints every pick.
- `link_seed.ts` is safe to re-run. Listings with a link, and listings
  that already have evidence for their ISBN (the demoted and ambiguous
  ones), are skipped and counted; listings whose earlier attempt wrote
  nothing are retried.

## What the loader guarantees

- **Counts equal the manifest exactly** — works 4,993, editions
  20,000, authors 5,070 — or the script exits non-zero. The
  `isbn_index` cut (13,940 rows) is slice-scoped per plan §4.2 step 3
  (the full 37M-row ISBN map stays off-database) and cross-checks
  exactly against PR 1's independent `isbn_map.parquet`.
- **Every reference row carries the snapshot id** (`ol-2026-11-13`,
  derived deterministically from the manifest's `generated_at`;
  override with `SNAPSHOT_ID`).
- **29 slice ISBNs fail checksum validation and are skipped** — the
  loader reports the count rather than hiding it; their editions
  still load, just without index rows. (Fix round: the count is now
  also asserted — `spot_joins.py` recomputes it from the slice and
  the gate fails if it is not exactly 29; likewise the alias total
  21,597 is asserted in `assertions.sql` §1 and the B-mask spot-join
  count is asserted to be exactly 12.)
- **Idempotent**: insert-if-absent on the schema's own unique keys.
  Clean-replace was rejected on purpose: after listings link,
  `listing_links`/`evidence` reference editions and works with
  NO ACTION deletes, so a replace would fail; snapshot rows are
  immutable reference data anyway.
