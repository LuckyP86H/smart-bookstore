# WP-H5 build log: sweep 1a skips listing↔listing assertions

**Status: merged as #96 (`23686ac`, 2026-11-27).** Branch `feat/p4-wp-h5`, cut from `feat/worker-native-route-b`
@ `fe43353`. Built 2026-11-27. Nothing was written to a live database, nothing was deployed, no
secret was used, and no network call was made beyond `git fetch`.

## Scope vs plan

The governing text is §16.6 item 39: *"Sweep step 1a still enqueues one no-op `rederive` for the
left listing of each listing↔listing assertion; skip those."* It came from H3's deviation
(`docs/WP-H3-BUILD-LOG.md`, "Sweep 1a was not changed"). Owns: `worker/src/db/sweep.ts`,
`worker/src/db/sweep.test.ts` and this log. No other file was touched.

**Completion claim, worded exactly:** sweep 1a no longer enqueues a `rederive` for a listing whose
only unsettled assertions are listing↔listing. A listing with an unsettled ref/local assertion is
still enqueued, as before. Step 1c's SQL is unchanged byte for byte. This is shown in vitest (text
level) and on scratch Postgres by a check that runs the shipped 1a / 1c SQL. That check was run
(12/12) but is **not committed** (see Deviations). `npm test`, the worker typecheck and the PR 5
gate pass.

## The claim was checked first

The brief said to stop if a listing↔listing assertion could change `deriveListingInTx`'s outcome
in any case. It cannot. `deriveListingInTx` (`worker/src/db/pathb.ts:859`) reads every
`left_kind = 'listing'` assertion, then uses them in exactly three places:

| Branch | What it matches | Listing↔listing effect |
|---|---|---|
| Suppression of proposed evidence (`pathb.ts:896`) | `not_same` with `right_kind` `ref_edition` / `ref_work` | none: a `listing` right kind never matches |
| Link target from `same` (`pathb.ts:916`) | `same` filtered through `DERIVED_KINDS` (`ref_edition`, `ref_work`, `local_work`, since H3 item 6) | none: filtered out |
| Unlink on `not_same` against the current target (`pathb.ts:963`) | `ref_work` / `ref_edition` / `local_work` ids | none: a listing↔listing `not_same` never unlinks |

The only other use is the receipt's `manifest.assertion_ids`, written only when the link changed,
and the change itself never depends on a listing↔listing row. So the outcome (link, unlink,
suppression count, receipt or not) is a function of the ref/local assertions alone. Listing↔listing
pairs are `deriveResidueGroups`' input, applied by `assertIdentity` in the asserting transaction
and caught by step 1c's `residue_regroup` otherwise (H3 design decisions 1 and 5).

## What shipped, mapped to the plan

| §16.6 item | Shipped | Where |
|---|---|---|
| 39: skip listing↔listing in 1a | 1a's row source gains `AND a.right_kind <> 'listing'`. So do both "newest assertion" subqueries: the receipt comparison (`a2`) and the done-task settle marker (`a3`) | `worker/src/db/sweep.ts:150`, `:163`, `:174`; comments `:25`, `:141` |
| tests | 4 new vitest cases: a listing↔listing assertion enqueues no `rederive`; ref_edition / ref_work / local_work still do (a listing with both kinds once); the SQL carries the filter in all three places; 1c still enqueues `residue_regroup` and its SQL still reads `right_kind = 'listing'` | `worker/src/db/sweep.test.ts:415` (fixture hook `:27`, 1a handler `:39`) |

## Design decisions

1. **The filter is in all three places, not only the row source.** Filtering only the row source
   would leave a gap: a listing with a settled ref assertion (receipt or done task at T1) and a
   later listing↔listing assertion (T2) would still compare T2 against T1 and re-enqueue, which
   is the same no-op `rederive` item 39 asks to drop. The scratch check shows the base SQL doing
   exactly that (L7, L9 below). The settle question 1a asks is "is the newest assertion
   `deriveListingInTx` acts on newer than its last derivation?", so all three read the same set.
2. **`<>` is safe.** `assertions.right_kind` is `NOT NULL` with a check constraint, so `<>` cannot
   drop a row through a NULL.
3. **Write-time suppression is unaffected.** One incidental effect of the old no-op rederive was
   to re-run evidence suppression. `resolveListingPathB` already applies the same rule when it
   writes evidence (`isSuppressed`, `pathb.ts:622`, `:670`), and a ref `not_same` written later
   still triggers 1a on its own. Nothing relied on a listing↔listing assertion to trigger that.
4. **The vitest fake honours the filter only if the SQL text carries it.** `FakeDb` cannot run SQL.
   With `assertionFixture` set, its 1a handler drops `listing` rows only when the query it receives
   contains `a.right_kind <> 'listing'`. The tests therefore fail on the base `sweep.ts` (checked:
   4 failed, 10 passed against `fe43353`'s file) and pass on the new one. The SQL's real semantics
   are the scratch check's job.

## Deviations from the brief

- **The real-Postgres check is not committed.** No committed gate replays sweep 1a's SQL
  (`scripts/pathb-online/gate.py` covers the migration, bands, the claim loop and F2, not the
  reconcile queries), and `scripts/` is outside H5's Owns. The check lives in the scratchpad
  (`h5pg/h5_check.py`). It imports `gate.py`'s scaffold and the verbatim PR 5 migration, extracts
  the 1a and 1c SQL from `worker/src/db/sweep.ts` (new) and from the base file (old), seeds nine
  listings and compares. Folding it into a committed gate is under Needs 1.

## Tests and gates (final head)

| Check | Result |
|---|---|
| `npm ci` | ok |
| `npm test` | **457/457, 35 files** (baseline 453/453, 35 files; +4, all in `sweep.test.ts`) |
| new sweep cases against the base `sweep.ts` | 4 failed, 10 passed (the new cases fail without the change) |
| `npx tsc -p worker --noEmit` | clean (exit 0) |
| PR 5 gate (`scripts/pathb-online/gate.py`, `PATHB_GATE_ADMIN` → scratch 127.0.0.1:55432) | **17/17 PASS** (`GATE RESULT: PASS (0 failures)`) |
| H5 scratch Postgres check (not committed; see Deviations) | **12/12 PASS**. Base 1a → `[1, 3, 5, 6, 7, 9, 11]`; new 1a → `[5, 6, 11]`; 1c SQL byte-identical, due with no residue receipt and settled by a newer one |
| PR 6 gate, PR 7 gate, 9A residue gate | not run: no SQL they replay was touched |
| `test_pathb.py`, `test_benchmarks.py`, `test_reembed_books.py` | not run: no Python or catalogue file was touched |
| Root `npm run build` + zero-`localhost` | not run: no frontend or build input was touched |
| `wrangler deploy --dry-run`, cold start | not run |

Scratch-check listings (left listing: assertions, then base / new 1a): L1 listing `same` only →
enqueued / skipped; L3 listing `not_same` only → enqueued / skipped; L5 `ref_work` `same`, no receipt
→ enqueued / enqueued; L6 `local_work` `not_same` → enqueued / enqueued; L7 `ref_work` then receipt
then listing `same` → enqueued / settled; L9 `ref_edition` then done task then listing `not_same` →
enqueued / settled; L11 listing `same`, receipt, then `ref_work` → enqueued / enqueued; L13 settled and
L14 open task → neither.

Scratch cluster: data dir `…/scratchpad/pg-l1`, 127.0.0.1:55432, Postgres 18.3. It was started for
these runs and stopped afterwards. The check drops its own `sb_h5_check` database at the end.

## Needs from other WPs (proposed changes, not made)

1. **H4 / 9A's gate (`scripts/residue/gate.py`, or `scripts/pathb-online/gate.py`).** Fold the
   H5 check's nine-listing 1a fixture into the committed gate beside H3's routing and sweep steps
   (§16.6 item 36), so the reconcile SQL has a committed real-Postgres proof.

## Parked items and owner questions

- None new. Item 11 (a writer for listing↔listing evidence) still feeds only step 1c, which this
  change leaves alone.
- Visual: machinery only, no user-visible surface changed, so none was made (the PR 7 precedent).

## State changes for §16 (for the docs pass, not applied here)

- §16.6: item 39 closes on merge.
- §16.6 item 36 (H4): optionally widen it to include the H5 1a fixture (Needs 1).
- `make_dispatch_visuals.py`: H5 row → built, PR pending review.
