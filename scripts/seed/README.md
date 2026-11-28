# scripts/seed — P4 Step 3 seed load + Step 4 Path A gate

What lives here:

| File | What it does |
| --- | --- |
| `load_slice.py` | Loads the PR 1 Open Library slice into PR 2's reference schema: `ref_authors`, `ref_author_aliases`, `ref_works`, `ref_editions`, the slice-scoped `isbn_index`, and the `works` display projection. |
| `generate_synthetic.py` | Creates the synthetic demo stores/listings on top of the loaded slice (every row `is_synthetic = true`). |
| `link_seed.ts` | Runs the Worker's own Path A linker over the seed listings (they were inserted directly, bypassing `AddBook`). Safe to re-run: listings that already have evidence for their ISBN are skipped (see below). |
| `run_gate.sh` | The full local gate: fresh scratch DB → all migrations → loader ×2 → generator → linker → assertions → spot joins → the real `GetWork` RPC → the real-DB F3 rollback check. |
| `assertions.sql` | SQL gate assertions (counts, link lineage, lying-ISBN demotion, archetypes, `ai_runs` jsonb-object checks, the F1 security-invoker probe). |
| `spot_joins.py` | Independent recomputation from PR 1's artifacts (B-mask spot joins, isbn_index total, synthetic ISBN resolution, rejected-ISBN count). |
| `verify_workpage.ts` | Drives the production `GetWork` RPC against the seeded DB and checks the merged shape. |
| `verify_f3_rollback.ts` | Proves F3 option C against the real DB: a forced link failure inside the shipped linker leaves exactly one finished `error` ai_run and zero links. |
| `make_gifs.py` + `gifs/` | Terminal-replay GIFs 01–04 rendered from the real gate logs (footer-labelled as replays, not live captures). `05-workpage-demo.gif` is NOT produced by `make_gifs.py` — it is a real Playwright capture (see below). |

Gate replays (rendered from the real run logs — not live captures):

- [01 — loader counts, run 1 + the inserted=0 re-run](gifs/01-loader-counts.gif)
- [02 — synthetic seed + Path A linking outcomes](gifs/02-seed-and-link.gif)
- [03 — assertions, spot joins, GetWork RPC, gate verdict](gifs/03-gate-verdicts.gif)
- [04 — the vitest suite](gifs/04-test-suite.gif)

And one real screen capture (NOT a terminal replay):

- [05 — WorkPage demo](gifs/05-workpage-demo.gif) — frames captured
  by Playwright/Chromium from a real local run (production frontend
  build + production Connect router + the seeded gate DB, fixture
  credential double for login): grid → click a linked title → work
  page with demo badges. Only linked titles render as buttons
  (6 of the 8 seed listings); cover images are blank in the capture
  because the sandbox proxy blocks `covers.openlibrary.org` from
  Chromium — the flow, badges and edition attribution are the
  evidence. (PR #67 fix round item 10, 2026-11-16.)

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

## Path A, the prefill, and GetWork (Step 4, in the Worker)

- `AddBook` links each new listing after its P3-parity upsert:
  canonical ISBN-13 → `isbn_index` → edition → work, gated by the
  lying-ISBN agreement guard (title/author must agree with the edition
  the ISBN names; disagreement records rejected evidence and never
  auto-links; several agreeing candidates are proposed, never linked).
  A local-index miss falls back to **one** Open Library lookup
  (identified User-Agent, ≤3 req/s, memoised per isolate). Google Books
  is never an identity source.
- `LookupBookByISBN` (§4.6) answers in the order local index → Open
  Library → Google Books, and returns `source` + `attribution` +
  `description_transient` / `cover_transient`. Google-sourced
  description and cover are display-only and must never be stored.
- `GetWork` is a Worker-only RPC (Go parity is frozen at P3). It reads
  the `works` projection, `listing_links` and the ref tables; the work
  page shows the work, its editions and its offers across stores, with
  synthetic listings badged as demo data.

## Gate results

`scripts/seed/run_gate.sh` applies every file in `supabase/migrations/`
to a fresh scratch database, then runs the loader twice, the generator,
the linker, `assertions.sql`, the spot joins, the real `GetWork` RPC and
the real-DB F3 check. Last recorded run (2026-11-16, PostgreSQL 16.15 +
pgvector 0.8.0, pushed commit `82155f9`): **11 passed, 0 failed** —
loader counts equal the manifest, the re-run inserted 0, links 6 /
demotion 1 / no-ISBN skip 1 over the 8 archetype listings, assertions
9/9, spot joins 12/12, `verify_workpage` and `verify_f3_rollback` PASS.
That run applied the 9 migrations that existed then. The full record,
including the fix rounds, is in `docs/PR3-BUILD-LOG.md`.
