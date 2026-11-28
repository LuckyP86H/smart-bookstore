# Items 11 + 38 build log: listing↔listing evidence and the review band's listing candidates

**Status: merged as #103 (`2ed3a93`, 2026-11-28, on the reviewer's round-2 approval).** Branch `feat/p4-item11-listing-evidence`, cut from
`feat/worker-native-route-b` @ `e1a5ed8` (after #102). Built 2026-11-28. Nothing was written
to a live database, nothing was deployed, and no secret was used.

## Scope vs plan

The governing text is §16.6 items 11 and 38. On 2026-11-28 the owner approved item 11 "as
proposed". After the first review, the owner also chose to **ship item 38 now** (it had been
deferred to 8E) and **approved the listing-`same` mint, with the review's two failure-path
fixes** (see "Review round 1"). Proposal (WP-9A Needs 3): in
`resolveListingPathB`, score the top-k other residue listings through `pathb_bands` and write
`candidate_listing_id` evidence. Until now nothing wrote it, so the veto input of
`residue.ts` was empty and only `not_same` assertions constrained groups.

Two scope readings, both stated here for review:

1. **Who is blocked.** The proposal says residue listings. §3.2 says the residue is blocked
   "against other unlinked listings". In practice `pathb_resolve` runs on *unlinked* listings
   (sweep step 1b), and residue members are rarely resolved again. Taken literally, the writer
   would almost never fire. So the blocking covers listings with **no reference link** on both
   sides: unlinked listings, plus members of residue local works (`RESIDUE_BLOCKING_SQL`). An
   unlinked listing's vetoes bind as soon as it enters the residue.
2. **What a confirm does (item 38).** A listing↔listing `same` between listings outside the
   residue was ignored (`endpoint_not_residue`), so the band's new Confirm button would have
   done nothing for unlinked pairs. The listing-`same` branch now applies decision 40's
   `automatic` mint to each **unlinked** endpoint first. A ref-linked endpoint is left alone.
   This extends decision 40 to listing↔listing `same`; the owner approved it on 2026-11-28.
   If the pair would still be ignored (a ref-linked or pinned endpoint), the mint rolls back and
   only the assertion is recorded.

## What shipped

- **`worker/src/db/pathb.ts`:**
  - **Residue blocking.** `RESIDUE_BLOCK_K = 10`.
    - `residueBlockingEligible` and `residueCandidateRows` find the candidates. The coarse
      filter is title trigram (the greater of the normalised key against the facet `title_key`
      and the raw lower-cased title against `lower(title)`), or an identical canonical ISBN.
      ISBN matches sort first, so they survive the top-k cut. Reference-linked listings are
      excluded.
    - Candidates map onto `CandidateRow`, so `bandsFor` compares two listings exactly as it
      compares a listing with an edition: one comparison implementation. The trigram is
      recomputed on both normalised keys.
  - **`rankResidueCandidates`.** It rejects a pair on any of four grounds:
    - a listing↔listing `not_same` on the pair, in either direction;
    - a work veto already stored on the pair, from either side (`stored_work_veto`);
    - a work veto;
    - a score below the lower threshold.

    The author verdict is computed in both directions, and the stronger one is used
    (`symmetricAuthorVerdict`), so the bands do not depend on which listing was resolved.

    Otherwise the pair is proposed.
  - **`resolveListingPathB`.** It writes those rows in the same transaction and `ai_runs`
    pair as the edition evidence. It skips a pair already stored with identical bands, from
    either side, and returns `listingRanked`.
  - **Listing-`same` mint** (`listingAssertionInTx`). See scope reading 2. The mint carries a
    `link` receipt with `manifest.via = "listing_same"`. If the group check then ignores the
    pair as `endpoint_not_residue`, or a link moved under the mint guard, the transaction
    rolls back and a second one records the assertion alone, as `keepRefLink` does for #102.
  - **Listing-`not_same` suppression.** The pair's proposed listing evidence is marked
    `rejected`, in both directions, mirroring ref-kind suppression. The bands are untouched,
    so a work veto in them still binds.
  - **`listReviewBand`.** It returns the other listing's id, title and author.
- **`backend/proto/bookstore.proto`** (additive), with `worker/src/gen/` regenerated.
  `frontend/src/gen/` is gitignored and built in CI.
  - `ReviewProposal` gains `candidate_listing_id`, `candidate_listing_title` and
    `candidate_listing_author` (fields 10–12).
  - The `candidate_kind` comment now lists `"listing"`, which closes item 37.
- **`worker/src/services/merchant.ts`:** maps the new fields.
- **`frontend/src/components/ReviewBand.tsx`:**
  - A listing pair renders as "→ possibly the same book as listing: <title> by <author>".
  - Its buttons assert with `candidate_kind = 'listing'`, and it has its own notices.
  - Reference proposals are unchanged.

## Design decisions

1. **Weights.** The fitted weights are the listing↔edition ones; no listing↔listing fit exists.
   The score only orders and gates the band. The part that binds the residue is the work veto,
   which is model-free (`companion_vs_parent`, `abridgement_mismatch`, `author_conflict`).
2. **No new migration.** `evidence.candidate_listing_id` and its one-candidate CHECK have
   existed since `130200`.
3. **Live state.** Like all of Path B, the writer needs `130600`, which provides `pathb_bands`
   and the model row. That is not applied live, so on live this stays dormant until L2.
4. **Confirmed proposals stay in the band.** This mirrors today's reference proposals: a `same`
   does not change the evidence outcome. Only `not_same` removes a proposal.

## Review round 1 (Lily, CHANGES_REQUESTED)

| Ask | Fix | Pinned by |
|---|---|---|
| Don't strand a singleton when the pair will be ignored | The mint rolls back on `endpoint_not_residue` and the assertion is recorded alone | vitest "with a ref-linked endpoint … rolls back"; gate 45 |
| Record-only fallback when a link moves under the guard | `NotResidueRoutable` from the mint → second transaction, no mint | vitest "if a link moves under the mint guard" |
| Author verdict depends on the direction | `symmetricAuthorVerdict`: both directions, stronger wins | vitest "the author verdict is symmetric" |
| A pair already vetoed should not be re-proposed | `stored_work_veto` reject from stored `candidate_listing_id` rows, either side | vitest "already carries a stored work veto" |
| Coarse recall misses raw-title matches; ISBN not prioritised | `greatest(...)` of both trigram forms; ISBN match first in `ORDER BY` | gate 46 (an ISBN pair past ten title-near decoys) |
| No RPC test of the new proposal fields | `ListReviewBand` listing-pair serialisation test | `merchant-pr5.test.ts` |
| Records: rows 11/37/38 deleted before merge; approval wording | Rows restored as "in review, #103"; approval recorded as above | plan §16.6 |
| Veto permanence (a stale veto binds forever) | Not changed here: logged as §16.6 item 42 | — |

Each new vitest case and both new gate checks fail when their fix is reverted.

## Tests and gates

| Check | Result |
|---|---|
| `npm test` | **475/475** (35 files). +11 tests over #102: 6 for the writer (writes and vetoes, ineligible listing, dedupe from either side, `not_same` pre-rejection, symmetric verdict, stored veto), 4 for item 38 (mint both, ref-linked endpoint rolls back, record-only fallback, `not_same` suppression) and 1 RPC serialisation test. The merchant assert test also asserts the mint |
| Mutation | old `pathb.ts`: the first 7 new tests fail; each review fix reverted alone: its test fails |
| `npm run typecheck` | clean |
| Frontend | `tsc -b` clean, `eslint` clean, `vite build` OK |
| 9A gate | **`WP-9A gate: 46/46 PASS`**. 9 new checks on a fifth fresh database, `sb_wp9a_gate_e`, through the real sweep → `loadListing` → `resolveListingPathB` → `pathb_bands` path. The driver's `sweep` op gained `"pathb": true` |
| UI | `ReviewBand` rendered in a throwaway harness (stub client, not committed) at `localhost`: both kinds render, and the three buttons sent `listing`/70 `same`, `listing`/72 `not_same` and `ref_work`/21 `same` |

The 9A gate covers:

- one row per pair, deduplicated across directions;
- W (ref-linked) and V (unrelated) never become candidates;
- `author_conflict` pairs are rejected with the veto;
- the next sweep writes nothing new;
- confirming X same Y mints and groups both;
- the stored veto refuses Z joining them, with a `work_veto` source;
- `not_same` suppresses P/Q and mints nothing;
- V `same` W (ref-linked) mints nothing and records the assertion;
- an identical ISBN survives the top-k cut past ten title-near decoys.

## Needs after merge

- Done in the latest-wins phase's records chunk: the merge is recorded, §16.6 rows 11, 37 and
  38 are deleted, and the §16.5 baseline is npm 475, 9A gate 46/46.
- Item 42 (veto permanence): the owner chose "newest bands + re-score" on 2026-11-28; it is
  built in the same phase (`docs/PHASE-LATEST-WINS-BUILD-LOG.md`).
