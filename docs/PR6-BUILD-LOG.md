# PR 6 build log — work pages, completed (P4 Step 7)

**Status: merged** into `feat/worker-native-route-b` as PR #79, merge `624449a`, 2026-11-25.

Branch `feat/p4-pr6-work-pages`. Built 2026-11-24 under the owner's
go-ahead of ~01:29 EST. Built on PR #78's head `5b3f520a`; PR #78 was
merged by the owner during the build (merge commit `7b8a2ba25e` on
`feat/worker-native-route-b`). The two heads' trees were verified
identical via the GitHub API (both `c37bca1d…`), and the PR 6 commits
are chained onto `7b8a2ba25e`, so the PR diff against
`feat/worker-native-route-b` is PR 6 only. Push route: Git Data API
via the `custom.github` PAT surrogate (authenticates as LuckyP86H,
verified before pushing).

## What shipped, mapped to the plan

The governing text (§15 PR 6 row): *"GetWork complete over derived
membership; two-axis trust; merged verified reviews with exact
denominators; gated reversibility demo; born-identified shelf/bundle
pages."* Gate: *"Work pages serve merged data with honest
denominators; a merge can be reversed in the demo without touching
an assertion."*

§9 Step 7 gate: *"Fixture test: multi-store work, merged reviews
ordered, aggregates exact; reversibility demo: split a fixture work
→ review set un-merges with correct denominators; staging
click-through grid → work page → buy from a non-first offer;
frontend build green, zero localhost strings."*

| Plan item | Shipped |
|---|---|
| §8 GetWork complete over derived membership | `worker/src/db/works.ts`: every `listing_links` read now filters `status IN ('automatic', 'confirmed')` — see "Membership" below. Request/response shape otherwise as PR 3 shipped it, completed per §8 |
| §8 two-axis trust — *"the work's aggregated rating is displayed separately from each offer's seller signals. The schema conflated them; the page un-conflates them."* | Axis 1 (work): `review_count` / `mean_rating` + the verified subset (`verified_review_count` / `verified_mean_rating`), each with its own denominator. Axis 2 (seller): per-offer `average_rating` + new `WorkOffer.review_count` (that listing's own denominator) + `total_sold`. WorkPage renders the axes in separate labelled sections |
| §8 merged verified reviews — *"Reviews roll up through current membership"* | Merged across member listings, `created_at DESC, id DESC`, with store attribution, per-review `verified_purchase`, and edition receipts (below). Denominators always shown, including the verified subset's |
| §8 edition-scoped receipts — *"a review names the edition it was written about (via its listing's link at read time)"* | `WorkReview.edition_title/publisher/year/isbn13`, resolved by joining `ref_editions` through the listing's CURRENT link in the same query — after a split the receipt follows the listing (gate-proven) |
| §8 born-identified surfaces — *"shelves/bundles/derived entries render as first-class pages whose header is the derivation"* | `CreationPage.tsx`: the header renders the recorded derivation ("Built from these 2 editions of this work, by customer, on 2026-11-24" in the demo GIF). List view in App ("Shelves & bundles") |
| §3.8 born-identified creations — *"the creation records its derivation … membership changes only by explicit edit, each edit appends to the identity_events log; such objects never enter Path B"* | Migration `20261111130800` (`creations`, `creation_members`, `identity_events.creation_id` + `creation_create`/`creation_edit` types); `worker/src/db/creations.ts` (create/get/list/explicit-edit, receipt per change, no-op edit writes no receipt; unit test asserts no evidence/tasks/listing_links writes) |
| §9 Step 7 gated reversibility demo | `worker/src/db/demo.ts` + `ReversibilityDemo.tsx`. **Gate mechanism:** the Worker env `WORK_DEMO_ENABLED` (default off, the `PATHB_ONLINE_ENABLED` pattern). Off → RPCs answer `enabled=false` and write nothing, and `GetWork.demo_enabled=false` hides the surface. On → the demo's own fences still apply (below) |
| §8 exclusions kept | `GetAvailableBooks` stays listing-shaped; only click targets changed (as PR 3). No work-level grid/search dedup (Act 2) |
| Go-side disposition (§8) | Worker-only, as `GetWork`: the six new RPCs are Worker-only and the divergence is written in DEPLOY.md's PR 6 section. Proto changes are additive-only; both gens regenerated with the pinned protoc-gen-es and byte-checked (regen idempotent; the frontend gen is build-generated and gitignored, the worker gen is committed) |

**Membership — which link statuses count, and why.** `automatic`
(Path A's ISBN join + lying-ISBN agreement guard, `identity.ts`) and
`confirmed` (a human 'same' assertion via PR 5's re-derivation,
`pathb.ts`) are the only statuses any shipped writer stores on a
link, and both are *derived membership* in §3.6's sense. `proposed`
is an **evidence** outcome (the review band), never a link a writer
creates; the `listing_links` CHECK happens to allow the word, so
PR 6 filters it out explicitly rather than inheriting the CHECK's
vocabulary. A unit test pins that every `listing_links` query in
`getWork` carries the filter; the Postgres gate proves a
`proposed`-linked listing's review stays out of the rollup.

**"Verified", grounded in the schema.** The schema has **no**
verified column on `reviews`. What it does have: `sales(book_id,
customer_id, …)` and a write path that enforces the tie —
`AddReview` (`worker/src/db/queries.ts`) refuses unless a sales row
exists for (book_id, customer_id): *"you can only review books you
have purchased"*. So every review written through the product path
is purchase-verified **by construction**. PR 6 still computes the
flag per review at read time (`EXISTS` over `sales`) instead of
assuming it, so a row that arrived outside `AddReview` (a seed
fixture) is labelled by what the ledger actually shows. The Step 7
fixture exercises exactly that: one of three merged reviews has no
sale behind it and is served `verified_purchase=false`, with the
verified aggregate at 2 / 4.5 against the all-reviews 3 / 4.0.

## Survey findings (before building)

- PR 3's minimal GetWork already resolved through `listing_links`,
  rolled reviews up with store attribution + `edition_id`, and
  computed price/review aggregates — but had **no status filter**,
  no verified computation, no per-offer review denominator, and
  `WorkPage.tsx` was a read-only skeleton (no buy, axes conflated in
  one aggregates line). PR 6 completes that surface rather than
  replacing it.
- Works projection (`works`): one row per ref/local work with
  canonical title/author/categories/EN+ZH summaries; rollups are
  read-time (§3.6), unchanged.
- PR 5's derivation: Path A writes `automatic`; re-derivation writes
  `confirmed` only on a human assertion; Path B online is
  propose-only (evidence, never links).
- Shelf/bundle/creation storage: **none existed** (zero hits across
  worker, frontend, migrations) — hence the one new migration.
- `identity_events.event_type` admitted only the five link/group
  types, and the table had no creation reference — the migration
  widens both.
- PR 5's Postgres gate pattern (`scripts/pathb-online/gate.py`,
  scratch PG 16.4, labelled replicas, real migration verbatim) is
  mirrored by `scripts/work-pages/gate.py`. The data dir's
  `pg_bootstrap.sh` + workspace-local Zonky 16.4 binaries survived
  and were used; `/tmp` cluster state was re-bootstrapped.

## Reversibility evidence (the §15 exit criterion)

Fixture (SQL gate, `scripts/work-pages/gate.py`, scratch Postgres
16.4): "Refactoring" — 2 synthetic listings, verified reviews 5 and
2, one planted assertion on an unrelated pair. The assertions table
was dumped (`SELECT … ORDER BY id`) before the split, after the
split, and after the rejoin: **byte-identical at all three points**,
and the demo's own SQL contains no assertion writes at all.
Scope of that claim (review fix round, finding 2): the gate
**replays SQL mirroring `demo.ts` rather than executing it**, and
its planted assertion is a `ref_work` pair naming **no listing** —
so the gate proves the assertions table is preserved through the
replayed split/rejoin SQL, not that the demo's fence triggers on a
listing assertion. The fence itself is proven by the TypeScript
tests, which execute the real `demo.ts` (see below, and finding 1
in the review fix round).

| Stage | Original work | Split-off work |
|---|---|---|
| Merged (base) | 2 reviews · mean 3.5 · verified 2 / 3.5 | — |
| + one unverified review (no sale) on listing 61 | 3 · 2.6667 · verified **2 / 3.5** (unchanged) | — |
| + a `proposed`-linked listing with a review | 3 · 2.6667 (unchanged — not membership) | — |
| After split of listing 62 | 2 · 3.0 · verified 1 / 5.0 | 1 · 2.0 · verified 1 / 2.0 |
| After rejoin | 3 · 2.6667 · verified 2 / 3.5 (merged again) | local work removed |

Edition receipt through the split: listing 62's review names
edition "Refactoring" (2018) before the split, has **no** receipt
while split off (its link is local — the receipt follows the current
link, §3.6), and names it again after the rejoin. The same
split/rejoin runs end-to-end in `worker/src/db/demo.test.ts` against
the real `getWork` (before 2 / 3.5 → split 1 / 5.0 + 1 / 2.0 →
rejoined 2 / 3.5, assertion count 0 throughout, and a scan of every
issued statement finds no assertion/review writes). The demo's
fences, unit-tested: disabled → throws; any non-synthetic member →
refused; any assertion naming a moving listing → refused; splitting
off **every** member → refused (a move, not a split).

## Follow-ups sweep (owner-directed, 2026-11-24)

Every parked/worth-mentioning item from the PR 5 log, the plan, and
this build's survey, judged against PR 6's actual surface:

| Candidate | Decision | Reason |
|---|---|---|
| AddBookForm hardcodes `genre: FICTION` (+ empty description) for every merchant-added book (PR 5 reviewer observation, TODO in the form) | **Folded in** (own commit) | The form now has a genre picker and a description field — the merchant's own values are submitted; `AddBook` is unchanged. The cover still submits empty: a cover URL the form didn't source carries the §4.6 persistence question |
| GetWork 404 gap: Path A link without a works projection row (recorded in `works.ts` since PR 3) | **Folded in** (own commit) | Path A's `writeLink` now runs the same projection-ensure insert PR 5's re-derivation already runs (`ON CONFLICT DO NOTHING`); `author_display` stays NULL (no reference work→author linkage exists to copy). The read path still never writes |
| `works.author_display` NULL for online-derived projection rows (PR 5 nit 13 residue) | Left parked | Closing it needs a schema-level work→author linkage (the reference schema stores none); copying the listing's merchant-typed author would fabricate reference data — the PR 5 reasoning stands |
| Path B serving divergences (trigram-only title witness; `tf_adj` not computable online — PR 5 deviation 3) | Left parked | PR 6 does not touch `pathb.ts` serving; the divergences are conservative (no auto-link path exists) and belong to the Path B fidelity thread, not work pages |
| F2 live application; re-embed timing decision; `ref_works.embedding` write; staging-Worker gate run; Supabase DB password rotation | Left parked (owner-gated) | Owner's standing gates; the 2026-11-24 update names them closed for this PR |
| Neurons total 618.338 unmeasured-flag | Left (owner decided: record only) | — |
| VOLUME_RE / 分册 question | Left (owner's open question) | — |
| Parity harness real-Postgres concurrency check (P3 owner follow-up, DEPLOY.md) | Left parked | Purchase/checkout internals; PR 6 does not change them (WorkPage calls the existing `PurchaseBook`) |
| Work-level dedup of grid/search | Not built | §8 excludes it from Act 1 (Act 2) |

## Deviations from the plan text

1. **The demo splits onto a NEW LOCAL work, and the split-off
   listings' edition link is nulled** (the `listing_links` shape
   requires edition+work together or local alone). The prior state —
   edition included — is recorded in the `group_split` receipt's
   `from_state`, and rejoin restores it exactly (gate- and
   test-proven). Consequence, disclosed rather than hidden: while
   split off, those reviews show no edition receipt, because their
   current link names no edition (§3.6's rule, applied honestly).
2. **Creations' derivation header counts editions from the recorded
   derivation**, not from current links: the header is the *birth*
   statement (§3.8 — derivation IS the identity), while the member
   list below it resolves editions through current links. A member
   whose link later changes shows its current edition in the list;
   the header never rewrites history.
3. **Schema gate (`scripts/schema/`)**: PR 6 adds §13 to
   `assertions.sql` and updates the migration counts 11 → 12 in its
   README/`run_gate.sh`, following PR 5's F2 precedent. The schema
   gate itself was **not run here**: it applies all migrations
   including the pgvector columns, and this VM's Postgres has no
   pgvector (the standing PR 4/PR 5 finding) — §13's shapes are
   instead proven by the PR 6 gate, which applies the real migration
   verbatim on the same scratch cluster. Recorded as not-run, not
   as passed.
4. **The visual is a Playwright recording of the real built
   frontend against a fixture Connect server**, not against the
   staging Worker (staging's DO provisioning state is parked,
   owner-side). The fixture is the Step 7 gate fixture itself
   (listings 55/56/57, reviews 93/92/91, verified [true, false,
   true]); the server is a test double in the data dir, **not**
   shipped code, and every number on screen traces to
   `works.test.ts` / the gate. The split/rejoin in the recording
   mutates the double's state the way the real demo rewrites links;
   the shipped demo is proven by the unit tests + SQL gate above.

## Review fix round (2026-11-24)

A clean-context Adversarial Reviewer audited the build at remote
head `bc8b403d` and returned **SOUND WITH FINDINGS**: no blockers;
all headline claims verified by execution (npm 270/270, PR 6 PG
gate 19/19, PR 5 gate 17/17, diff exactly 27 PR-6 paths vs
`feat/worker-native-route-b`). Disposition of all five findings:

| # | Finding | Disposition |
|---|---|---|
| 1 | Demo assertion fence counted only the left side (`left_kind='listing' AND left_id = ANY(...)` in `assertionCountFor`): an assertion naming a moving listing on its **right** side counted 0 and a split would have proceeded, contradicting the unqualified fence claim | **Fixed (+test).** `worker/src/db/demo.ts` now counts `(left_kind='listing' AND left_id = ANY(...)) OR (right_kind='listing' AND right_id = ANY(...))`. New `demo.test.ts` case: a right-side-only listing assertion (left count 0) causes the split to be refused, with no link moved and no receipt written. The PG gate was **not** extended: it replays SQL mirroring `demo.ts` rather than executing it (finding 2), so a gate-side fence check would only mirror the new SQL, not execute the real fence — the TS test is the authoritative fence proof for both sides, and the gate's scope is stated honestly in finding 2 |
| 2 | PG gate claim scope: `scripts/work-pages/gate.py` replays SQL mirroring `demo.ts` rather than executing it, and its planted assertion names no listing (a `ref_work` pair) | **Noted / scoped.** The "byte-identical" wording in *Reversibility evidence* above is now explicitly scoped: the gate proves the assertions table is preserved through the replayed split/rejoin SQL; the fence is proven by the TS tests executing the real `demo.ts`. `gate.py` itself is untouched in this round, its SQL mirror is unaffected by the TS-side fence change, and its 19/19 result stands |
| 3 | `has_work` in `worker/src/db/queries.ts` (`BOOK_COLUMNS`, pre-existing PR 3 code in the grid path) had no status filter: a `proposed`-only link would render `has_work=true` while `GetWork` (correctly filtered) 404s | **Fixed.** The EXISTS now applies the same membership filter as `works.ts` (`ll.status IN ('automatic', 'confirmed')`). The existing `queries.test.ts` has_work case is extended to pin that filter text in the built query, the way `works.test.ts` pins the `GetWork` filter. No other behaviour change |
| 4 | `DEPLOY.md` PR 6 section still said the branch was "stacked on PR #78 / `feat/p4-pr5-path-b-online-review`" — stale since PR #78 merged | **Fixed.** The line now reads: implemented on `feat/p4-pr6-work-pages`, based on `feat/worker-native-route-b` (PR #78 merged into that branch, merge commit `7b8a2ba25e`) |
| 5 | No ownership checks on demo/creation edits: any authenticated identity can run them when enabled | **Recorded as an observation, not fixed.** This is the Act 1 owner-scale posture: the demo is env-gated off by default (`WORK_DEMO_ENABLED` unset = RPCs answer `enabled=false` and write nothing), and creations/demo edits are not per-owner scoped in Act 1. Noted here so the posture is explicit, not implicit |

Verification for this round is in the tallies below, re-run after
the last fix commit's content was final: npm **271/271** (the +1
is the new right-side fence test in `demo.test.ts`;
`queries.test.ts` was extended in place, no count change),
typecheck clean. Frontend untouched (no build re-run needed for
these changes — the root/frontend build row below is the original
build's result). Python suites (`test_pathb` / `test_benchmarks` /
`test_reembed_books`) and the proto are zero-diff in this round.

## Test tallies (final head, copied from run logs)

| Suite | Baseline at `5b3f520a` | PR 6 final head |
|---|---|---|
| npm test (vitest) | 258/258 (22 files) | **271/271 (24 files)** — +13 vs baseline: `works.test.ts` +3 (Step 7 fixture exactness, membership-filter pin, demo flag), `creations.test.ts` +6, `demo.test.ts` +4 (original +3, plus review-fix +1 right-side fence test); `queries.test.ts` extended in place in the review fix round (has_work filter pin, no count change). Original build was 270/270; the review fix round adds the +1 |
| `test_pathb.py` | 23/23 | **23/23** |
| `test_benchmarks.py` | 8/8 | **8/8** |
| `test_reembed_books.py` | 9/9 | **9/9** |
| Worker typecheck | clean | **clean** |
| Frontend build (`tsc -b && vite build`) | green | **green** |
| Root build (`npm run build`, `VITE_API_URL=same-origin`) | green | **green, zero `localhost` strings in `frontend/dist`** |
| Proto regen byte-check | — | **byte-identical on re-run** |
| PR 6 Postgres gate (`scripts/work-pages/gate.py`) | — | **19/19 PASS** (scratch PG 16.4; `gate.py` untouched in the review fix round and its SQL mirror unaffected by the TS-side fence change — result stands, see finding 2) |
| PR 5 Postgres gate (regression) | 17/17 | **17/17 PASS** (unchanged surface) |
| Catalogue selftest | 27 PASS / 1 WARN / 0 FAIL | **not re-run — `scripts/catalogue/` is zero-diff in this PR**, so the baseline stands |

Toolchain: Python 3.12.3 (data venv) · pip 26.3 (floor 26.2.2 ✓) ·
uv 0.13.4 (floor 0.13.4 ✓) · certifi absent in the data venv (as in
PR 4/PR 5) · Node v24.22.1 / vitest 3.2.7 · protoc 33.4 +
protoc-gen-es 2.16.0 · scratch Postgres 16.4 (Zonky, pg_trgm;
pgvector absent).

## Visual

`docs/pr6-work-pages.gif` — Playwright recording of the real built
pages (root build) on the Step 7 fixture: grid → work page
(two-axis trust, exact denominators) → buy from a non-first offer
(merchant2, the third offer) → merged reviews with verified badges
and edition receipts → the demo splitting listing 55 (3 reviews /
4.0 / 2 verified → 2 / 3.5 / 1 verified, split-off work 1 / 5.0,
assertions 0 unchanged) → rejoin → a shelf created from the offers,
its page header reading *"Built from these 2 editions of this work,
by customer, on 2026-11-24."* Opaque full-page frames (the app's own
light theme; the app ships a theme toggle and the page CSS is
variable-driven). Fixture production: see deviation 4.

## Plan doc disposition

Both copies of `P4-BOOKS-FINAL-PLAN.md` (repo `docs/` and the pr51
scratch copy) are **untouched** — no genuine correction was required
— and remain sha256-identical (`c6cd8446…`, as PR 5's polish round
left them).

## Parked owner-gated items (not done, by design)

1. Applying migration `20261111130800` to live Supabase — owner,
   dashboard SQL editor (the procedure is now twelve migrations).
2. The staging-Worker click-through of the Step 7 gate (grid → work
   page → buy from a non-first offer against the deployed staging
   Worker) — verified locally on the real built pages instead
   (visual above); staging's Durable Object provisioning state is
   the standing blocker, owner-side.
3. Everything parked from PR 5 (F2 live application, live re-embed,
   `ref_works.embedding` write) — unchanged.
