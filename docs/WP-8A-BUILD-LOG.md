# WP-8A build log — B-photo pre-registration, scorer, ISBN self-grader

**Status: merged** into `feat/worker-native-route-b` as PR #84, merge `cb78051`, 2026-11-25.

Branch `feat/p4-wp-8a`, cut from `8f70953` (`docs/p4-status-dispatch`,
which is `feat/worker-native-route-b` @ `4cbbc31` plus one docs
commit). Built 2026-11-25. Pushed as PR #84 (approved at `f9a8625`; Round 2 follow-ups after that).

## Scope vs plan

The governing text is the §16.3 row 8A: *"Pre-registration of B-photo
scoring, committed before any photo exists: field-exactness rules,
the 'partial' definition, Locate/Box IoU threshold, per-flow
keep/replace margin (§7.4), strata, minimum n per stratum with the
intervals it buys. Scorer + the ISBN check-digit self-grader (§7.1),
tested on synthetic answer files."* Gate: *"Pre-registration merged
(its git timestamp is the proof it came first); scorer tests green;
self-grader rejects every single-digit corruption of 1,000 valid
ISBNs from `isbn_index`."*

**Completion claim, worded exactly:** everything in the 8A row is built
and tested locally. The pre-registration is **committed**, not
**merged**. Merging is the owner's word, so that part of the gate is
open. The 1,000-ISBN check ran on `slice_editions.parquet` (see
deviation 1). Every number in the pre-registration is *proposed*, and
each needs the owner's nod before WP-8D runs.

## What shipped, mapped to the plan

| Plan item | Shipped |
|---|---|
| §7.1(b) exactness and "partial" defined before scoring | `research/b-photo/PREREGISTRATION.md` PR-1 (per-field normalisation: NFKC → OpenCC t2s → casefold → whitespace, then a P*/whitespace strip; ISBN via `canonicalise`; year as an int; the printing-line rule; the UBN rule; key rules), PR-2 (absent values and six outcomes; a missing row is never exact), PR-3 (partial, field by field; never in any decision). Committed alone as `f37a8ff`, before the scorer, so its timestamp stands apart |
| §7.1(c) first attempt only | PR-4. `score.py` scores only `attempt == 1`, counts later attempts per system and flow (`attempts.reasks`), and refuses duplicate first attempts |
| §7.1 strata | PR-6: `en`, `zh`（版权页）, `adverse` (sideways/low_light), `no_isbn` (split into 统一书号 / pre-ISBN), all derived from capture columns. Minimum n per stratum, with the Wilson width table produced by `score.py n-table` |
| §7.3 Locate/Box | PR-5: IoU ≥ 0.5 hit, 0.3–0.5 partial; Box admitted only at a Wilson lower bound ≥ 0.80 on ≥ 60 targets. `score.iou` / `box_outcome` |
| §7.3 candidate counts measured | PR-9: `candidates_raw` / `candidates_sent` / `subrequests` measurement rows; median/p90/p99/max, cap-binding share, and a client-side trigger (any invocation > 50 subrequests, or p99 > 40) |
| §7.4 keep/replace rule with a margin | PR-7: per-flow primary field. Keep only if minimum n is met, Jev − fallback ≥ 0.10, Jev's Wilson lower bound > the fallback's point estimate, and no powered plan stratum regresses by > 0.10. Anything else → the fallback ships. `score.decide` + `DecisionParams` mirror it |
| §7.1 free ISBN grader | `score.isbn_self_grade` (delegates to `canonicalise`), plus a per-system summary that splits labelled reads into valid-correct / valid-wrong (escaped) / invalid (caught) |
| Tests on synthetic answer files | `scripts/photo/test_score.py`, 57 tests, tmp fixtures only |

Reuse (§16.5): `canonicalise` is imported from
`scripts/catalogue/build_isbn_map.py`, `wilson` from
`scripts/catalogue/enzh_eval.py`, and `normalize_text`,
`extract_edition_statement`, `chinese_numeral_to_int`, `normalize_ubn`
and `language_tags` from `scripts/catalogue/facets.py`. The scorer puts
`scripts/catalogue` on `sys.path`, as `test_benchmarks.py` does. The
tests generate valid ISBN-13s by asking `canonicalise` which final digit
it accepts, so there is no check-digit copy even in the tests.
**Import cost:** `enzh_eval` pulls numpy, pyarrow, opencc, pypinyin
and `pathb`, and `build_isbn_map` pulls duckdb. That is ~0.28 s cold
(`python -X importtime`). It was accepted rather than copying the
9-line `wilson`.

**One new parser:** the printing-line key in `score.py`
(`第N次印` and number lines with the year group dropped). `git grep`
for 印刷/印次/printing line/number line found no existing parser in
`scripts/` or `worker/src`. WP-8E's printing-line facet writer should
import or mirror this one, not write a second (see Needs).

Machinery only: there is no user-visible surface, so there is no visual
(the PR 7 precedent).

## One-off check: self-grader vs 1,000 real ISBN-13s

Command (data dir read-only; nothing written there):

```
python scripts/photo/score.py selfgrade-check \
  --parquet /Users/phzxu/Downloads/projects/smart-bookstore/temp/smart-bookstore-seed-data/parquet/slice_editions.parquet --n 1000
```

Copied from the run:

| Measure | Value |
|---|---|
| Distinct valid 13-digit ISBNs in `slice_editions.isbn_13` | 12,711 |
| Sample (seeded, `random.Random(8)`) | 1,000 (978: 709 · 979: 291 · 9787: 3) |
| Originals accepted | 1,000 / 1,000 |
| Single-digit substitutions (13 positions × 9 digits × 1,000) | 117,000 |
| **Rejected** | **117,000 / 117,000** (0 escaped) |

This is expected arithmetic: weight 1 or 3, mod 10, so every
single-digit change moves the sum by a non-multiple of 10. The run
proves the implementation, not the maths. The sample holds only 3
Chinese-prefix (9787) ISBNs, so the run says nothing about ZH reading.
That is what B-photo itself measures.

## Deviations from the plan text

1. **ISBN source: `slice_editions.parquet`, not `isbn_index`.** The
   8A row names `isbn_index`, which is the live DB table (13,940 rows).
   The no-live-access rule and the brief point to the slice parquet
   that the live table was loaded from. 12,711 distinct valid 13-digit
   ISBNs were available.
2. **Base commit.** The worktree came up at `eff1c5d` (main). The
   empty branch was reset to the briefed base `8f70953` before any
   work.
3. **Flow (a)'s decision uses `edition_key`, not the field reads.**
   §7.2(a)'s product output is an edition identification, so that is
   the primary field. The six field reads are reported as secondary
   rows. This is proposed, and the owner may amend it before photos
   exist (PR-7).
4. **Paired 2×2 reported, not used.** A paired (McNemar/Newcombe)
   interval would fit the identical-set design better, but it needs a
   new CI helper, which the reuse map forbids. The rule uses `wilson`
   per system. The 2×2 is shown as context only.
5. **"Partial" never decides.** §7.1 asks for the definition only. The
   pre-registration also excludes partials from every decision, so
   they cannot be used to rescue a verdict after the fact.

## Test tallies (copied from runs at this head)

| Suite | Result |
|---|---|
| `python -m pytest scripts/photo/test_score.py -q` | **47 passed** at `a37683d`; **53 passed** after A1 (with S1's `capture_to_cases.py` @ `a6acf7c` on `PYTHONPATH`); **55 passed** after A2; **57 passed** after A3 (`scripts/photo scripts/enzh` together: **78 passed**) |
| `python scripts/catalogue/test_benchmarks.py` (imports undisturbed; baseline 8/8) | **8/8 unit tests passed** |
| `score.py selfgrade-check` (above) | 117,000 / 117,000 rejected |

Not run, with the reason:
- `npm test`, worker typecheck, root build: no JS/TS touched.
- `test_pathb.py`, `test_reembed_books.py`, PR 5/6/7 Postgres gates:
  no catalogue, Path B, pathb-online or SQL code touched. The only
  catalogue contact is read-only imports, covered by
  `test_benchmarks.py`.
- Catalogue selftest: needs the full data pipeline outputs, and
  nothing it covers was changed.

## Needs from other WPs

- **WP-S1 (capture contract):** all four original items (a)–(d) were
  closed by S1 commit `a6acf7c` (PR #83). See "Follow-up: amendment
  A1" below. What remains: **PR #84 now imports
  `scripts/enzh/capture_to_cases.py`, so #83 must merge before #84**
  (or #84 is stacked on it).
- **WP-8D (runner):** write answers in the JSONL shape above, with
  explicit `null` for "not printed". Keep `attempt` truthful (a retry
  after a transport error is attempt 2). Write the three PR-9
  measurement rows per invocation. Trigger flow (b) from the pre-model
  shortlist, so both systems face the same cases. Use system names
  `jev` and `workers_ai_vision`, or pass `--candidate` / `--fallback`.
- **WP-8E:** the printing-line key here is the only one in the repo.
  Reuse or mirror it (a parity test, if mirrored in TS) for the
  printing-line facet.
- **WP-H1:** `score.py` depends on `build_isbn_map.canonicalise`
  keeping its `(canonical | None, reason | None)` signature, as H1
  promised.
- **Plan §16 docs pass:** move 8A to "built, awaiting merge". Gate
  wording: the 1,000-ISBN check ran on the slice parquet, not
  `isbn_index` (deviation 1).

## Follow-up: amendment A1 (Box truth, date proof, re-shoots)

Trigger: WP-S1 commit `a6acf7c` (PR #83) extended the capture
contract. It added `captured_at` (required with a photo, plus a
`--not-before` check), four optional `box_*` columns (`x0 y0 x1 y1`
fractions of the upright image), re-shoot rows `<base>-R<n>`, and
confirmed that an empty `true_edition_key` means a decided "no
reference edition". This is one local commit on `feat/p4-wp-8a`
(PR #84).

| Request | Shipped |
|---|---|
| (1) Reader turning `box_*` into Box targets | `score.load_box_targets(cases)` → `(case_id, box column, scored field, [x0, y0, x1, y1])`, photographed and date-proven rows only. A bad box is a capture error. `score_box` scores an answer, and `score_boxes` adds per-column and pooled cells plus the PR-5 admission verdict (`result["box"]`) |
| (2) Pre-registration amended | §1 (23-column contract imported, re-shoots, `true_edition_key` confirmed), §6 PR-5 (Box truth source, answer shape, pooled admission), §7 (adverse via re-shoots), new §12 PR-10, and §13 amendment **A1** dated 2026-11-25 with a was/now/reason table. It states that no photo exists yet. No _(proposed)_ number changed |
| (3) `captured_at` as the order proof | PR-10: a photographed row counts only with `captured_at` ≥ **2026-11-26**, the first full day after `f37a8ff`. Same-day photos are excluded because a date-only value cannot prove they came after 02:30. A failing row is demoted to unphotographed and listed in `date_proof`. CLI `--not-before`, default 2026-11-26. `load_truth` now returns `(cases, date_proof)` |
| (4) Tests, README, build log | 6 new tests (53 total). README documents Box answer rows, `--not-before` and the dependency on #83 |

**Reuse:** `COLUMNS`, `BOX_FIELDS`, `RESHOOT_RE`, `parse_box` and
`parse_captured_at` are imported from WP-S1's
`scripts/enzh/capture_to_cases.py`, not re-implemented. The scorer's
`REQUIRED_COLUMNS` *is* S1's `COLUMNS`, so the contract has exactly
one definition. Cost: the capture contract now has one definition
instead of two, and #84 cannot run until #83 merges.

**Verification:** `capture_to_cases.py` is not on this branch. The
tests ran with S1's file at `a6acf7c` exported to a scratch directory
on `PYTHONPATH`, which stands in for #83 being merged. Nothing outside
the owned paths changed. As an integration check, S1's own
`capture_template.csv` at `a6acf7c` loads cleanly through `load_truth`
(superseded by A3: the template's `EXAMPLE` rows are now skipped, so
the template loads as 0 cases with 4 rows skipped):
- 3 photographed rows, 1 B-shelf-only row;
- `EXAMPLE-002-R1` maps to base `EXAMPLE-002` and lands in `adverse`;
- 5 Box targets;
- `date_proof` shows 3 photos dated 2026-12-01 and 0 excluded.

Without #83, importing `score.py` fails with a `ModuleNotFoundError`.
This was not run; it is a consequence of the import.

## Follow-up: amendment A2 (Round 1 review)

- Box admission is now scored per flow over that flow's PR-8 universe
  (`score_boxes` filters targets through `flow_universe`). PR-5 is
  amended to say so. Test: 60/60 zh boxes in flow (c), plus 40 en cases
  with box truth outside (c), give n = 60 and admitted. Before the fix
  that was n = 100 and not admitted.
- PR-8 flow (b) wording is tightened to "scored-field row", matching
  the scorer; test added (a measurement-only case is not in (b)).
- Merged #83's `00fcdf0` (S1 docs fix) per the review.

## Follow-up: amendment A3 (Round 2 review follow-ups)

- `unknown_case_ids` now also counts Box answer rows
  (`BOX_ANSWER_FIELDS`), so a Box row with a mistyped `case_id` is
  reported instead of vanishing. Test added.
- `load_truth` skips the template's `EXAMPLE*` rows by S1's rule. The
  rule was inline in S1's `validate_row`; it is now the named helper
  `capture_to_cases.is_example_case_id` (same behaviour, S1's 21 tests
  unchanged), which both S1 and `score.py` call, so it has one
  definition. The skipped count is `inputs.example_rows_skipped` and
  is printed in the report. `load_truth` now returns
  `(cases, date_proof, examples_skipped)`. Test added (S1's template:
  0 cases, 4 skipped). §1 Inputs gains one sentence, recorded as
  amendment A3; no _(proposed)_ number changed.
- Not done here: the §16.3 record gaps (`scripts/photo/README.md` in
  the 8A Owns row; "Depends on: #83") belong to the next §16.3 edit in
  the plan, not this PR.

## Owner decisions (before WP-8D runs; changes only before photos exist)

1. Nod to or amend each _(proposed)_ number: margin 0.10, stratum
   margin 0.10, minimum n (EN 60 · ZH 60 · adverse 40 · no-ISBN 30 ·
   flow a 150 · b 60 · c 60), IoU 0.5 / 0.3, Box bar (lower bound ≥ 0.80
   on ≥ 60), subrequest headroom 10.
2. The primary field per flow (flow (a) decided on `edition_key`).
3. Publisher exactness as **set equality** of the printed co-publishers.
   The alternative is "matches any one", which is more lenient.
4. Whether the no-ISBN minimum should rise from 30 to 40. At 30, the
   intervals for 0.8 and 0.5 still overlap slightly.
5. (A1) Box admission is pooled across the four box columns. Should it
   instead be decided per column, which needs ≥ 60 boxes of each kind?
6. (A1) The `captured_at` cutoff is 2026-11-26, which excludes
   same-day photos. Does the owner accept a date-only attested value as
   the proof, or also want photo hashes committed at capture?
