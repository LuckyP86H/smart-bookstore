# Items 11 + 38 build log: listing↔listing evidence and the review band's listing candidates

**Status: branch open for review.** Branch `feat/p4-item11-listing-evidence`, cut from
`feat/worker-native-route-b` @ `e1a5ed8` (after #102). Built 2026-11-28. Nothing was written
to a live database, nothing was deployed, and no secret was used.

## Scope vs plan

The governing text is §16.6 items 11 and 38. The owner approved item 11 "as proposed" on
2026-11-28, with item 38's UI in the same PR. Proposal (WP-9A Needs 3): in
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
   `automatic` mint to each **unlinked** endpoint first. A ref-linked endpoint is left alone,
   and the pair is reported as ignored, as before. **This extends decision 40 to listing↔listing
   `same`, so it needs the owner's explicit OK.** If the owner says no, the mint loop comes out
   and Confirm records the assertion only.

## What shipped

- **`worker/src/db/pathb.ts`:**
  - **Residue blocking.** `RESIDUE_BLOCK_K = 10`.
    - `residueBlockingEligible` and `residueCandidateRows` find the candidates. The coarse
      filter is title trigram on the facet `title_key` or `lower(title)`, or an identical
      canonical ISBN. Reference-linked listings are excluded.
    - Candidates map onto `CandidateRow`, so `bandsFor` compares two listings exactly as it
      compares a listing with an edition: one comparison implementation. The trigram is
      recomputed on both normalised keys.
  - **`rankResidueCandidates`.** It rejects a pair on any of three grounds:
    - a listing↔listing `not_same` on the pair, in either direction;
    - a work veto;
    - a score below the lower threshold.

    Otherwise the pair is proposed.
  - **`resolveListingPathB`.** It writes those rows in the same transaction and `ai_runs`
    pair as the edition evidence. It skips a pair already stored with identical bands, from
    either side, and returns `listingRanked`.
  - **Listing-`same` mint.** See scope reading 2. The mint carries a `link` receipt with
    `manifest.via = "listing_same"`.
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

## Tests and gates

| Check | Result |
|---|---|
| `npm test` | **471/471** (35 files). +7 tests: 4 for the writer (writes and vetoes, ineligible listing, dedupe from either side, `not_same` pre-rejection) and 3 for item 38 (mint both, ref-linked endpoint not minted, `not_same` suppression). The merchant RPC test now also asserts the mint |
| Mutation: old `pathb.ts` | all 7 new tests fail |
| `npm run typecheck` | clean |
| Frontend | `tsc -b` clean, `eslint` clean, `vite build` OK |
| 9A gate | **`WP-9A gate: 44/44 PASS`**. 7 new checks on a fifth fresh database, `sb_wp9a_gate_e`, through the real sweep → `loadListing` → `resolveListingPathB` → `pathb_bands` path. The driver's `sweep` op gained `"pathb": true` |
| UI | `ReviewBand` rendered in a throwaway harness (stub client, not committed) at `localhost`: both kinds render, and the three buttons sent `listing`/70 `same`, `listing`/72 `not_same` and `ref_work`/21 `same` |

The 9A gate covers:

- one row per pair, deduplicated across directions;
- W (ref-linked) and V (unrelated) never become candidates;
- `author_conflict` pairs are rejected with the veto;
- the next sweep writes nothing new;
- confirming X same Y mints and groups both;
- the stored veto refuses Z joining them, with a `work_veto` source;
- `not_same` suppresses P/Q and mints nothing.

## Needs after merge

- **Owner:** confirm or drop the listing-`same` mint (scope reading 2).
- A docs pass records the merge and moves the §16.5 baseline (npm 471, 9A gate 44/44).
