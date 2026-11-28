# Decision 40 build log: mint a singleton for an unlinked `local_work` `same`

**Status: merged as #98 (`03617ec`, 2026-11-27).** Branch `feat/p4-decision-40`, cut from
`feat/worker-native-route-b` @ `fe43353`. Built 2026-11-27. Nothing was written to a live
database, nothing was deployed, and no secret was used.

## Scope vs plan

The governing text is §16.6 decision 40. The owner approved the proposal on 2026-11-27 with the
minted link status **`automatic`** and the narrower **unlinked-only** scope: an unlinked listing
that asserts `same` on a local work is minted a singleton residue local work at assertion time and
then routed through the same group check as a residue listing. Ref-linked asserting listings and
groups pinned by a pre-H3 `local_work` assertion remain on the direct path for now.

**Completion claim, worded exactly:** the unlinked case now routes through `deriveResidueGroups` in
the same transaction; a cannot-link across the two groups refuses the merge and leaves the asserting
listing on its minted singleton. The pinned-target fallback rolls the mint back and takes the direct
path. `npm test` and the worker typecheck pass at the final head. A real-Postgres run was **not**
run on this VM (no Postgres); CI is the real-Postgres-adjacent check available for this branch, and
the committed residue gate fold remains H4 item 36.

## What shipped

| Decision 40 requirement | Shipped | Where |
|---|---|---|
| Mint a singleton residue local work for an unlinked asserting listing | `mintResidueSingleton` inserts a `created_from = 'residue'` local work, its `works` projection, and a local-alone `listing_links` row with status `automatic`. The link upsert only overwrites a still-unlinked row; otherwise the routed transaction rolls back | `worker/src/db/pathb.ts` |
| Route the minted listing through the group check | `assertLocalWorkViaResidue` mints before writing the translated listing↔listing assertion, then runs `deriveResidueGroups` in the same transaction | `worker/src/db/pathb.ts` |
| The minted singleton is not pinned before derivation | The translated assertion is listing↔listing, not `local_work`, so `residue.ts`'s pin rule does not pin the minted work; the refusal test asserts the listing is not in `skippedPinnedListings` | `worker/src/db/pathb.test.ts` |
| Rule-5 refusal still holds for the newly routed unlinked case | A standing A⊥U cannot-link refuses U's merge into {A,B}; U stays on the minted singleton and no `local_work` assertion is written | `worker/src/db/pathb.test.ts` |
| Pinned-endpoint fallback case | When a prior direct assertion pins the target local work, the routed attempt rolls back the mint and the direct path writes the `local_work` assertion | `worker/src/db/pathb.test.ts` |
| Receipts record the minting and routing outcome | A `link` receipt records the minted singleton, target local work, member listing, assertion id, and `routing_outcome` (`applied` or `refused`); group changes keep their `path-c-residue@1` receipts | `worker/src/db/pathb.ts` |

## Design decisions

1. **`automatic`, not `confirmed`.** The singleton is system-minted scaffolding so the routed check
   can run. The human judgement is already stored as the assertion itself; labelling the minted link
   `confirmed` would overstate what the human confirmed.
2. **Unlinked means no link target.** A missing `listing_links` row is minted. A ref-linked listing
   or one already on a local work is not. A stored row with edition, work and local-work ids all NULL
   cannot exist: the `listing_links_one_target_shape` CHECK (migration `20261111130200`) requires
   exactly one target shape, so `isUnlinked`'s all-NULL branch is unreachable dead defense, kept
   harmless. (Corrected on review, 2026-11-27; this rationale previously described that branch as a
   real mintable state.)
3. **Fallback keeps one pin rule.** If `deriveResidueGroups` reports the translated pair as
   `endpoint_not_residue` (for example because the target group is pinned), the routed transaction
   rolls back, mint included, and the existing direct path runs. No second pin rule is copied into
   `pathb.ts`.
4. **Result surface.** `AssertionResult` gains `mintedLocalWorkId` so callers and tests can see the
   scaffolding that was created. The RPC response is unchanged.

## Tests and gates

| Check | Result |
|---|---|
| `npm test` | **456/456, 35 files** (baseline 453/453; +3 decision-40 cases in `pathb.test.ts`) |
| `npm run typecheck` | clean (exit 0) |
| Targeted residue routing tests | 10 passed |
| Real Postgres | **not run** on this VM (no Postgres available) |

## Needs after merge

- The docs pass landed in this PR (`9e3e62ba`): §16.6 decision 40 was narrowed to its ref-linked remainder, not marked done, and the dispatch board is refreshed — no post-merge docs pass is owed for the board. Item 40 closes only when the ref-linked half lands.
- H4 item 36 (fold H3's real-Postgres routing/sweep check into `scripts/residue/gate.py`) remains
  separate; decision 40's pinned fallback is covered in vitest here.
