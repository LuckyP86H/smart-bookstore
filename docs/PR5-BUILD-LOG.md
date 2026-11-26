# PR 5 build log — Path B online + review band (P4 Step 6)

**Status: merged** into `feat/worker-native-route-b` as PR #78, merge `7b8a2ba`, 2026-11-24.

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

## Test tallies (original build + first fix round, copied from run logs)

> **This table is the original-build record, not the current
> final-head tally.** The npm figure below was superseded twice:
> 255/255 at the Lily round-1 fix head, and again by the polish
> round. For the current final-head numbers, see the latest round
> section at the end of this log ("Polish round — Lily round 2");
> the round sections are the authoritative tallies for their heads.

| Suite | Baseline | PR 5 |
|---|---|---|
| Catalogue selftest | 27 PASS / 1 WARN / 0 FAIL | **27 PASS / 1 WARN / 0 FAIL** (unchanged) |
| `test_benchmarks.py` | 8/8 | **8/8** |
| `test_pathb.py` | 23/23 | **23/23** |
| npm test (vitest) | 197/197 | **217/217** (22 files; +20: pathb 10, tasks 5, sweep 1, merchant-pr5 4 — the +1 over the original 216 is the fix-round missing-`upper`-key guard test, see below) — **superseded: 255/255 at the Lily round-1 fix head, and see the Polish round section for the current final-head tally** |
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
   is only the shared SQL. **Correction (Lily round 1, fix round):**
   the original claim that "the TS extractors are covered by the
   same fixture cases as the Python ones in `pathb.test.ts`" was
   overstated — the test stub dropped the part/statement outputs, so
   TS↔Python extractor divergences were unobservable and in fact
   existed (roman numerals, full-width digits, the VOLUME_RE gate,
   the author partial threshold). Direct unit tests for the
   extractors now exist in `pathb.test.ts`, with expectations
   produced by running the Python functions on the same inputs.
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
   **Extension (Lily round 1, fix round) — the tf_adj divergence:**
   fitting's score is not bands-only. Python's `score_pair` (in
   `scripts/catalogue/pathb.py`) STARTS from a term-frequency
   adjustment, `tf_adj` (the pair's `tf_rarity`, up to ±3), applied
   whenever the title band is `high` or `mid`, and adds the band
   weights on top. Serving's `scoreBands` (`worker/src/db/pathb.ts`)
   sums band weights only and omits `tf_adj` entirely — serving
   cannot compute it, because the document-frequency data it is
   derived from exists only in the offline fitting corpus, not in
   the database. So the full fit/serve divergence is: (a) the title
   witness above (trigram-only online), and (b) fitted scores carry
   a ±3 tf_adj term that online scores never carry. Both push the
   same direction — online scores are not on the fitted scale near
   the thresholds; proposals near the lower threshold are the ones
   affected, and there is still no auto-link path for either to
   create a false link.
4. **F2 migration nulls existing vectors** (`USING NULL`). The
   384-dim vectors are MiniLM-space and cannot be converted to
   bge-m3 space; the re-embed job refills them. **OPEN DECISION (re-embed timing, owner)** (relabelled in the Lily round-1 fix
   round: this was previously mislabelled "D2", but plan §0 D2 is
   the already-decided Queues decision; the re-embed-timing
   decision is unnumbered in the plan and is now also recorded in
   the plan's §12 candidate-additions list under this label): the
   plan text records the recommendation (re-embed in the window)
   without resolving it, and the live application is parked either
   way.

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

## Fix round — Lily round 1 (review 6033310075, CHANGES_REQUESTED)

6 should-fix + 7 nits filed; no blockers. All 13 items addressed
below. Lily was right on every substantive point — in particular
the sweep's perpetual re-enqueue, the unobservable extractor
divergences, and the D2 label collision.

1. **Sweep perpetual re-enqueue (should-fix 1).** `deriveListingInTx`
   writes no receipt when a derivation changes nothing, so (1a) a
   `not_same` rejection on a never-linked listing and (1b)
   all-rejected ISBN-less listings re-enqueued every tick forever.
   **Chosen fix: completion markers in the sweep queries, not
   receipts on unchanged derivations.** Rationale: an
   `identity_events` receipt asserts a state change (its
   `event_type` CHECK allows only link/unlink/relink/merge/split),
   so a no-change receipt would either lie or need a migration;
   the task table is already the system of record for work done.
   1a now also excludes listings with a `done` rederive task
   finished at/after their newest assertion; 1b treats ANY evidence
   row as settled (a resolve writes proposed + rejected alike) and
   excludes listings with a `done` pathb_resolve task (the
   zero-candidate case that writes no evidence). Tests (nit 11):
   `sweep.test.ts` gains reconcile-1a, reconcile-1b (incl. the
   dark-flag case), pathb_resolve execution, and both fail paths
   (terminal at the attempt cap, retry below it) — 1 → 7 tests.
2. **TS facet-lite ↔ Python alignment (should-fix 2).**
   `extractPartLite` is now a behaviour-for-behaviour port of
   `facets.extract_part`: VOLUME_RE gate on the raw title, then
   `_PART_NUM_RE` over the NFKC-normalised title, with Chinese
   numerals and part-branch roman numerals. Verified probes
   (Python output = TS expectation): "Vol 2" → null (the gate
   needs "vol." or "volume(s)" — the old TS returned vol:2),
   "Vol. 2" → vol:2, "Part II" → vol:2 (old TS: marker),
   "第１２册" → vol:12 (old TS: null), "第十二册" → vol:12,
   "Vol. II" → marker. `authorVerdict`'s partial threshold is now
   shared-token length >= 3, matching `pathb.py` (was >= 2).
   `normalizeForAgreement` now applies NFKC first (as does the
   candidate title trigram input, which is that same function).
   `extractEditionStatementLite` also gained the 第X版 form.
   **Residue, disclosed:** Python's `normalize_text` also runs
   OpenCC traditional→simplified; TS has no OpenCC, so a
   traditional-only listing string can still differ from a
   simplified reference key (reference-side DB keys were built by
   the Python loader with OpenCC applied). Direct unit tests for
   all extractors added to `pathb.test.ts` (+29 tests: part 15,
   edition 5, Chinese numerals 6, author verdict 3). Deviation 2's
   overstated fixture-coverage claim is corrected above.
3. **tf_adj disclosure (should-fix 3).** Deviation 3 above is
   extended: fitting's `score_pair` starts from `tf_adj` (up to
   ±3, title band high/mid); serving's `scoreBands` omits it and
   cannot compute it (no document-frequency data in the DB). The
   fit/serve divergence is now fully on record in deviation 3.
4. **Stale docs (should-fix 4).** Migration count recounted
   mechanically: **11** files in `supabase/migrations/` (3 existing
   + 8 new) — used in `scripts/schema/README.md` and
   `scripts/schema/run_gate.sh` (was "8"). The schema README's
   dimension-test section now proves the LANDED F2 switch instead
   of the deferral. `worker/src/ai/embeddings.ts` header updated
   (the P5 switch it called "deferred" is this PR).
   `DEPLOY.md` gained an Act-1 containers-out status note and its
   container-era lines were corrected in place (fronting, version
   command, first deploy, health check, LLM section, Hyperdrive
   section). Root `README.md`'s two 384-dim mentions annotated
   with the F2 switch. Plan doc: F2 attribution corrected at D3,
   §6, Step 2 and the PR 2 row (the switch was deferred out of
   PR 2 and authored in PR 5); the PR 5 row now names F2 +
   containers-out; D3's "live catalog is empty" (2026-11-10)
   annotated with the Step 3 live load of 2026-11-21
   (ref_authors 5,070, ref_works 4,993, ref_editions 20,000,
   isbn_index 13,940, works projection 4,993). Both plan copies
   (repo `docs/` and the pr51 scratch copy) edited identically —
   sha256 verified byte-identical after the edit.
5. **D2 label collision (should-fix 5).** The re-embed-timing
   decision is relabelled **"OPEN DECISION (re-embed timing, owner)"** in the migration header, in deviation 4 above, and
   in the plan's §12 candidate-additions list. The migration edit
   is **comment-only**, verified by diffing the file with comment
   lines stripped against the pre-round version: byte-identical
   SQL.
6. **Chat honest unavailable state (should-fix 6).** `Chat.tsx`:
   a 501 from `/api/ai/chat` now sets an explicit unavailable
   state — an honest "isn't available yet" message and banner,
   input/send/suggestions disabled, and NO retry armed (previously
   it showed "check your connection" plus a retry that could
   never succeed). Genuine network failures keep the old
   error+retry path. The chat entry point stays. No frontend test
   suite exists in this repo, so this is covered by the frontend
   build (`tsc -b && vite build`, green).
7. **SVG fixture mix (nit 7).** Both user-view SVGs showed
   "score 18.00" — the vitest stub model's score. They now show
   **17.70, labelled as the fitted model's** (`pathb-fs-round2`)
   score for the same bands; the review-band footer now states
   the bands are gate.py's real-Postgres fixture and the score is
   the fitted model's for those bands. (The "pages exact" band is
   gate.py's SQL fixture, not the stub's — the stub's pages band
   is always "missing" — and the footer now says which source
   each element comes from.) The SVGs are hand-authored, not
   generated; edited in place.
8. **AddBookForm (nit 8).** Two functional fixes only: (a)
   editing title or author after a candidate lookup clears the
   stale candidate panel and the pick; (b) a partially-failed
   submit (AddBook succeeded, AssertIdentity failed) records the
   created listing id, and a retry asserts against it instead of
   calling AddBook again and duplicating the listing. The
   genre-hardcoded-FICTION / empty description+cover gap is now
   a TODO comment in the submit path, not a feature build.
9. **ListReviewBand limit clamp (nit 9).** `req.limit` is clamped
   to [1, 100] (0 still means the default 50); a raw -1 would
   have reached Postgres as LIMIT ALL. Tests in
   `merchant-pr5.test.ts` cover -1 → 1, 5000 → 100, 7 → 7.
10. **AssertIdentity validation (nit 10).** `listingId` and
    `candidateId` must be positive; the candidate's existence is
    checked before any write (ref_edition / ref_work / local_work),
    and a 'same' assertion on an edition whose `work_ref_id` is
    NULL is refused with a clean `InvalidArgument` instead of
    writing an assertion that links nothing (or surfacing an FK
    violation). Validation `ConnectError`s now keep their code
    through the handler's catch (previously every failure mapped
    to Internal). Tests added in `merchant-pr5.test.ts`.
11. **Sweep/pathb test coverage (nit 11).** See items 1–2: sweep
    reconcile + execution + fail paths, and direct extractor
    tests.
12. **reembed_books.py tests (nit 12).** New
    `scripts/pathb-online/test_reembed_books.py`: 9 unittest cases
    pinning `recipe_text` (field order, category join, empty/None
    skipping, all-empty) and `text_hash` (sha256 agreement, known
    vectors, UTF-8, distinctness). **9/9 pass** in the data venv.
13. **Works projection author_display (nit 13).** Investigated:
    the seed loader fills `author_display` from the Open Library
    dump's `author_keys`, but the reference schema stores **no**
    work→author linkage (`ref_works`/`ref_editions` have no author
    column or join table), so at derivation time there is no
    reference author data in the DB to copy — and copying the
    listing's merchant-typed author would fabricate reference
    data. The INSERT therefore stays NULL for online-created
    projection rows, now with a code comment recording exactly
    why; loader-seeded rows keep their `author_display`
    (ON CONFLICT DO NOTHING). Closing this properly needs a
    schema-level author linkage — recorded here as the honest
    residue, not silently papered over.

**Tallies after this fix round** (copied from run logs):
npm test **255/255** (22 files; +38 over 217 — pathb.test.ts +29
extractor tests, sweep.test.ts +6, merchant-pr5.test.ts +3);
worker typecheck clean; frontend `tsc -b && vite build` green;
PR 5 Postgres gate (`scripts/pathb-online/gate.py` on scratch
Postgres 16.4) **17/17 PASS** — re-run this round because
`run_gate.sh` text changed; `test_pathb.py` **23/23**;
`test_benchmarks.py` **8/8**; catalogue selftest: not re-run to
completion this round (it runs over the full dump data and
exceeds the round's window; NO catalogue Python changed this
round, so the build-time baseline of 27 PASS / 1 WARN / 0 FAIL
stands unaffected).
Toolchain: node 24, bun 1.4.4, vitest 3.2.7, Python 3.12.3
(data venv), pip 26.3, uv 0.13.4, certifi absent in the data
venv (as recorded before).

## Polish round — Lily round 2 (review 6033785122, APPROVED)

Lily approved the PR and left two small non-blocker follow-ups;
the owner additionally approved closing three disclosed residuals
(F1, F4, F3) and running the catalogue selftest to completion.
All items addressed:

1. **AddBookForm silent edit-drop (Lily follow-up 1).**
   `frontend/src/components/AddBookForm.tsx`: after a failed
   AssertIdentity, editing title/author cleared the candidate pick
   but kept `createdBookId`, so a resubmit skipped AddBook, showed
   "Added", and silently dropped the edited title/author. Now the
   same edit also discards the pending creation (`createdBookId`)
   and shows a visible note (new `pendingNote` state, rendered in
   the form) that the pending add was discarded and will be
   created fresh on submit. Round-1 behaviour otherwise kept:
   stale candidates/pick still cleared on edit, and a retry
   without edits still reuses the created listing id. No frontend
   test suite exists — verified by close reading of the three
   state flows (edit-after-failed-assert, retry-without-edit,
   fresh submit) in adversarial review, plus the frontend build.
2. **Build log main tally (Lily follow-up 2).** The main "Test
   tallies" table no longer presents npm 217/217 as the final-head
   figure. It is now labelled the original-build record, its npm
   row carries the superseded-by note (255/255 at the Lily
   round-1 fix head), and a pointer above the table directs
   readers to the latest round section (this one) for the current
   final-head tallies — so the table cannot silently go stale
   again when a later round changes the count.
3. **F1 — `extractEditionStatementLite` leftmost semantics
   (closed).** `worker/src/db/pathb.ts`: the TS lite extractor
   tried the 第X版 pattern before the English patterns globally;
   Python's `_EDITION_NUM_RE` is a single regex whose search is
   leftmost across all forms. TS is now a single combined regex
   with the same alternation. Regression tests in
   `pathb.test.ts`: "Edition 3 第2版" → ed:3 and "第2版 Edition 3"
   → ed:2 (leftmost wins in both orders). A fresh Python-vs-TS
   probe over 26 edition statements (Python expectations produced
   by running `facets.extract_edition_statement` in the data venv)
   agreed on **24/26**; the only differences were 修訂版 and
   增訂版 (Python ed:revised / ed:expanded, TS null) — the
   sanctioned OpenCC traditional→simplified residue, which is the
   only remaining sanctioned divergence and stays out of scope.
   An adversarial re-probe with fresh cases (Edition 7 第9版,
   第9版 Edition 7, 5th edition 第1版, 第1版 5th edition, and the
   same-number pairs) agreed 6/6.
4. **F4 — NULL-work 'same' refusal test (closed).**
   `worker/src/services/merchant-pr5.test.ts`: the test double's
   edition lookup can now carry a null work id
   (`editionWorkRefId` option), and a dedicated test pins the
   merchant-path behaviour: a 'same' assertion on a NULL-work
   edition returns `InvalidArgument`, and no assertion, link, or
   identity-event writes occur.
5. **F3 — label punctuation alignment (closed).** The F2
   migration header's canonical form is `OPEN DECISION
   (re-embed timing, owner)`. Every other quotation is now
   aligned to that exact form: deviation 4 and the Lily round-1
   fix-round section (item 5) in this log; the plan's §12
   candidate-additions entry (heading + quoted label) in BOTH
   copies — repo `docs/P4-BOOKS-FINAL-PLAN.md` and the pr51
   scratch copy, sha256-verified byte-identical after the edit
   (`c6cd8446…`); and the PR body's section heading. The
   migration file itself was NOT edited.
6. **Catalogue selftest — run to completion.** Full run over the
   data dir this round: **27 PASS / 1 WARN / 0 FAIL**, identical
   to the baseline (the 1 WARN is the known
   `stratum_collisions` availability warning). This closes the
   previous round's partial run (10 PASS before its window
   closed). `scripts/catalogue/` is untouched again this round
   (0 bytes of diff).

**Tallies after this polish round** (copied from run logs):
npm test **258/258** (22 files; +3 over the 255 baseline —
`pathb.test.ts` +2 F1 regression cases (39 → 41),
`merchant-pr5.test.ts` +1 F4 test (7 → 8); no other suite
changed); worker typecheck clean; frontend `tsc -b && vite
build` green; `test_pathb.py` **23/23**; `test_benchmarks.py`
**8/8**; `test_reembed_books.py` **9/9**; catalogue selftest
**27 PASS / 1 WARN / 0 FAIL** (complete run, see item 6).
Postgres gate NOT re-run this round: no migration and no
gate-script changes, so the round-1 re-run's 17/17 stands as
the gate record for this head's unchanged SQL surface.
Toolchain unchanged from the fix round (node 24, vitest 3.2.7,
Python 3.12.3 data venv, pip 26.3, uv 0.13.4, certifi absent).
