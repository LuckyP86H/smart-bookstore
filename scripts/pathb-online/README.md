# Path B online — task claim loop, cron sweep, review band (PR 5)

P4 Step 6 (§9 of the plan): Path B goes online, **propose-only**. The
fitted model (PR 4) has no auto-link threshold — its upper threshold
is JSON `null` — so the machinery below can *propose* links with
evidence and a person decides. There is deliberately **no auto-link
code path**; the Worker throws if a loaded model ever carries a
non-null upper threshold.

![The review band: a person reads the evidence for each proposed link and confirms or rejects it](gifs/review-band-user-view.svg)

![Assisted entry: an ISBN-less listing gets ranked candidates in one round trip](gifs/assisted-entry-user-view.svg)

![How a proposal becomes a link — and how it cannot](gifs/pathb-online-flow.svg)

## Pieces

| Piece | Where | Plan |
|---|---|---|
| Shared comparison, in-DB | `public.pathb_title_band` / `public.pathb_bands` (migration `20261111130600`), bodies copied from `scripts/catalogue/pathb_compare.sql` | §3.5 — ONE implementation, fitting and serving |
| Fitted model, propose-only | `model_versions` row `pathb-fs-round2` (upper `null`, lower −27.7587…) | §3.4 verdict |
| Task claim loop | `worker/src/db/tasks.ts` — `FOR UPDATE SKIP LOCKED`, priority order; **F5** finish/fail only-if-still-mine (the `ai_runs.finishRun` guard shape); **F6** `idx_tasks_status_priority`, measured in `gate.py` | §5, §7 F5/F6 |
| Cron sweep reconciler | `worker/src/db/sweep.ts`, driven by the `scheduled` handler (`*/15 * * * *`); no Cloudflare Queue (decision D2) | §5 |
| Serving (dark by default) | `worker/src/db/pathb.ts` — `rankCandidates`, `resolveListingPathB`; evidence with negative lineage; `PATHB_ONLINE_ENABLED` must be `"true"` to serve | §3.5/§3.6 |
| Assertions write path (ONE) | `assertIdentity` in `pathb.ts`; used by assisted entry AND the review screen; re-derivation writes `identity_events` receipts | §3.6 |
| RPCs | `SuggestIdentityCandidates`, `ListReviewBand`, `AssertIdentity` (MerchantService) | §6 |
| Frontend | `AddBookForm.tsx` (assisted entry), `ReviewBand.tsx` (evidence screen) | §6 |
| F2 embedding switch | migration `20261111130700` (384→1024 + provenance) + `reembed_books.py` (owner-gated `--apply`) | §7 F2 |

## Running `reembed_books.py` (F2)

- **Dry run (default, no `--apply`): network-free.** It makes no
  Workers AI call (the F7 probe runs only under `--apply`) and needs
  no Cloudflare credential or `CLOUDFLARE_ACCOUNT_ID`. It still needs
  `DATABASE_URL`: it opens the database, reads `public.books`, prints
  how many rows need (re-)embedding, and exits without writing.
- **`--apply`** also needs `CLOUDFLARE_ACCOUNT_ID`. It runs the F7
  probe first (before the database is opened), then embeds and writes.
  Against the live database this is an owner-run step.
- **Credentials** are picked per call by the shared client
  `scripts/catalogue/embed_works.py`: on the VM, the
  `custom.cloudflare` surrogate helper (it wins whenever it is
  importable); off the VM, an owner-supplied `CLOUDFLARE_API_TOKEN`,
  sent only as a Bearer header to `api.cloudflare.com` and never
  printed. The token is stripped of surrounding whitespace; one that
  still contains whitespace or control characters is refused as
  malformed before any request, as is a request to any other host,
  and redirects are refused. With neither credential, the call raises
  before any request is opened.

```sh
DATABASE_URL=... python reembed_books.py [--limit N]          # dry run
DATABASE_URL=... CLOUDFLARE_ACCOUNT_ID=... \
  [CLOUDFLARE_API_TOKEN=...   # off the VM only] \
  python reembed_books.py --apply [--limit N] [--batch-size N]
```

## Gates

- `run_gate.sh` — this directory's Postgres gate (scratch cluster;
  see `gate.py`'s header for the scaffolding honesty notes, including
  the pgvector absence in this VM and the F2 surrogate rehearsal).
- `worker/src/db/pathb.test.ts`, `tasks.test.ts`, `sweep.test.ts`,
  `worker/src/services/merchant-pr5.test.ts` — stubbed-DB unit and
  RPC tests in the repo's vitest suite (`npm test`).

Omitted-ISBN recovery: when a merchant confirms a candidate for a
listing whose ISBN was left blank, the candidate's ISBN is written
to `listing_facets.isbn13` **only** — `books.isbn` (the stored ISBN
and the `(store_id, isbn)` upsert key) is never touched.
