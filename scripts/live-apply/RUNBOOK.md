# Live-apply runbook (WP-L1) — the owner's ordered steps

This is the scripted form of the apply order in DEPLOY.md's section
"Database migrations and live data" (plan §16.1, §16.2 O8, WP-L2). **You run every
step. Nothing in this kit has touched the live database.** The scripts were
rehearsed on a scratch Postgres 18 cluster only (see
`docs/WP-L1-BUILD-LOG.md`).

Steps are marked **[dashboard]** (Supabase or Cloudflare web UI, no
credentials leave the browser) or **[terminal]** (your machine, your
connection string in `DATABASE_URL`), except for the re-embed.

## Before you start

- **The check you run after every step** is `verify_live.sql`. It is one
  read-only `SELECT`. Paste it into the Supabase SQL editor **[dashboard]**,
  or run it from a terminal in a read-only session:

  ```sh
  psql "$DATABASE_URL" -X -1 -v ON_ERROR_STOP=1 \
    -c 'SET TRANSACTION READ ONLY' -f scripts/live-apply/verify_live.sql
  ```

  `-1` wraps both in one transaction, and `SET TRANSACTION READ ONLY` makes
  it refuse writes. Don't use `PGOPTIONS` for this: the Supabase pooler drops
  startup options silently, so the session stays writable (checked
  2026-12-01).

  Every row shows `actual`, `expect_now` (the 2026-11-25 state),
  `flips_at` (the step below that changes it) and `expect_done`. After step
  *Sn*, every row whose `flips_at` is *Sn* or earlier should read
  `expect_done`, and every other row `expect_now`.
- **Run it once now (S0).** All 25 rows should show `actual = expect_now`.
  If any row differs, stop: the live state is not what plan §16.1 recorded,
  and the counts below no longer apply. (Last re-run read-only on
  2026-11-29: 25/25.)
- **Secrets live in one local file,**
  `~/Library/Application Support/bookstore/secrets.env` (folder mode 700,
  file mode 600), never in the repo or in chat. Add `DATABASE_URL`
  (Supabase dashboard → Connect → Session pooler), `PASSWORD_PEPPER` (S6)
  and, for an off-VM re-embed, `CLOUDFLARE_API_TOKEN` and
  `CLOUDFLARE_ACCOUNT_ID`. Load them into the shell you run the steps in:

  ```sh
  set -a; source "$HOME/Library/Application Support/bookstore/secrets.env"; set +a
  ```

  The scripts read them from the environment only and never print them.
  The `DATABASE_URL=...` prefixes below can then be dropped.
- **Python:** the PR 1 data venv (`pyarrow`, `psycopg[binary]`, `pypinyin`,
  `opencc-python-reimplemented`, per `scripts/catalogue/requirements.txt`).
  Below, `PY` is that venv's `python`, and `DATA_DIR` is the data dir that
  holds `parquet/` and `out/`.
- **The re-embed steps run on the VM or on your machine (WP-H2).** S2's
  `reembed_books.py --apply` and its re-run after S6 (S6r) reach Workers
  AI. On the VM they use the `custom.cloudflare` connector helper, as
  before. On your machine (no helper installed) they need a Cloudflare API
  token with Workers AI access in `CLOUDFLARE_API_TOKEN`: set it in the
  environment only, like `DATABASE_URL`, and never print it. The client
  sends it only to `api.cloudflare.com`. The dry run makes no Workers AI
  call, so it needs neither. Every other **[terminal]** step runs from
  your machine.
- **Where each step runs.** S1, S3, S7 and S8 run in a browser. The Mac's
  seed data dir (`temp/smart-bookstore-seed-data`, untracked) holds the
  slice and Wikidata parquet, so S4 and all of S6 run on the Mac (the
  harvest regenerates there with the expected 1,110 pinyin keys). S5
  needs PR 4's `out/ref_work_embeddings.parquet`, which only the VM has,
  so S5 and the re-embeds (S2, S6r) run on the VM. The pepper stays on
  the Mac.
- **Python scripts default to a dry run.** Run each one without `--apply`
  first. Compare its counts with the ones below, then re-run with
  `--apply`. `--apply` is one transaction, and a second `--apply` changes
  nothing.

## S1 — migration 130600 (Path B band functions + model row) **[dashboard]**

Supabase → SQL editor → paste `supabase/migrations/20261111130600_p4_pr5_pathb_online.sql`
→ Run. This was missing from every parked list before 2026-11-25. Path B
cannot serve against live without it.

- **Check:** V01 `true`, V02 `1`, V03 `1 / true` (the upper threshold is
  NULL, so Path B can only propose), V04 `true`, V05 `true`. Nothing else
  changes.
- **If it errors partway:** run verify first. On an already-applied
  database, a re-run fails at `create index idx_tasks_status_priority`
  ("already exists"). That error means S1 is done, not that it is broken.
- **Rollback (only if needed):** `drop function public.pathb_bands(text, double precision, double precision, text, integer, integer, text, text, text, integer, integer, text, text, boolean, boolean, boolean, boolean, text, text); drop function public.pathb_title_band(double precision, double precision); delete from public.model_versions where name = 'pathb-fs-round2'; drop index public.idx_tasks_status_priority; drop index public.idx_evidence_listing_outcome;`
  Then restore the two `assertions_*_kind_check` constraints without
  `'listing'`. That restore fails once any `listing` assertion exists. The
  rollback needs `PATHB_ONLINE_ENABLED` to be off first (set it to
  `"false"` in `wrangler.jsonc` and deploy; a dashboard-only edit lasts
  only until the next deploy).

## S2 — decide re-embed timing, then 130700 + `reembed_books.py` **[decision] → [dashboard] → [terminal]**

1. **Decision (plan §12, OPEN):** re-embed in the migration window, or
   apply the migration first (it NULLs every vector) and re-embed afterwards.
   `books` held 0 rows on 2026-11-25 (V21 `0 / 0`), so the `USING NULL`
   nulls nothing today, and the two options only differ if listings exist
   when you apply. Check V21 just before you apply.
2. **[dashboard]** SQL editor → paste
   `supabase/migrations/20261111130700_p4_pr5_embedding_switch.sql` → Run.
3. **[terminal]** (on the VM, or on your machine with
   `CLOUDFLARE_API_TOKEN` set for `--apply`; see "Before you start")
   ```sh
   DATABASE_URL=... PY scripts/pathb-online/reembed_books.py                                  # dry run
   DATABASE_URL=... CLOUDFLARE_ACCOUNT_ID=... PY scripts/pathb-online/reembed_books.py --apply
   ```
   With 0 books, both runs report `rows needing (re-)embedding: 0` and
   write nothing. The dry run is network-free: it prints
   `F7 probe: not run (dry run, ...)` and only reads `books`. `--apply`
   makes one F7 probe call first, before it opens the database; a wrong
   dimension aborts with `F7 ABORT` and nothing written.
- **Check:** V06 `vector(1024) (1024)`, V07 `4`, V08 `0`.
- **Re-run after S6 (step S6r):** S6 inserts 8 listings with NULL
  embeddings. Run `reembed_books.py --apply` again after S6 (V08 then reads
  `8`). It is idempotent by text hash.
- **Rollback:** this cannot be undone for vectors: 384-d vectors that
  were nulled cannot be recovered, and on 2026-11-25 there were none. The
  type can be switched back (`drop index public.idx_books_embedding; alter table public.books alter column embedding type extensions.vector(384) using null;`
  then recreate the HNSW index and drop the four provenance columns). The
  current Worker code expects 1024, so a type rollback also means a code
  rollback.

## S3 — migration 130800 (creations) **[dashboard]**

SQL editor → paste `supabase/migrations/20261111130800_p4_pr6_work_pages.sql` → Run.

- **Check:** V09 `true`, V10 `true`.
- **Rollback:** `drop table public.creation_members; alter table public.identity_events drop column creation_id;`
  then restore `identity_events_event_type_check` without the two
  `creation_*` types, then `drop table public.creations;`. This fails
  once creation events exist; delete them first.

## S4 — backfill `ref_authors.pinyin_key` **[terminal]**

The PR 7 harvest must be in `$DATA_DIR/out/enzh_author_aliases.parquet`. If
it is not, regenerate it, which is deterministic and offline:
`PY scripts/catalogue/harvest_wikidata_aliases.py --data-dir "$DATA_DIR"`.
It should print `alias_rows 7983`, `authors_with_pinyin_key 1110`.

```sh
DATA_DIR=... DATABASE_URL=... PY scripts/live-apply/backfill_pinyin.py           # dry run
DATA_DIR=... DATABASE_URL=... PY scripts/live-apply/backfill_pinyin.py --apply
```

- **Expected dry run** (measured on the scratch replica of the live state):
  `before: total=5070 already_set=0 would_update=1109 no_key=3961 conflicts=0 harvest_keys_not_in_db=0`.
- **Expected apply:** `updated: 1109`, then
  `after: total=5070 already_set=1109 would_update=0 no_key=3961 ...`. A
  second `--apply` prints `updated: 0`.
- **Check:** V12 `5070 / 1109`.
- **Rollback:** every key was NULL before this step (V12 `5070 / 0`), so
  `update public.ref_authors set pinyin_key = null where source = 'openlibrary' and snapshot_id = '<snapshot_id>';`
  restores the exact prior state. Use the `snapshot_id:` line the dry run
  printed (`ol-2026-11-13` on 2026-11-25, V19).

## S5 — write the PR 4 work vectors into `ref_works.embedding` **[terminal]**

Zero neurons: the script only copies PR 4's existing
`$DATA_DIR/out/ref_work_embeddings.parquet` and makes no API call. Before
it connects, it refuses any parquet whose model is not `@cf/baai/bge-m3`,
whose recipe is not `work-v1:title+author_names+subjects[:10]`, or whose
vectors are not 1024-d. Those values are read from
`scripts/catalogue/embed_works.py`. It also checks `out/embed_run.json`
when that file is present.

```sh
DATA_DIR=... DATABASE_URL=... PY scripts/live-apply/write_ref_vectors.py           # dry run
DATA_DIR=... DATABASE_URL=... PY scripts/live-apply/write_ref_vectors.py --apply
```

- **Expected dry run:** `parquet: 4993 rows, model=@cf/baai/bge-m3 ... dim=1024 (validated)`
  and `before: total=4993 already_set=0 would_update=4993 no_vector=0 set_other_model=0 parquet_keys_not_in_db=0`.
  If `would_update` is not 4993, stop and compare against `embed_run.json`'s
  `rows`.
- **Expected apply:** `updated: 4993`, `after: ... already_set=4993 would_update=0`.
  A second `--apply` prints `updated: 0`.
- **Check:** V13 `4993 / 4993`, V14
  `@cf/baai/bge-m3|work-v1:title+author_names+subjects[:10] = 4993`.
- **Rollback:** `update public.ref_works set embedding = null, embedding_model = null, embedding_recipe = null, embedding_text_hash = null, embedded_at = null where source = 'openlibrary' and snapshot_id = '<snapshot_id>' and embedding_model = '@cf/baai/bge-m3' and embedding_recipe = 'work-v1:title+author_names+subjects[:10]';`
  Use the `snapshot_id:` line the dry run printed, so a later snapshot
  written with the same model and recipe is left alone.

## S6 — seed accounts, synthetic listings, link them **[terminal]**

**First, the pepper [dashboard].** The Worker has no secrets yet, and
`seed:cloud` hashes the passwords with the same pepper the Worker checks
them against. Generate one value and use it in both places:

1. Append a fresh value to `secrets.env`, without printing it:
   `printf 'PASSWORD_PEPPER=%s\n' "$(openssl rand -base64 48)" >> "$HOME/Library/Application Support/bookstore/secrets.env"`,
   then load the file again.
2. Cloudflare → Worker `smart-bookstore` → Settings → Variables and
   Secrets → add `PASSWORD_PEPPER`, type **Secret**, with that value
   (copy it from the file, never through chat). Or, from a machine logged
   in to Wrangler: `printf %s "$PASSWORD_PEPPER" | npx wrangler secret put PASSWORD_PEPPER`.
   This fails (400) while a branch preview has uploaded a newer, undeployed
   version. Re-run the latest production build of `main` first (Workers
   Builds → Retry), so the newest version is the deployed one.
   Close `secrets.env` in any editor before appending to it: an editor that
   saves an older copy drops the new line.

Then the commands in DEPLOY.md ("One-time setup", step 4) and
`scripts/seed/README.md` ("Synthetic demo listings"), in this order:

```sh
# 1. the three cloud accounts (PBKDF2 records; the pepper equals the Worker secret)
DATABASE_URL=... PASSWORD_PEPPER=... npm run seed:cloud
# 2. synthetic stores/listings (staging-only data, is_synthetic = true)
DATA_DIR=... DATABASE_URL=... PY scripts/seed/generate_synthetic.py --staging
# 3. link them with the Worker's own Path A code
npx esbuild scripts/seed/link_seed.ts --bundle --platform=node \
  --format=esm --outfile=scripts/seed/.link_seed.bundle.mjs
DATABASE_URL=... node scripts/seed/.link_seed.bundle.mjs
```

- **Check:** V20 `7 / 4`, V21 `8 / 8`, V22 `1`, V23 `1`, V24
  `automatic = 6`, V25 `auto_linked = 6; rejected >= 1`. These are the seed
  gate's numbers on the same slice. The generator picks its anchors from the
  loaded slice, so read its printed picks if a count differs.
- **S6r — then re-run `reembed_books.py --apply`** (on the VM or with
  `CLOUDFLARE_API_TOKEN`; S2 note):
  V08 `8`.
- **Rollback:** `PY scripts/seed/generate_synthetic.py --staging --reset`
  removes the seed stores and listings with their sales, reviews, links and
  events. `ai_runs` rows survive with `listing_id` NULL, by design. To
  remove the cloud accounts:
  `delete from public.stores where username in ('merchant1','merchant2','customer');`
  This fails if they own listings or sales.

## S7 — redeploy staging + flags **[dashboard]**

1. No code deploy is needed: since 2026-11-28 Workers Builds deploys
   `main` on every merge. Check that Deployments shows the latest `main`
   commit as live.
2. Flags: `PATHB_ONLINE_ENABLED=true` (PR 5 Path B serving) and
   `WORK_DEMO_ENABLED=true` (PR 6 demo) now ship in `wrangler.jsonc`
   (2026-11-30), so nothing to set. Flags set only in the dashboard were
   dropped by a later merge after a preview upload. The `*/15 * * * *` cron ships in `wrangler.jsonc`.
3. **Measure cold start** on the first request (plan §16.4 item 10:
   opencc-js against the 1 s startup limit).

- **Check (no SQL):** `curl -s -o /dev/null -w '%{http_code}' https://smart-bookstore.paulxu155.workers.dev/`
  returns `200`. A read-only Connect POST with a seeded account's
  credentials, for example `GetAvailableBooks`, returns `200` (without
  credentials it returns `401`).
  `verify_live.sql` is unchanged by this step. Run it once more to confirm.
- **Rollback:** set both vars to `"false"` in `wrangler.jsonc` and deploy
  (the durable kill switch; a dashboard-only edit lasts only until the
  next deploy), or roll back to the previous deployment in the
  Deployments tab.

## S8 — staging gates parked since PRs 3/5/6 **[dashboard / browser]**

- **Step 4 (PR 3):** GetWork's not-found path, `LookupBookByISBN`'s public
  path (local index → Open Library → Google Books, with Google-sourced
  fields marked transient), and grid → work page for the 6 linked seed
  titles.
- **Step 6 (PR 5 log, parked item 4):** add an ISBN-less book as a
  merchant. It should get ranked candidates in one round trip. Work the
  review band: nothing auto-links, because V03's upper threshold is NULL.
- **Step 7 (PR 6 log):** grid → work page → buy from a non-first offer.
  Then split and rejoin with the reversibility demo, which only moves
  synthetic listings with no assertions.
- **Done when** (WP-L2 gate): V01–V14 read `expect_done` (V08 after S6r), staging POSTs
  return 200, and the three click-throughs pass. Record the results in the
  WP-L2 log.

## Files in this kit

| File | What it is |
|---|---|
| `verify_live.sql` | The read-only check (rows V01–V25) run after every step. |
| `backfill_pinyin.py` | S4. Reuses `scripts/seed/load_slice.py`'s pinyin derivation, so it writes the value a fresh load would have. |
| `write_ref_vectors.py` | S5. Validates the parquet against `scripts/catalogue/embed_works.py`'s model, recipe and dimension before connecting. |
| `_common.py` | Shared plumbing: connection, data dir, snapshot lookup, the embed_works contract. `DATABASE_URL` is the only connection source, and it is never printed. |
| `tests/` | pytest suite on a scratch cluster only (`L1_GATE_ADMIN`, default `127.0.0.1:55432`; non-loopback hosts are refused) with a copy of the data dir in `L1_DATA_DIR`. Details in `tests/conftest.py` and `docs/WP-L1-BUILD-LOG.md`. |
