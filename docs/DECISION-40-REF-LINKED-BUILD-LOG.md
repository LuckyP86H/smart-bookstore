# Decision 40 build log, ref-linked half: route a ref-linked `local_work` `same` through the group check

**Status: merged as #102 (`e1a5ed8`, 2026-11-28).** Branch `feat/p4-d40-ref-linked`, cut from
`feat/worker-native-route-b` @ `bd113c6`. Built 2026-11-28. Nothing was written to a live
database, nothing was deployed, and no secret was used. The unlinked half is #98; its log is
`docs/DECISION-40-BUILD-LOG.md`.

## Scope vs plan

The governing text is §16.6 decision 40, "Still open". The owner chose on 2026-11-28 to **route
the ref-linked half through the check**, the same way as the unlinked half, and if the merge is
refused, to **keep the reference link**.

A ref-linked listing is one linked to a reference edition or work (any status) and not to a
local work. A listing already on a local work keeps the direct path, as before. So does any
listing whose group is pinned by a `local_work` assertion.

## What shipped

All changes are in `worker/src/db/pathb.ts`:

- **`isRefLinked`.** `assertLocalWorkViaResidue` now mints a singleton residue local work for an
  unlinked **or** ref-linked asserting listing. The new link is `automatic`, as in #98. It
  replaces the reference link inside the routed transaction.
- **Mint guard.** `mintResidueSingleton`'s upsert guard is now the link read before the mint:
  `edition_ref_id` / `work_ref_id IS NOT DISTINCT FROM` the values read, and
  `local_work_id IS NULL`. If the link moved underneath, the call takes the existing
  `NotResidueRoutable` fallback.
- **Applied merge.** The receipt is `relink`, not `link`. Its `from_state` carries the
  reference link, and the manifest gains `scope: "ref_linked"`. The unlinked half's receipt now
  carries `scope: "unlinked"`.
- **Refused merge (`RefLinkRefused` → `keepRefLink`).** The routed transaction rolls back, mint
  included, so the reference link stays. A second transaction writes only the
  listing↔listing `same`, with the same `[local_work L via listing M]` note.
  `AssertionResult.refLinkKept` returns the refusal, with its assertion ids pointing at the
  persisted row. The API response shows `linkStatus = "unchanged"` and the reference ids.
- **`deriveListingInTx` guard (`residueOwned`).** Once a routed listing↔listing `same` has
  moved a listing onto a residue local work, an older ref/local `same` no longer pulls it back
  when the listing is re-derived. The guard applies only when two things hold: the newest
  `same` of any kind is listing-kind, **and** the listing sits on a local work
  `created_from = 'residue'`. A listing-kind `same` on a listing that is *not* residue was
  ignored by the residue derivation, so there the older ref `same` still governs. That keeps
  §16.6 item 6's behaviour unchanged.

## Design decisions

1. **The refusal keeps the human judgement.** The assertion is the record of what the merchant
   said, so it is written even when the merge is refused. It moves nothing:
   - the residue derivation reports it as `endpoint_not_residue` while the listing is
     ref-linked;
   - `deriveListingInTx` never acts on a listing-kind row;
   - sweep step 1a ignores listing↔listing rows (H5).

   Sweep step 1c runs **one** no-op regroup for it, then settles (gate check 37).
2. **No receipt on a refusal.** The link did not change. `identity_events.event_type` has no
   value for a refusal, and a `link`/`relink` row would claim a change that never happened. The
   unlinked half is different: its refused listing does move, onto its singleton, so it keeps
   its `link` receipt with `routing_outcome: "refused"`.
3. **Two transactions, not a savepoint.** The refused attempt's residue summary describes
   writes that were rolled back, including any unrelated pending regroups. So `residue` is
   `null` on this outcome, and only the refusal itself is returned. The pending regroups are
   applied by sweep 1c.
4. **Why the re-derive guard is needed.** Without it, a listing whose reference link came from
   a human ref `same` returns to that reference work on its next re-derive. Gate check 34 fails
   (36/37) when the guard is removed; with the guard it passes.

## Tests and gates

| Check | Result |
|---|---|
| `npm test` | **464/464** (35 files): 4 new tests in `pathb.test.ts`, and 2 reworked tests that had pinned the old ref-linked direct path |
| `npm run typecheck` | clean |
| Mutation: old `pathb.ts` | the 2 ref-linked routing tests fail |
| Mutation: guard removed | the re-derive test fails (vitest), and gate check 34 fails (36/37) |
| 9A gate (`scripts/residue/run_gate.sh`) | **`WP-9A gate: 37/37 PASS`**: 7 new decision-40 checks on a fourth fresh database, `sb_wp9a_gate_d`, covering both halves on real Postgres through the real `assertIdentity` and `runSweep` |

The two reworked tests are "falls back when the asserting listing is not residue" and the
pinned fallback. The first now uses a listing on a `demo_split` local work. The second pins L
with a pre-H3 `local_work` assertion. The old test had used a ref-linked listing for both, and
that case now routes.

## Found while building (not fixed here)

`deriveListingInTx` never unlinks on a `not_same` that follows a `same` on the **same**
reference target. With any `same` present, `target` is a fresh object, so the
`target === existing` test that gates the `not_same` check is always false. A throwaway probe
confirmed it: `same` ref_work 21, then `not_same` ref_work 21, leaves the listing on 21. The
function's own comment says such a `not_same` unlinks. Logged as §16.6 item 41.

## Needs after merge

- A docs pass records the merge commit and moves the §16.5 baseline (npm 464, 9A gate 37/37).
- Item 11 (listing↔listing evidence, with item 38's UI) is next. The owner approved it as
  proposed on 2026-11-28. It also edits `pathb.ts`, so it starts from this PR's merge.
