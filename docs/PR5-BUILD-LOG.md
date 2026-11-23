# PR 5 build log — Path B online + review band (P4 Step 6)

Branch `feat/p4-pr5-path-b-online-review`, base
`feat/worker-native-route-b` @ `e9fe75cb` (PR #75's merge commit).
Built 2026-11-23 under the owner's go-ahead of 09:17 EST. Push route:
Git Data API via the `custom.github` PAT surrogate (authenticates as
LuckyP86H, verified before pushing).

## What shipped, mapped to the plan

| Plan item | Shipped |
|---|---|
| §5 task table + claim loop | `worker/src/db/tasks.ts`: claim by `FOR UPDATE SKIP LOCKED`, `ORDER BY priority DESC, run_after, id`; lock-expiry reclaim |
| §7 F5 (finish-only-if-still-mine) | `finishTask`/`failTask` update `WHERE status='claimed' AND claimed_by=<me>` — the `ai_runs.finishRun` guard shape; zero rows = loud throw. Two-claimer test in `tasks.test.ts` + at SQL level in `gate.py` |
| §7 F6 ((status, priority) index) | `idx_tasks_status_priority` in migration `20261111130600`; **measured** in `gate.py` (below) |
| §5 cron sweep reconciler | `worker/src/db/sweep.ts` + `scheduled` handler, cron `*/15 * * * *`. No Cloudflare Queue (decision D2 — the trio-vs-none decision in plan §0; Queue is not built in Act 1) |
| §3.5 Path B online, propose-only | `worker/src/db/pathb.ts` serving over `public.pathb_bands` (migration installs the fitting SQL from `scripts/catalogue/pathb_compare.sql` into the DB — ONE comparison implementation). Fitted model `pathb-fs-round2`: upper `null`, lower −27.758710914982476. The Worker **throws** if a loaded model has a non-null upper threshold — there is no auto-link code path. Evidence rows carry negative lineage (rejected pairs re-checked against identical bands). Ships dark: `PATHB_ONLINE_ENABLED` |
| §3.6/§6 assisted entry | `AddBookForm.tsx` + `SuggestIdentityCandidates`: one round trip, ranked candidates; ISBN-less `AddBook` enqueues a resolve task |
| §3.6/§6 review screen | `ReviewBand.tsx` + `ListReviewBand`: proposals with full band evidence; ONE assertions write path (`AssertIdentity` → `assertIdentity`) shared with assisted entry; re-derivation appends `identity_events` receipts |
| Omitted-ISBN recovery | On a 'same' assertion, the candidate ISBN is written to `listing_facets.isbn13` only; `books.isbn` untouched (test-asserted: no writes to `books` on that path) |
| §7 F2 (384→1024) | Migration `20261111130700`: drop HNSW index, `ALTER … TYPE vector(1024) USING NULL`, recreate index, add `embedding_model`/`embedding_recipe`/`embedding_text_hash`/`embedded_at`. Write path: `scripts/pathb-online/reembed_books.py` (bge-m3, F7 probe, provenance, `--apply` owner gate). Schema gate flipped to the post-F2 contract (`assertions.sql` §2/§4/§12, dimension test) |
| §12 decision 12 (containers out) | `wrangler.jsonc`: container/DO declarations removed, cron trigger added. Worker container classes removed; `/api/*` answers 501 until Act 2. Dockerfiles/sources stay in the repo as the Act 2 differential oracle |
| §12 decision 6 (second opinion OFF) | Not wired into serving. See the owner question in the PR body |

## Exit gate (§9 Step 6) — results

| Gate item | Result | Evidence |
|---|---|---|
| ISBN-less listing added through the UI gets ranked candidates in one round trip | PASS (logic + RPC level) | `pathb.test.ts` ranking tests; `merchant-pr5.test.ts` preview round trip (one call, writes nothing); `AddBookForm.tsx` builds + is wired to the RPC. The staging-Worker run of the same flow is parked (below) |
| A confirmed link survives a full re-derivation | PASS | `pathb.test.ts`: confirm → re-derive twice → link intact, status 'confirmed', one receipt per derivation |
| A "not the same" assertion suppresses the same proposal afterwards | PASS | `pathb.test.ts`: not_same → resolve → evidence outcome 'rejected' (suppressed), no proposal; review band excludes it |
| The sweep re-derives a deliberately orphaned task | PASS | `sweep.test.ts`: claimed task with expired lock + deleted link → one tick re-derives the link, finishes the task under F5, writes one receipt. Same behaviour proven at SQL level in `gate.py` |
| Shared SQL comparison behaves in-DB | PASS | `gate.py` 17/17 on scratch Postgres 16.4: migration applies verbatim; band/veto cases; `extensions.similarity` = 1.0 on the identical title key |
| F5 two-claimer | PASS | vitest (stubbed) and SQL level (stale finisher matches 0 rows after re-claim) |

## Test tallies (final head, copied from run logs)

| Suite | Baseline | PR 5 |
|---|---|---|
| Catalogue selftest | 27 PASS / 1 WARN / 0 FAIL | **27 PASS / 1 WARN / 0 FAIL** (unchanged) |
| `test_benchmarks.py` | 8/8 | **8/8** |
| `test_pathb.py` | 23/23 | **23/23** |
| npm test (vitest) | 197/197 | **217/217** (22 files; +20: pathb 10, tasks 5, sweep 1, merchant-pr5 4 — the +1 over the original 216 is the fix-round missing-`upper`-key guard test, see below) |
| Worker typecheck | clean | **clean** |
| Frontend build (`tsc -b && vite build`) | green (PR 3 gate) | **green** |
| PR 5 Postgres gate (`scripts/pathb-online/gate.py`) | — | **17/17 PASS** |

## F6 measurement (gate.py, scratch Postgres, 20,000 tasks rows)

Claim query (`status pending/expired-claim, run_after due, ORDER BY
priority DESC, run_after, id LIMIT 10`), `EXPLAIN ANALYZE` wall
time, single sample per side: 2.08 ms before
`idx_tasks_status_priority`, 1.87 ms after. A 0.21 ms delta at
20,000 rows is within noise — those figures are a single-sample
observation (~2 ms either way), not a proven improvement. The
durable result is the after-plan naming
`idx_tasks_status_priority`: the claim runs as an index scan,
which is what keeps the every-15-minutes sweep cheap as the table
grows.

## F2 rehearsal status

- Migration authored; **surrogate rehearsal PASS** in `gate.py`: the
  `USING NULL` nulling semantics and the four provenance ALTERs run
  against a stand-in column on scratch Postgres.
- The literal `vector(384) → vector(1024)` type change was **NOT RUN**
  in this VM: pgvector is absent here (the PR 4 cluster finding —
  Zonky PG 16.4 ships pg_trgm only). It runs where pgvector exists:
  the schema-gate environment (whose assertions were flipped to the
  post-F2 contract in this PR) and, for live, the owner's dashboard
  application (parked).

## Deviations from the plan text (autonomy rule: each with evidence)

1. **Assertions kinds extended with `'listing'`** (migration
   130600). PR 2's kinds (`ref_work`/`ref_edition`/`local_work`)
   cannot name the listing side of a review-band assertion, which
   §3.6 requires. The extension mirrors `identity_events`' no-FK
   listing reference (D-R6). Proven in `gate.py` (insert succeeds)
   and asserted in the schema gate (§12).
2. **Facet-lite extraction lives in TypeScript** (`pathb.ts`) as
   *input preparation* for the shared SQL: the plan's facet pipeline
   is Python (fitting). The comparison itself — bands and vetoes —
   is only the shared SQL; the TS extractors are covered by the same
   fixture cases as the Python ones in `pathb.test.ts`.
3. **Serving is trigram-only for the title witness.** Serving
   passes a NULL title embedding to the band function, so the title
   band is derived from the trigram similarity alone. That matches
   PR 4's fitting inputs only for edition↔edition pairs, whose
   title embedding was `'missing'` by construction; fitting's case
   pairs DID use the work-vector cosine (`emb_cos`), folded into
   the fitted title band. Online scores therefore run conservative
   versus the fitted model (lower title bands → fewer/weaker
   proposals, never a false link; there is no auto-link path). The
   1024-dim ANN channel follows F2's re-embed (recorded follow-up).
4. **F2 migration nulls existing vectors** (`USING NULL`). The
   384-dim vectors are MiniLM-space and cannot be converted to
   bge-m3 space; the re-embed job refills them. This is the D2
   shape the migration takes — **D2 itself remains an owner
   decision** (see the PR body): the plan text records the
   recommendation (re-embed in the window) without resolving it,
   and the live application is parked either way.

## Toolchain (recorded 2026-11-23)

Python 3.12.3 (data venv) · pip 26.3 (floor 26.2.2 ✓) · uv 0.13.4
(floor 0.13.4 ✓) · certifi absent in the data venv (as in PR 4) ·
Node 24 / vitest 3.2.7 · protoc 33.4 (codegen) · scratch Postgres
16.4 (Zonky, pg_trgm; pgvector absent).

## Parked owner-gated items (not done, by design)

1. Applying the F2 migration (`20261111130700`) to live Supabase —
   owner, dashboard SQL editor.
2. Running `reembed_books.py --apply` against live data — owner,
   after 1.
3. Writing embeddings to `ref_works.embedding` — still gated from
   PR 4.
4. The staging-Worker gate run (the §9 Step 6 items against the
   deployed staging Worker) — staging has 500'd on Durable Object
   provisioning from this VM before; the gate items above were
   verified locally on fixtures instead. Owner steps to run it:
   deploy the branch to staging, set `PATHB_ONLINE_ENABLED=true`
   there, add an ISBN-less book as a merchant, and work the review
   band — the same four gate items, in the UI.

## Fix round (2026-11-23, clean-context adversarial review)

Review verdict: SOUND WITH FINDINGS, no blockers. Applied:

1. **Deviation 3 reworded** (above, and in the PR body): serving's
   NULL title embedding matches PR 4's fitting inputs only for
   edition↔edition pairs; fitting's case pairs used the work-vector
   cosine folded into the title band, so online scores run
   conservative versus the fitted model. The earlier text also
   mislabelled the NULL embedding as the `'missing'` identifier
   band — it is the TITLE embedding input; the identifier band is
   a separate field.
2. **Deviations list completed in the PR body**: the F2
   `USING NULL` item (deviation 4 above) is now also listed as
   item 4 in the body's Deviations list, pointing to the D2
   section; the D2-section disclosure itself is unchanged.
3. **Visuals claim corrected**: the three SVGs use an opaque dark
   panel that stays legible on both light and dark themes; there
   is no separate light-theme rendering. (This replaces the
   "verified light+dark" phrasing in commit 9's message.)
4. **F6 wording softened** (above, and in the PR body): the
   2.08 → 1.87 ms figures are a single wall-clock sample per side;
   the durable result is the plan naming
   `idx_tasks_status_priority`.
5. **Guard hardened** (`worker/src/db/pathb.ts`): `loadPathBModel`
   now refuses unless the thresholds `upper` key is present AND
   exactly `null` — a missing key previously passed. New test in
   `pathb.test.ts` covers the missing-key case. Tallies after the
   fix round: `pathb.test.ts` 10/10; full npm suite **217/217**
   (22 files); worker typecheck clean.
