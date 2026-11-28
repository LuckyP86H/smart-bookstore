# Latest-wins phase build log: items 42 + 41 (and #103's records)

**Status: merged as #104 (`ee04ff6`, 2026-11-28), on Lily's approval.** Branch `feat/p4-phase-latest-wins`, cut from
`feat/worker-native-route-b` @ `2ed3a93` (after #103). Built 2026-11-28. Nothing was written
to a live database, nothing was deployed, and no secret was used.

## Scope vs plan

This is one **phase** (one branch, one PR) made of three chunks, one commit each. The owner asked
on 2026-11-28 for small next steps to be grouped this way.

| Chunk | Commit | Governing text | Owner's decision (2026-11-28) |
|---|---|---|---|
| 0. Records | `02d967d` | #103's merge | — |
| 1. Item 42 | `551b04a` | §16.6 item 42 (veto permanence; gates L2) | "Newest bands + re-score" |
| 2. Item 41 (stretch) | `7ae29ec` | §16.6 item 41 (`not_same` after `same` never unlinks) | "Yes, after 42", in this phase |

Two facts shaped item 42:

- **Each listing is resolved once.** Sweep step 1b skips any listing with evidence or a finished
  resolve task, so a later correction never re-runs the comparison.
- **No RPC edits a book's title or author.** Only `AddBook`, `RemoveBook` and `UpdateStock` exist.

So "read only the newest row" alone would never see a correction, because nothing writes a newer
row. Item 42 needs a re-score path too.

## What shipped

### Chunk 0: records

- §16 records #103 (`2ed3a93`; npm 475/475, 9A gate 46/46), and the §16.5 base and baseline move
  to `2ed3a93`.
- §16.6 rows 11, 37 and 38 are deleted. Rows 41 and 42 are marked "in review, #104" with the
  owner's choices.
- The item 11 build log is marked merged.
- The board and GIF are regenerated. The hygiene lane now shows "Decision 40 + blocking" DONE and
  "Latest-wins phase" IN REVIEW #104.

### Chunk 1: item 42, only the newest listing↔listing row binds

- **`worker/src/db/residue.ts`:**
  - `NEWEST_LISTING_PAIR_SQL` selects the newest evidence row per unordered pair, by `id`, from
    either direction.
  - `readInputs` takes the veto input from it, so older rows stay as history and no longer bind.
  - The engine is now `path-c-residue@2`. @1 unioned the vetoes of every stored row.
- **`worker/src/db/pathb.ts`:**
  - **Recipe stamp.** Listing↔listing bands carry `bands_recipe` (`LISTING_BANDS_RECIPE =
    "listing-bands@1"`), and `bandsKey` includes it. Rows written before the stamp (by #103's
    code) carry none and count as stale.
  - **Resolve dedupe.** A fresh pair is skipped only when it matches the pair's **newest** row. An
    identical *older* row is no match, because the fresh row has to supersede a newer veto.
  - **Round 1's `stored_work_veto` reject is gone.** Newest-wins subsumes it: the fresh bands,
    once written, are the pair's standing ones. A veto they reproduce still rejects as
    `work_veto:…`.
  - **`rescoreResiduePairs(deps, {all, limit})`.**
    - By default it re-scores up to `RESCORE_BATCH` (200) pairs whose newest row has another
      recipe. With `all` it re-scores every pair; that mode is for 9B.
    - Each pair is scored again from its stored direction, through the same
      `scoreListingPairs` the resolve uses.
    - A newer row is written when the bands differ, in one transaction with an `ai_runs` pair
      (`residue_rescore`).
  - **One implementation.** The scoring loop is now `scoreListingPairs`, shared by
    `rankResidueCandidates` and the re-score. `loadListingForPathB` moved here from `sweep.ts`, and
    `asListingCandidates` (the `CandidateRow` mapping) is shared by the blocking search and the
    re-score.
  - **`listReviewBand`.** A listing pair shows only its newest row. Superseded proposals keep
    their `proposed` outcome as history. They are filtered when read, not rewritten.
- **`worker/src/db/sweep.ts`, step 1d.** It runs only with Path B on.
  - When any pair's newest row carries a stale recipe and no `residue_rescore` task is open, it
    enqueues one, with `listing_id` NULL and priority 6.
  - The task runs `rescoreResiduePairs`. Each re-scored pair gets a current-recipe row, so the
    step settles. Step 1c then regroups over the new rows.

### Chunk 2: item 41, the latest assertion per ref/local pair wins

- **`deriveListingInTx`** reads only the *standing* assertions: the latest one per
  `(right_kind, right_id)`.
  - `same` then `not_same` on one target now unlinks. That is the #102 probe.
  - A newer standing `not_same` naming the chosen target's edition, work or local work overrides
    that `same`. Example: `same` edition 11, then `not_same` its work 21. The next older standing
    `same` is then tried.
  - An unresolvable newest `same` still changes nothing, as before.
  - Suppression uses the standing `not_same` rows.
- **`rankCandidates`' suppression** (`assertionsForListing`) uses the same rule. A `same` after a
  `not_same` on one target lifts that target's suppression in the band.
- **Unchanged:** decision 40's `residueOwned` guard still reads the raw newest `same` of any kind.
  (Review round 1: while the residue owns the link, the unlink check now requires the `not_same`
  to postdate that listing-kind `same`, mirroring the cross-target override; `bandsKey` also
  tolerates stored bands missing the veto arrays, so one such row cannot stall step 1d.)

## Design decisions

1. **The recipe lives in the bands, not in a new column.** No migration: L2 already applies
   three. Because `bandsKey` includes it, a recipe bump writes exactly one new row per pair, which
   is also the settle marker. The UI renders named band keys only, so the extra key is invisible.
2. **The engine version is bumped.** The binding rule changed, and receipts should say which one
   applied. A side effect: after deploy, sweep step 1c no longer sees @1 receipts as settled, so
   the first sweep may run one regroup under the new rule; it settles via the done-task marker.
3. **What triggers a re-score.** A change to the comparison code bumps the recipe, and the sweep
   handles it. A change to the data is different: an alias refresh, or a book corrected by SQL.
   That needs `all`, which 9B now runs (§16.3 9B row). No automatic trigger exists for a
   corrected book, because no edit path exists (see item 43).
4. **Item 41 uses the same latest-per-pair rule as the residue** (§16.6 decision 26's built
   default), now also for ref/local pairs.

## Tests and gates

| Check | Result |
|---|---|
| `npm test` | **490/490** (35 files), +15 over #103. Item 42 adds 11 tests and replaces 1 (net +10): 2 for resolve dedupe and supersede (they replace round 1's stored-veto test), 4 for `rescoreResiduePairs`, 2 for newest-row binding in `residue.ts`, and 3 for sweep step 1d. Item 41 adds 5 |
| `npm run typecheck` | clean |
| Mutation, chunk 1 | Each reverted piece fails its test: residue reading every row; dedupe against any row (the original code); no step 1d; no recipe stamp (3 tests) |
| Mutation, chunk 2 | The pre-41 `pathb.ts` fails 4 of the 5 new tests. The fifth, `not_same` then `same` links, guards behaviour the old code already had |
| 9A gate | **`WP-9A gate: 50/50 PASS`**. Checks 47–50 are new, on `sb_wp9a_gate_e`, through the real sweep, re-score, band and `assertIdentity`. Mutation: the pre-41 code plus no band filter fails exactly 49 and 50 |
| PR 5 gate | 17/17 (`scripts/pathb-online/run_gate.sh` on scratch Postgres 18). `deriveListingInTx` is PR 5 code |

The new gate checks:

- **47.** Z's author is corrected (by SQL) and a full re-score runs. It writes exactly two
  newer, veto-free rows (XZ, YZ), and Z then joins {X, Y}.
- **48.** A newest row without the recipe makes the sweep enqueue and run one re-score. The next
  sweep is quiet.
- **49.** D0's author changes and the pairs are re-scored. D0's 9 band entries leave the band,
  while their older `proposed` rows stay in `evidence`.
- **50.** `same` a ref work, then `not_same` that work: unlinked, with `link` and `unlink`
  receipts.

A test-fake bug was found and fixed while building. `pathb.test.ts`'s `listing_links` read
handler also matched `DELETE FROM public.listing_links WHERE …`, so no unlink had ever gone
through that fake.

## Found while building (not fixed here)

- **Item 43.** When a listing-edit path lands (none exists; 8E's form only adds), it should
  re-resolve the edited listing and re-score its listing↔listing pairs. Until then, a corrected
  book needs `rescoreResiduePairs({ all: true })`.

## Needs after merge

- A records pass records the merge, deletes §16.6 rows 41 and 42, drops item 42 from L2's
  dependencies, and moves the §16.5 baseline (npm 493 after round 1, 9A gate 50/50). Done in the main-merge phase's
  chunk 0.
- **Live:** like all of Path B, the writer, the re-score and step 1d stay dormant until L2
  (`130600`) and `PATHB_ONLINE_ENABLED`.
