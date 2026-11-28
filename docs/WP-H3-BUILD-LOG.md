# WP-H3 build log: Worker follow-ups from wave 1 (hygiene lane)

**Status: merged as #94 (`6ebb057`, 2026-11-27).** Branch
`feat/p4-wp-h3`, cut from `feat/worker-native-route-b` @ `d7788b4`. Built 2026-11-27. Nothing
was written to a live database, nothing was deployed, and no secret was used.

## Scope vs plan

The governing text is the §16.3 row for H3. Scope: §16.6 items 6–10, plus the CI half of 21b and
the residue half of 21c (which is item 7). Its gate reads: *"Tests: A same L(B), C same L(B), A⊥C
never puts A and C in one group; a later `listing`-kind `same` no longer shadows a ref-work
`same`; npm, worker typecheck, the PR 5/6/7 gates and 9A's residue gate green; cold start
measured on the next staging deploy."*

9A's owner questions (§16.6 item 26) are unanswered, so the built defaults stand unchanged: a
human `same` does not lift a hard work veto; the latest assertion per pair wins; emptied residue
local works are kept. Item 11 (a writer for listing↔listing evidence) is not part of H3.

**Completion claim, worded exactly:** both §16.3 H3 test clauses are met in vitest. They are also
met on a scratch Postgres by a check that drives the real `assertIdentity` / `runSweep`; that check
was run (13/13) but is **not committed** (see Deviations). `npm test`, the worker typecheck, the
PR 5 / 6 / 7 gates and 9A's residue gate all pass at the final head. **Cold start was not measured
(not run): it needs the next staging deploy.**

## What shipped, mapped to the plan

| §16.6 item | Shipped | Where |
|---|---|---|
| 6: `deriveListingInTx` can choose a `listing`-kind `same` | `same` is filtered to `ref_edition` / `ref_work` / `local_work` (`DERIVED_KINDS`). A later listing↔listing `same` no longer shadows an earlier ref-work `same`, and a listing↔listing `not_same` never unlinks | `worker/src/db/pathb.ts:838`, `:916`; tests `pathb.test.ts:593` |
| 7a: accept `candidate_kind = 'listing'` | `AssertionInput.candidateKind` gains `'listing'`. `assertIdentity` writes the listing↔listing assertion and runs `deriveResidueGroups` in the same transaction. The RPC check accepts it, refuses a self pair, and checks that the candidate listing exists | `pathb.ts:784`, `:1255`; `worker/src/services/merchant.ts:506`, `:577`; tests `merchant-pr5.test.ts:319` |
| 7b: a residue listing's `local_work` `same` skips the group check | `assertLocalWorkViaResidue` writes the human's `same` on local work L as a listing↔listing `same` against L's lowest-id other residue member (a stable id, chosen at write time). It then runs `deriveResidueGroups` in the same transaction, so the move goes through the §3.2 rule 5 group check. It writes no `local_work` assertion, so nothing gets pinned | `pathb.ts:1113` (`residueInTx`), `:1121` (`residueMemberOf`), `:1202`; tests `pathb.test.ts:809` |
| 7c: `residue_regroup` sweep step | Step 1c enqueues one `residue_regroup` task (`listing_id` NULL) when its input (a listing↔listing assertion, or evidence with `candidate_listing_id`) is newer than both the newest `path-c-residue@1` receipt and the claim of the last completed regroup, and none is open. The claim loop runs `deriveResidueGroups` for it | `worker/src/db/sweep.ts:209`, `:243`, `:249`; tests `sweep.test.ts:337` |
| 8: five inline `INSERT INTO identity_events` | `appendIdentityEvent` in the new `worker/src/db/receipts.ts` is the only receipt writer. It writes a column only when the input names it, so each call site keeps its exact column set; an omitted column keeps its schema default, as before | `receipts.ts:82`; call sites `identity.ts:296`, `:404`; `pathb.ts:1043`; `demo.ts:261`, `:417`; `creations.ts:185`, `:359`; `residue.ts:677` |
| 9: ranked candidates cannot feed the shortlist | `CandidateRow` is exported. `RankedCandidate` now carries `publisher`, `publishYear`, `pageCount`, `language` and `unifiedBookNumber` from it, with the field names `ShortlistEdition` uses. A ranked list is therefore assignable to `ShortlistEdition[]` and goes straight into `capShortlist` / `pickDiscriminatingQuestion` (type-checked in a test). `shortlist.ts` (8C's file) is unchanged | `pathb.ts:80`, `:405`; test `pathb.test.ts:623` |
| 10: OpenCC converter built at module scope | It is now built on the first `toSimplified` call and reused. The configuration is unchanged; a test pins the outputs and the build count (0 at import, 1 after first use) | `worker/src/identity/opencc.ts:26`, `:29`; `opencc.test.ts` |
| 21b (CI half) | `ci.yml` also triggers on `feat/worker-native-route-b` (push and pull_request). It adds a `worker-test` job on Node 26 (the version the frontend job pins): root `npm ci`, `npm test`, `npx tsc -p worker --noEmit`. `ci-success` now needs `worker-test`. `deploy.yml` and the other jobs are untouched | `.github/workflows/ci.yml:5`, `:7`, `:108` |
| 21c (residue half) | `residue.ts` now has two callers: `assertIdentity` (the RPC write path) and the sweep | items 7b, 7c |

## Design decisions (each one is a reviewable choice)

1. **In-transaction residue derivation without changing `residue.ts`'s API.** `residueInTx(tx)`
   calls `deriveResidueGroups({ run: tx, begin: fn => fn(tx) })`. Its single `begin` therefore
   joins the caller's transaction, and the assertion and its regrouping commit or roll back
   together. The only edit to `residue.ts` is the receipt INSERT (item 8).
2. **Which member stands in for L.** It is the lowest-id other listing on L in the residue
   population shape: a "local alone" link with `MEMBER_STATUS_SQL` (imported from `works.ts`) on a
   `created_from = 'residue'` local work. Any member works, because the group check spans whole
   groups. The vitest case picks the member so that the refusal can only come from the group check
   (C same B, while the cannot-link is A⊥C).
3. **Provenance of the translation.** The assertions table has no metadata column. The translated
   row's `reason` therefore gets `[local_work <L> via listing <member>]`, appended to the human's
   reason, or used alone when they gave none. The result also returns
   `routedVia { localWorkId, memberListingId }`.
4. **When it cannot be routed, the direct path runs as before.** This happens when L has no other
   residue member, or when the derivation ignores the new pair (`endpoint_not_residue`: the
   asserting listing is not residue, or an endpoint's group is pinned). The routed transaction
   then rolls back (`NotResidueRoutable`), and the pre-H3 `local_work` assertion plus
   `deriveListingInTx` runs in a fresh transaction. Pinned groups stay `pathb.ts`'s domain, so the
   two derivations still never fight. Using `residue.ts`'s own `ignored` report keeps one pin
   rule instead of copying it. See the parked gap below.
5. **The sweep's settle marker.** As in 1a, a derivation that changes nothing writes no receipt.
   The completed `residue_regroup` task (its `claimed_at`; the comparison is on `created_at`,
   so input committed during the run triggers one more pass unless its transaction began before
   the claim) is the marker that stops a refused assertion from re-enqueueing
   forever. Step 1c runs whether or not `PATHB_ONLINE_ENABLED` is set, like 1a: it scores
   nothing.
6. **Evidence as a trigger.** Listing↔listing evidence is the derivation's other input, so 1c
   watches it too. Nothing writes it yet (item 11). Once item 11 lands, its rows regroup without
   another sweep edit.
7. **Receipts: literals become parameters.** `'path-a'`, `'unlink'`, `'creation_create'`,
   `'creation_edit'`, `'group_split'`, `'group_merge'` and residue's literal `NULL`s are now bound
   parameters with the same values. Each module's column list is pinned in its test against the
   pre-H3 list. `identity.ts` now writes `public.identity_events` (it was unqualified; the search
   path resolved it to `public`). Tests read receipts through `identityEventRecord` (column →
   value) instead of placeholder positions or SQL text.

## Deviations from the brief

- **Item 7's real-Postgres proof is not committed.** The committed residue gate lives in
  `scripts/residue/`, which is 9A's and not on H3's path list. The item-7 check therefore lives
  in the scratchpad (`h3pg/h3_check.py` + `h3_driver.ts`). It imports `scripts/residue/gate.py`'s
  scaffold (all 12 migrations, same labelled substitutions) and drives the bundled real
  `assertIdentity` / `runSweep` through `db/client.ts`. It was run at the final head: 13/13 PASS.
  Folding it into the committed gate is under Needs 3.
- **`wrangler deploy --dry-run` ran without `WRANGLER_SEND_METRICS=false`.** Wrangler may have sent
  its usage telemetry to Cloudflare. No account call, upload or deploy was made, and the run
  stopped at `--dry-run: exiting now.`.
- **Sweep 1a was not changed.** It still enqueues one `rederive` task for the left listing of each
  listing↔listing assertion. That task is a no-op (item 6 filters such rows), and the done task
  then settles it. Excluding `right_kind = 'listing'` from 1a would save the task. It was left
  alone so that 1a and the PR 5 behaviour stay byte-identical; it is parked below.

- **CI's first run on this branch (#94) exposed two existing gaps.** These were fixed in the PR; neither was caused by H3.
  - **`Backend (Go)` failed `go vet`.** The oracle's `MerchantServiceServer` does not implement `AssertIdentity` or the RPCs added after it, because the Go backend is not deployed on Route B. `backend-test` now runs on `main`/`develop` only, and `docker-build`, which needs it, is skipped on this branch too. Bringing the oracle up to the current proto is Act 2 work (§16.6).
  - **`Frontend (React)` failed lint with two errors.** These are in the deployed SPA and are outside H3's Owns; no WP owns either file.
    - `CreationPage.tsx`: `derivationHeader` loses an `export` that nothing imported (react-refresh/only-export-components).
    - `ReviewBand.tsx`: the mount effect now follows `WorkPage`'s cancellable async pattern (react-hooks/set-state-in-effect), and the reload after an action sets "loading" in its handler.
    - Behaviour is unchanged. Lint is clean, the build passes, and `npm test` is 453/453.

## Tests and gates (final head)

| Check | Result |
|---|---|
| `npm ci` | ok |
| `npm test` | **453/453, 35 files** (baseline 430/430, 33 files; +23: receipts 4, opencc 2, pathb 10, merchant-pr5 4, sweep 3) |
| `npx tsc -p worker --noEmit` | clean (exit 0) |
| PR 5 gate (`scripts/pathb-online/gate.py`, `PATHB_GATE_ADMIN` → scratch 127.0.0.1:55431) | **17/17 PASS** (`GATE RESULT: PASS (0 failures)`) |
| PR 6 gate (`scripts/work-pages/gate.py`) | **19/19 PASS** |
| PR 7 gate (`scripts/enzh/gate.py`) | **11/11 PASS** |
| 9A residue gate (`scripts/residue/run_gate.sh`, real migrations + the real bundled `residue.ts`, which now writes receipts through `appendIdentityEvent`) | **18/18 PASS** (run twice: after item 8, and at the final head) |
| H3 scratch Postgres check (not committed; see Deviations) | **13/13 PASS** |
| `scripts/catalogue/test_pathb.py` + `test_benchmarks.py` | 36 passed |
| `scripts/pathb-online/test_reembed_books.py` | 11 passed (with a local `dynamic_credentials` stub on `PYTHONPATH`, as H1 did) |
| Root `npm run build` + zero-`localhost` | build ok; `grep -r -o localhost frontend/dist` → **0**. The worker gen regenerated with no diff (local protoc 33.2) |
| `wrangler deploy --dry-run` | Total Upload **2885.88 KiB / gzip 703.45 KiB**. No baseline was taken at `d7788b4`, so it is not compared |
| Cold start on staging | **not run** (needs the next staging deploy) |
| CI workflow | parsed (Ruby YAML): triggers, the `worker-test` steps and `ci-success.needs` as intended. Ran on GitHub at the reviewed head: Worker, Frontend, AI Service, Security Scan and CI Success green; Backend (Go) and Docker Build skipped on this branch (see Deviations). Its three commands were also run locally on Node v26.13.1 |
| Other wave-1 suites (`scripts/live-apply/tests`, `scripts/photo`, `scripts/enzh` pytest) | not run: H3 imports none of their files. 8C's `shortlist.ts` suite is part of `npm test` |

The PR 5 / 6 / 7 gates are SQL-level: they replay SQL and do not execute the Worker's TypeScript.
They prove that the schema and the shared SQL are unaffected. The TS receipt path on real
Postgres is covered by the 9A gate (residue) and the scratch check (pathb receipts with
`model_version_id`, residue receipts with `listing_id` NULL).

Scratch cluster: data dir `…/scratchpad/pg-9a`, 127.0.0.1:55431, Postgres 18. It was started for
these runs and stopped afterwards.

## Needs from other WPs (proposed changes, not made)

1. **8C, `worker/src/identity/shortlist.ts:76-80`.** Its comment says that pathb.ts does not export
   `CandidateRow` or carry publisher / year / pages on `RankedCandidate`. Both are now true, so the
   comment should go. `ShortlistEdition` could then be `Pick<RankedCandidate, …>` throughout. No
   functional change is needed: `ranked` already type-checks as `ShortlistEdition[]`.
2. **Proto comment, `backend/proto/bookstore.proto:484`.** It still lists only `"ref_work",
   "ref_edition" or "local_work"`. Add `"listing"`. This is comment-only, so neither gen changes.
3. **9A's gate and docs (`scripts/residue/`, `docs/WP-9A-BUILD-LOG.md`).** Fold the H3 scratch
   check's routing and sweep steps into `gate.py`. Update the "not wired to any caller" lines in
   `scripts/residue/README.md` and the 9A log.
4. **UI.** Nothing in the frontend sends `candidate_kind = 'listing'` yet (ReviewBand /
   AddBookForm). A listing↔listing review surface belongs with item 11 or 8E.

## Parked items and owner questions

- **A remaining unchecked path (owner decision).** A `local_work` `same` from a listing that is
  NOT in the residue population still takes the direct path: an unlinked ISBN-less listing, or a
  ref-linked one. If such a listing has a `not_same` with a member of L, that pair is never
  checked, because residue ignores non-residue endpoints and the move pins the group. The same
  holds for groups already pinned by a pre-H3 `local_work` assertion. Proposal: when the
  asserting listing is unlinked, mint it a singleton residue local work at assertion time, then
  route. This is the "minting singleton local works" writer that 9A parked; it needs a choice of
  link status (`automatic` or `confirmed`).
- Sweep 1a: skip listing↔listing assertions (see Deviations).
- §16.6 items 21b's `deploy.yml` (owner), 26 (9A's questions; built defaults kept), 11 (own PR).
- Visual: machinery only, no user-visible surface changed, so none was made (the PR 7 precedent).

## State changes for §16 (for the docs pass, not applied here)

- §16.3 H3 row: READY → built, PR pending review (cold start still open).
- §16.6: items 6, 7, 8, 9 and 10 close on merge. In 21b the CI half closes and `deploy.yml` stays
  with the owner. In 21c the residue half closes; Jev/vision stays with 8E, and the `embedTexts`
  caller stays with the owner. Add new rows for Needs 1–4 and the unchecked-path owner decision
  above.
