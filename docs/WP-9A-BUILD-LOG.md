# WP-9A build log: Path C residue grouping (P4 Step 10, first part)

**Status: merged** into `feat/worker-native-route-b` as PR #86, merge `eceeeea`, 2026-11-25.

Branch `feat/p4-wp-9a`, cut from `docs/p4-status-dispatch` @ `8f70953` (that is
`feat/worker-native-route-b` @ `4cbbc31` plus one docs commit). Built 2026-11-25. Published as
PR #86 (approved in review round 1). Nothing was written to a live database.

## Scope vs plan

The governing text is the §16.3 row for 9A: *"Path C: group the residue under explicit
group-level constraint checks (§3.2 rule 5: two groups holding a vetoed pair never merge),
offline + SQL, on fixtures."* Its gate: *"Test: a chain A~B~C where A⊥C never yields {A,B,C};
singletons rest by decision; receipts written per group change."*

§3.2 rule 5 says vetoes constrain groups, not only pairs, and that there are two veto sets. §3.6
says local works are derived, grouped under assertion/veto constraints, and that every group
merge or split appends an `identity_events` receipt with its evidence manifest.

**Completion claim, worded exactly:** the §16.3 9A gate is met. vitest covers the chain,
singletons and receipts, and so does the scratch-Postgres gate (18/18), which runs the real
migrations and the real module. The residue derivation is **not wired to any caller**: no
sweep, RPC or `assertIdentity` hook calls `deriveResidueGroups`. Wiring it needs files outside
this WP's paths; the proposed change is under "Needs from other WPs".

## What shipped, mapped to the plan

| Plan item | Shipped | Where |
|---|---|---|
| §3.2 rule 5: groups, not pairs | Constraint-checked union-find. A merge is refused when any cannot-link pair spans the two groups, and the refusal is reported with the blocking pair and its source (assertion ids or veto evidence ids) | `residue.ts` `groupResidue` |
| §3.2: two veto sets | Only `bands.work_veto` in listing↔listing evidence and work-level `not_same` bind grouping. Edition vetoes and edition-level `not_same` are reported (`edition_vetoes_not_binding`, ignored reason `edition_level_not_same`) | `groupResidue` |
| §3.2: singleton-by-default (T5 prior) | No assertion means no group. Every residue listing is in exactly one output group | `groupResidue` |
| Propose-only (upper threshold NULL) | Nothing is scored. Groups come only from human `same` assertions between two listings | module header |
| §3.6: stored vs derived | Reads `assertions` and `evidence` and never writes them. Writes only `local_works`, `works` (projection row for a new local work), `listing_links.local_work_id` / `derivation_run_id`, `identity_events`, and the `ai_runs` pair | `deriveResidueGroups` |
| §3.6: receipts with manifest | One receipt per changed group (`group_merge` when members came from 2+ prior local works, otherwise `group_split`). `listing_id` NULL, `local_work_id` = host, actor `path-c-residue@1`. `evidence_ids` = veto rows touching the group. The manifest holds same-assertion ids, cannot-links, refused merges, non-binding edition vetoes, moved listings and the run id. A veto row carrying both a work veto and edition vetoes lists the edition part as `edition_vetoes` on its cannot-link entry. `from_state` = full prior groups, `to_state` = new group | `deriveResidueGroups` |
| Small change + idempotence | Planner keeps each group on the local work it overlaps most (greedy, largest overlap first: in rare ties it can mint an extra local work where a maximum-weight matching would not; the partition stays correct). Unchanged groups are not touched. A re-run with no new input writes nothing, not even `ai_runs` | `planResidueChanges` |
| Membership filter reuse | `MEMBER_STATUS_SQL` imported from `works.ts`. `startRun`/`finishRun` from `ai/runs.ts`. `createDb` from `db/client.ts` in the gate driver | imports |

## Design decisions (each one is a reviewable choice)

1. **Constraint input = listing↔listing assertions.** 130600 made `listing` a legal kind on
   both sides, and listing ids are the stable ids §3.6 requires. A local work id is derived, so
   it is not stable.
2. **Edge order = the order people made them.** Greedy union with constraints depends on order
   (A~B, B~C, A⊥C gives {A,B},{C} or {A},{B,C}). Applying edges by the id of the first `same` in
   the pair's current run makes the batch result equal to deriving after every single assertion.
   The later conflicting `same` is the one refused. Row order never changes the result: both
   suites shuffle inputs and reverse the physical insert order.
3. **Latest assertion per pair wins.** The log is append-only, so a person can correct
   themselves either way. Earlier assertions are reported `superseded`.
4. **A veto binds even against a direct human `same`.** This is conservative: a refusal is
   visible and reversible, while a wrong merge poisons review sets. It differs from
   `deriveListingInTx`, which honours a `same` to a ref work regardless of vetoes. See owner
   question 1.
5. **Vetoes are read from stored evidence; nothing is computed live.** This keeps one comparison
   implementation (risk ④). No producer writes listing↔listing evidence yet, so the veto input
   is empty in production today (see Needs, item 3).
6. **Pinned groups are skipped.** If a group's local work is named by any `local_work`-kind
   assertion, or holds a listing that has one, `pathb.ts` put that link there. The residue
   derivation leaves the whole group alone and reports it. Without this fence the two
   derivations would fight, and neither would be idempotent.
7. **Emptied local works are kept, not deleted.** `identity_events.local_work_id` is `ON DELETE
   SET NULL`, so deleting one would erase the receipts' pointer, and assertions may name it.
   Its `works` projection row stays, with zero offers.
8. **A new local work gets a `works` row.** Title and author come from the group's lowest-id
   member listing, so `GetWork` by book id resolves.

## Deviations from the brief

- **No shared identity_events helper exists to import.** `identity.ts`, `pathb.ts`, `demo.ts`
  and `creations.ts` each inline their own `INSERT INTO identity_events`. `residue.ts` uses the
  same column shape as `demo.ts`, in one statement. Extracting a shared `appendIdentityEvent` is
  proposed under Needs, item 4. It is not done here because it would edit four files outside
  this WP.
- **Worktree base.** The worktree was created at `main` (`eff1c5d`). The empty branch was reset
  onto `8f70953` before any work, as briefed.
- **Gate scaffold.** The PR 5/6/7 gates use labelled replica tables and the VM's
  `pg_bootstrap.sh`. This gate instead applies **all 12 real migrations** with three labelled
  text substitutions plus a prelude (S1/S2/S3/P1, see `scripts/residue/README.md`). It
  bootstraps its own TCP-only cluster (`RESIDUE_GATE_BOOTSTRAP=1`). It also runs the real TS
  module, bundled by the repo's own esbuild, instead of replaying statements. No other gate was
  edited.

## Migrations and gates

No migration was added or changed. The WP-9A gate (`scripts/residue/run_gate.sh`, Postgres
18.3, scratch cluster on 127.0.0.1:55431, stopped afterwards) printed **18/18 PASS**:

1. all 12 migrations apply in order (S1=1, S2=3, S3=3)
2. chain A~B~C with A⊥C never yields {A,B,C}
3. earlier `same` wins; later B~C refused with its cannot-link reason
4. work veto E–F blocks the merge; edition-only veto + edition-level `not_same` do not split D,E
5. singletons rest by decision
6. exactly one receipt per changed group (2 × `group_merge`, actor = engine)
7. manifests carry assertion ids, cannot-links, refused merges, prior state
8. D,E receipt lists binding veto 9001 and non-binding edition veto 9002
9. one `ai_runs` row (`derive_residue_groups`, ok); moved links carry its id
10. assertions and evidence byte-identical
11. confirmed ref link, `demo_split`, `proposed` link and pinned group untouched
12. non-residue / pinned endpoints reported ignored
13. idempotent re-run writes nothing
14. later B⊥A supersedes A~B: A alone, the formerly refused B~C now holds (1 split + 1 merge)
15. C⊥B splits {B,C} onto a new local work (2 × `group_split`)
16. the new local work has its `works` projection row
17. quiet again afterwards
18. reverse physical insert order gives the identical partition

## Test tallies (final head)

| Check | Result |
|---|---|
| `npm ci` | ok |
| `npm test` | **314/314, 26 files** (baseline 293/293, 25 files; +21 in `residue.test.ts`, one added in review round 1) |
| `npm run typecheck` (`tsc -p worker/tsconfig.json --noEmit`) | clean |
| `scripts/residue/run_gate.sh` | **18/18 PASS** (run twice: own cluster, then bootstrap mode; run again in bootstrap mode at review head `db3f094`, 18/18) |
| `scripts/catalogue/test_pathb.py` | 28 passed |
| `scripts/catalogue/test_benchmarks.py` | 8 passed |
| `scripts/pathb-online/test_reembed_books.py` | **not run**: it imports `dynamic_credentials`, a VM-only module absent here |
| Root build + zero-`localhost` check | **not run**: `npm run generate:worker` downloads protoc over the network, which the brief forbids. No frontend or proto file changed |
| PR 5 / 6 / 7 Postgres gates | **not run**: no SQL migration was touched, and they need the VM data dir's `pg_bootstrap.sh` |

## Review round 1 (PR #86, approved)

The reviewer fixed three small items directly in `db3f094`:

- **B1.** The `FOR UPDATE OF ll` comment overclaimed. The lock only serializes concurrent
  `deriveResidueGroups` runs. `deriveListingInTx` takes no lock and can still interleave; the
  guarded move `UPDATE ... RETURNING` is what aborts the transaction. Comment corrected.
- **B2.** A veto row with both a work veto and edition vetoes dropped the edition part from the
  receipt. The `work_veto` cannot-link source now carries `editionVetoes`, emitted as
  `edition_vetoes` when non-empty. One test added (313 → 314).
- **B3.** The planner is greedy, not minimal. The `planResidueChanges` header now says so.
  Follow-up: this log and `scripts/residue/README.md` no longer say "minimal change".

The reviewer could not execute the Postgres gate (no Postgres in their VM). It was run here at
`db3f094`: 18/18 PASS, with npm 314/314 and a clean worker typecheck.

Left for the docs pass (outside 9A's files): the reviewer's note that `deriveListingInTx`
`chosen = same[same.length - 1]` can pick a `listing`-kind assertion is already Needs item 2;
nothing in plan §16 changes from this round.

## Needs from other WPs (proposed changes, not made)

1. **`worker/src/db/pathb.ts` `deriveListingInTx`, local_work branch.** A `same` assertion
   naming a `local_work` moves the listing onto it with no group check. That is the unchecked
   pairwise merge §3.2 rule 5 forbids: A same L(B) and C same L(B) put A and C together even if
   A⊥C. Proposal: in `assertIdentity`, translate a residue listing's `local_work` candidate into
   a listing↔listing assertion against a named member of L, chosen at write time, so the
   assertion names a stable id. Then call `deriveResidueGroups` in the same transaction
   (signature: `deriveResidueGroups({ run: tx, begin })`; add a `deriveResidueGroupsInTx(tx)`
   variant if preferred). Until then, `residue.ts` skips such groups as pinned.
2. **`AssertionInput.candidateKind`** (pathb.ts) and the proto `candidate_kind` need `'listing'`
   so the review band can write listing↔listing assertions. Today only SQL can write them. Also,
   in `deriveListingInTx`, `chosen = same[same.length - 1]` can pick a `listing`-kind assertion,
   which matches no branch and shadows an earlier ref-work `same`. Filter `same` to the three
   ref/local kinds there.
3. **A residue blocking writer.** §3.2 blocks the residue "against other unlinked listings", but
   nothing writes listing↔listing `evidence` rows (`candidate_listing_id`). Until something does,
   the veto input is empty and only `not_same` assertions constrain groups. Proposal: in
   `resolveListingPathB`, for a residue listing, score the top-k other residue listings with the
   same `pathb_bands` call and insert `candidate_listing_id` evidence (proposed/rejected).
4. **Shared receipt helper.** Extract `appendIdentityEvent(tx, {...})` into
   `worker/src/db/receipts.ts` and use it from identity/pathb/demo/creations/residue.
5. **Sweep hook** (`worker/src/db/sweep.ts`). Add a `residue_regroup` step that calls
   `deriveResidueGroups` when a listing↔listing assertion is newer than the newest
   `path-c-residue@1` receipt. Sweep 1a's per-listing receipt check is unaffected, because
   residue receipts carry `listing_id` NULL.
6. **WP-9B (refresh drill).** Run `deriveResidueGroups` after re-deriving links. Residue receipts
   with actor `path-c-residue@1` are the diff source for local works.

## Owner questions

1. Should a direct human `same` on the exact pair lift a hard work veto (e.g. a romanisation
   `author_conflict`)? Built: no, the veto binds and the refusal is reported (decision 4).
2. Is "latest assertion per pair wins" the right reading of the append-only log, rather than
   "any `not_same` dominates"?
3. Should emptied residue local works (and their zero-offer `works` rows) be garbage-collected?
   Built: kept (decision 7).

## Parked items (not done, by design)

- Wiring into the sweep / `assertIdentity` (Needs 1, 5).
- Minting singleton local works for unlinked ISBN-less listings: no writer exists, and it is out
  of 9A's scope. Today the residue population is listings that already have a local link.
- Visual: no user-visible surface changed, so none was made.
