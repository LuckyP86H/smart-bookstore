# WP-8A build log — B-photo pre-registration, scorer, ISBN self-grader

Branch `feat/p4-wp-8a`, cut from `8f70953` (`docs/p4-status-dispatch`,
which is `feat/worker-native-route-b` @ `4cbbc31` plus one docs
commit). Built 2026-11-25. Committed locally only: nothing was pushed,
and no PR was opened.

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
| Tests on synthetic answer files | `scripts/photo/test_score.py`, 47 tests, tmp fixtures only |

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
| `python -m pytest scripts/photo/test_score.py -q` | **47 passed** |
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

- **WP-S1 (capture contract):**
  (a) Confirm that an empty `true_edition_key` means a *decided* "no
  reference edition", the same as `true_work_key`. The scorer assumes
  it does.
  (b) One `photo_condition` per row means an adverse re-shoot of the
  same book needs its own row and `case_id`. Say so in the template
  notes, or add a re-shoot convention.
  (c) The proof that this pre-registration came first needs each
  photo's capture date. The contract has no date column, and WP-8B
  strips EXIF. A `captured_at` column, or committing photo hashes with
  dates, would close that.
  (d) Box truth is not in the contract. If the owner wants Box scored,
  S1 must define box annotations. Until then Box is unadmitted (PR-5).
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
