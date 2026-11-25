# PR 1 — Catalogue slice, benchmarks, and baselines

The Step 1 report for the smart-bookstore P4 build
(`P4-BOOKS-FINAL-PLAN.md` §9 Step 1): the offline Open Library slice, the
§3.4 benchmark suites built from it, and the two baselines every later
identity-engine number must beat — exact-ISBN-only and naive trigram
title match.

**This file is a template plus a rendered report.** Every measured cell
is a token cell that `baselines.py` refills in place from
`slice_manifest.json`, `benchmarks_manifest.json`, and
`baseline_results.json` under `$DATA_DIR/out/`:

```bash
$DATA_DIR/venv/bin/python scripts/catalogue/baselines.py            # score + render
$DATA_DIR/venv/bin/python scripts/catalogue/baselines.py --render-only
```

A cell whose value is unavailable renders as `PENDING` — a `PENDING`
cell means "not measured yet", never zero. Do not edit token cells by
hand; the `<!--TOK:...-->` markers must survive for re-rendering.

**v2 (2026-11-13):** the numbers below are the v2 re-measurement,
taken after the PR #62 review fixes. See §6 for what changed, what
did not, and why v2 supersedes the v1 figures.

**v3 (2026-11-22):** the token cells below have since been refilled
by the v3 re-measurement (PR 1 v3 pass). See §7 for the old → new
record; §7 supersedes §6 where the two differ.

<!--
TOKENS (filled by baselines.py; names listed without braces on purpose):
SLICE_MANIFEST_GENERATED_AT, BENCHMARKS_MANIFEST_GENERATED_AT,
BASELINE_RESULTS_GENERATED_AT,
SLICE_WORKS_FILE, SLICE_WORKS_BYTES, SLICE_WORKS_SHA256_16, SLICE_WORKS_ROWS,
SLICE_EDITIONS_FILE, SLICE_EDITIONS_BYTES, SLICE_EDITIONS_SHA256_16,
SLICE_EDITIONS_ROWS,
SLICE_AUTHORS_FILE, SLICE_AUTHORS_BYTES, SLICE_AUTHORS_SHA256_16,
SLICE_AUTHORS_ROWS,
STRATUM_MANY_EDITIONS_WORKS, STRATUM_COLLISIONS_WORKS, STRATUM_EN_ZH_WORKS,
STRATUM_REPRINT_CHAINS_WORKS, STRATUM_NULL_ISBN_PRE1987_ZH_WORKS,
STRATUM_CANON_WORKS, STRATUM_SHELF_WORKS,
ISBN_MAP_ROWS, ISBN_MAP_DISTINCT_ISBN13,
B_MASK_ROWS, B_OPEN_ROWS, B_PAIRS_ROWS, B_ENZH_ROWS,
ISBN_ONLY_MASK_AUTO_LINKS, ISBN_ONLY_MASK_CANDIDATE_RECALL,
ISBN_ONLY_OPEN_AUTO_LINKS, ISBN_ONLY_OPEN_CANDIDATE_RECALL,
PATH_A_CONTROL_CASES, PATH_A_CONTROL_HITS, PATH_A_CONTROL_HIT_RATE,
TRGM_THRESHOLD,
TRGM_BMASK_CASES, TRGM_BMASK_CANDIDATE_RECALL, TRGM_BMASK_N_PREDICTED,
TRGM_BMASK_CORRECT, TRGM_BMASK_PRECISION,
TRGM_BOPEN_CASES, TRGM_BOPEN_CANDIDATE_RECALL, TRGM_BOPEN_N_PREDICTED,
TRGM_BOPEN_PRECISION, TRGM_BOPEN_FALSE_LINK_RATE,
BPAIRS_POS_N, BPAIRS_POS_FRAC_GE, BPAIRS_NEG_N, BPAIRS_NEG_FRAC_GE
-->

## 1. Snapshot

Data lives outside the repo under `$DATA_DIR`
(`~/workspace/review-scratch/smart-bookstore-p4-data/`). The slice is
reproducible from the dump snapshot recorded by the fetch manifest
(see `manifest.example.json` for that manifest's shape): same inputs →
same slice, byte-for-byte.

| Artifact | Generated at | Rows |
|---|---|---|
| Slice (`slice_manifest.json`) | <!--TOK:SLICE_MANIFEST_GENERATED_AT-->2026-11-13T05:39:32Z<!--/TOK--> | — |
| Benchmarks (`benchmarks_manifest.json`) | <!--TOK:BENCHMARKS_MANIFEST_GENERATED_AT-->2026-11-22T06:13:02Z<!--/TOK--> | — |
| Baselines (`baseline_results.json`) | <!--TOK:BASELINE_RESULTS_GENERATED_AT-->2026-11-22T06:15:20Z<!--/TOK--> | — |

| Slice output | Rows | Parquet bytes | sha256 (first 16) |
|---|---|---|---|
| <!--TOK:SLICE_WORKS_FILE-->slice_works.parquet<!--/TOK--> | <!--TOK:SLICE_WORKS_ROWS-->4993<!--/TOK--> | <!--TOK:SLICE_WORKS_BYTES-->920561<!--/TOK--> | <!--TOK:SLICE_WORKS_SHA256_16-->05ab34b3c07733aa<!--/TOK--> |
| <!--TOK:SLICE_EDITIONS_FILE-->slice_editions.parquet<!--/TOK--> | <!--TOK:SLICE_EDITIONS_ROWS-->20000<!--/TOK--> | <!--TOK:SLICE_EDITIONS_BYTES-->1143732<!--/TOK--> | <!--TOK:SLICE_EDITIONS_SHA256_16-->ea1ac82dbbd9c3b9<!--/TOK--> |
| <!--TOK:SLICE_AUTHORS_FILE-->slice_authors.parquet<!--/TOK--> | <!--TOK:SLICE_AUTHORS_ROWS-->5070<!--/TOK--> | <!--TOK:SLICE_AUTHORS_BYTES-->401980<!--/TOK--> | <!--TOK:SLICE_AUTHORS_SHA256_16-->4246d453cad2cb7f<!--/TOK--> |

Full-catalogue ISBN map (stays on the laptop / VM, feeds Path A):
<!--TOK:ISBN_MAP_ROWS-->37168957<!--/TOK--> rows,
<!--TOK:ISBN_MAP_DISTINCT_ISBN13-->34612211<!--/TOK-->
distinct ISBN-13s.

## 2. The slice (§4.3) — estimates replaced by measurements

Selection is adversarial by construction (§4.3): each selected work is
tagged with every stratum it belongs to (post-trim counts; a work in two
strata counts in both).

| Stratum | Rule (short) | Works measured |
|---|---|---|
| many_editions | Top works by edition count (~1,500) | <!--TOK:STRATUM_MANY_EDITIONS_WORKS-->1500<!--/TOK--> |
| collisions | Normalised title shared by ≥ 3 distinct works (cap ~800) | <!--TOK:STRATUM_COLLISIONS_WORKS-->1448<!--/TOK--> |
| en_zh | ≥ 1 `eng` edition and ≥ 1 `chi`/`zho` edition (~1,200, weighted up) | <!--TOK:STRATUM_EN_ZH_WORKS-->1200<!--/TOK--> |
| reprint_chains | ≥ 8 editions spanning ≥ 20 years (~600) | <!--TOK:STRATUM_REPRINT_CHAINS_WORKS-->600<!--/TOK--> |
| null_isbn_pre1987_zh | ≥ 1 edition with no ISBN, `chi`/`zho`, year < 1987 (cap ~800) | <!--TOK:STRATUM_NULL_ISBN_PRE1987_ZH_WORKS-->800<!--/TOK--> |
| canon | First-listed author's death year ≤ 1928 and ≥ 5 editions (cap ~600) | <!--TOK:STRATUM_CANON_WORKS-->600<!--/TOK--> |
| shelf | Owner's shelf work keys, if the file exists | <!--TOK:STRATUM_SHELF_WORKS-->0<!--/TOK--> |
| **Total (union, de-duplicated)** | Trim rule and edition-cap rule are recorded in `slice_manifest.json` | **<!--TOK:SLICE_WORKS_ROWS-->4993<!--/TOK--> works / <!--TOK:SLICE_EDITIONS_ROWS-->20000<!--/TOK--> editions / <!--TOK:SLICE_AUTHORS_ROWS-->5070<!--/TOK--> authors** |

Why collisions measured 1,448 against its ~800 cap: the cap is a
target, not a hard limit. Collisions works are selected and trimmed in
whole normalised-title groups — the never-split-a-group rule — and a
few normalised titles are shared by thousands of distinct works, so
keeping groups whole let the stratum overrun to 1,448 rather than
splitting a group to hit the number exactly.

The plan's §4.3 size table, with the estimate column reproduced and a
measured column filled from `slice_manifest.json` + ISBN statistics.
PR 1 measures the Parquet artefacts; the loaded Postgres footprint is
projected from them and confirmed at the Step 3 seed load — the Step 1
gate is a projection of ≤ ~250 MB loaded.

| Item | Basis (plan) | Estimate (plan) | Measured (PR 1) |
|---|---|---|---|
| ISBN index, ~1M ISBNs | 70–90 B/row incl. index | 70–90 MB | <!--TOK:ISBN_MAP_DISTINCT_ISBN13-->34612211<!--/TOK--> distinct ISBN-13s in the full map; index keeps ~1M of them (selection at load, Step 3) |
| Full reference records: ~5k works + ~20k editions + authors/aliases, with trigram index | — | 15–25 MB | <!--TOK:SLICE_WORKS_ROWS-->4993<!--/TOK--> works (<!--TOK:SLICE_WORKS_BYTES-->920561<!--/TOK--> B Parquet), <!--TOK:SLICE_EDITIONS_ROWS-->20000<!--/TOK--> editions (<!--TOK:SLICE_EDITIONS_BYTES-->1143732<!--/TOK--> B), <!--TOK:SLICE_AUTHORS_ROWS-->5070<!--/TOK--> authors (<!--TOK:SLICE_AUTHORS_BYTES-->401980<!--/TOK--> B); Postgres + trigram index overhead lands at load |
| Reference-work embeddings: 5,000 × bge-m3 1,024-dim `halfvec` + HNSW | ~2 KB/vector, as much again for the index | 20–25 MB | Built in PR 4, not PR 2: <!--TOK:SLICE_WORKS_ROWS-->4993<!--/TOK--> works embedded for 618.338 neurons (`scripts/catalogue/PATHB.md`, Embeddings run record); written to `ref_works.embedding` on the live DB only by the L1 runbook |
| Listing embeddings (seed-scale listings) | ~2 KB/vector + index | 10–15 MB | PENDING — no listings exist until the Step 3 seed |
| Evidence + assertions + events + tasks | — | 10–20 MB | PENDING — schema is PR 2 |
| `ai_runs` with full input/output | ~4 KB/run | ~20 MB per 5,000 runs — retention rule required | PENDING — schema is PR 2 |
| Born-identified creations + lineage edges | — | < 5 MB | PENDING — schema is PR 2 |
| Marketplace tables at seed scale | — | Negligible | Negligible (live tables hold 0 rows) |
| **Total** | — | **≈ 150–200 MB of 500 MB (~2.5× headroom)** | Projection re-checked at Step 3 load against the ≤ ~250 MB Step 1 gate |

## 3. Benchmark suites (§3.4)

Built by `benchmarks.py` with seed 20261111 (deterministic). ISBN values
never appear in B-mask / B-open / B-enzh rows — the ISBN is the thing
being masked. Sampling notes per suite are in `benchmarks_manifest.json`.

| Suite | Tests | Rows measured |
|---|---|---|
| B-mask | Path B end-to-end (candidate recall, auto-link precision) on reference editions with the ISBN hidden | <!--TOK:B_MASK_ROWS-->5000<!--/TOK--> |
| B-open | Declining to link when the true work is absent from the reference | <!--TOK:B_OPEN_ROWS-->2000<!--/TOK--> |
| B-pairs | The scorer on hard negatives (positives inside one work vs different works by one author; strata: volumes, translations, companions, plain) | <!--TOK:B_PAIRS_ROWS-->40000<!--/TOK--> |
| B-enzh | The cross-language stratum (Chinese edition's fields, ISBN masked) | <!--TOK:B_ENZH_ROWS-->1000<!--/TOK--> |
| B-shelf | Reality check on the owner's own shelf (~150, hand-checked) | PENDING — owner's shelf entry is an owner step (§10) |

## 4. Baseline results

Reference for all scoring: the slice
(<!--TOK:SLICE_WORKS_ROWS-->4993<!--/TOK--> works /
<!--TOK:SLICE_EDITIONS_ROWS-->20000<!--/TOK-->
editions). Full machine-readable numbers: `baseline_results.json`.

### 4.1 Baseline 1 — exact-ISBN-only

On masked input this baseline can produce no link at all, by
construction: the ISBN it would join on is the field that was hidden.

| Suite | Cases | Auto-links | Candidate recall |
|---|---|---|---|
| B-mask | <!--TOK:B_MASK_ROWS-->5000<!--/TOK--> | <!--TOK:ISBN_ONLY_MASK_AUTO_LINKS-->0<!--/TOK--> | <!--TOK:ISBN_ONLY_MASK_CANDIDATE_RECALL-->0.0000<!--/TOK--> |
| B-open | <!--TOK:B_OPEN_ROWS-->2000<!--/TOK--> | <!--TOK:ISBN_ONLY_OPEN_AUTO_LINKS-->0<!--/TOK--> | <!--TOK:ISBN_ONLY_OPEN_CANDIDATE_RECALL-->0.0000<!--/TOK--> |

**Path A control** (the same B-mask cases taken *unmasked* — each true
edition's ISBN-13s joined through `isbn_map` to a work):

| Cases | Resolved to the true work | Join hit-rate |
|---|---|---|
| <!--TOK:PATH_A_CONTROL_CASES-->5000<!--/TOK--> | <!--TOK:PATH_A_CONTROL_HITS-->4998<!--/TOK--> | <!--TOK:PATH_A_CONTROL_HIT_RATE-->0.9996<!--/TOK--> |

The gap between the control and the masked rows *is* the case for the
identity engine: everything the ISBN join scores for free, Path B must
earn from evidence when the ISBN is absent, omitted, or lying.

### 4.2 Baseline 2 — naive trigram title match

Method (deliberately naive; see `baselines.py` for the full spec):
pg_trgm-style trigram Dice similarity in pure Python; blocking by shared
author key or shared title token (CJK character bigrams included);
candidates capped at 200 per case; score = best title similarity over
the candidate work's titles; predict the argmax work iff score ≥
threshold <!--TOK:TRGM_THRESHOLD-->0.5000<!--/TOK--> (the
naive round-number choice — thresholds are tuned from measured precision
in Step 5, not here).

**B-mask** (answer present in the reference):

| Cases | Candidate recall | Predicted | Correct | Auto-link precision |
|---|---|---|---|---|
| <!--TOK:TRGM_BMASK_CASES-->5000<!--/TOK--> | <!--TOK:TRGM_BMASK_CANDIDATE_RECALL-->0.0464<!--/TOK--> | <!--TOK:TRGM_BMASK_N_PREDICTED-->1315<!--/TOK--> | <!--TOK:TRGM_BMASK_CORRECT-->201<!--/TOK--> | <!--TOK:TRGM_BMASK_PRECISION-->0.1529<!--/TOK--> |

**B-open** (answer absent — every prediction is a false link):

| Cases | Candidate recall | Predicted | Auto-link precision | False-link rate |
|---|---|---|---|---|
| <!--TOK:TRGM_BOPEN_CASES-->2000<!--/TOK--> | <!--TOK:TRGM_BOPEN_CANDIDATE_RECALL-->0.0000<!--/TOK--> | <!--TOK:TRGM_BOPEN_N_PREDICTED-->452<!--/TOK--> | <!--TOK:TRGM_BOPEN_PRECISION-->0.0000<!--/TOK--> | <!--TOK:TRGM_BOPEN_FALSE_LINK_RATE-->0.2260<!--/TOK--> |

Candidate recall on B-open is 0 by construction (the true works are not
in the slice); the load-bearing number in this table is the false-link
rate — how often a title-only matcher confidently links a book to a work
it is not an edition of.

**B-pairs separability** (title similarity alone, no blocking):

| Pairs | n | Fraction with similarity ≥ threshold |
|---|---|---|
| Positives (same work) | <!--TOK:BPAIRS_POS_N-->20000<!--/TOK--> | <!--TOK:BPAIRS_POS_FRAC_GE-->0.9779<!--/TOK--> |
| Hard negatives (same first author, different works) | <!--TOK:BPAIRS_NEG_N-->20000<!--/TOK--> | <!--TOK:BPAIRS_NEG_FRAC_GE-->0.1578<!--/TOK--> |

### 4.3 The gates these baselines are read against (§3.4)

| Measure | Gate |
|---|---|
| Candidate recall | ≥ 0.98 |
| Automatic-link precision | ≥ 0.99 observed on ≥ 1,000 automatic links |
| False-link rate when the answer is absent (B-open) | ≤ 1% |
| Share of Path B items left for a person | ≤ 10% |

The baselines are not expected to meet these gates — that is their
purpose. They fix the floor: Step 5's fitted scorer is judged by how far
above this table it lands, and the propose-only fallback (§3.4) triggers
off the same numbers.

## 5. Plan vs measured — notes

- **Slice size.** Plan target ~5,000 works / ~20,000 editions. Measured:
  <!--TOK:SLICE_WORKS_ROWS-->4993<!--/TOK--> works /
  <!--TOK:SLICE_EDITIONS_ROWS-->20000<!--/TOK-->
  editions / <!--TOK:SLICE_AUTHORS_ROWS-->5070<!--/TOK-->
  authors. Where the union overshot, the trim rule in
  `slice_manifest.json` (shelf pinned; then more strata, then more
  editions) was applied; where a stratum undershot its nominal size, the
  stratum table in §2 is the record — strata are capped, not padded.
- **ISBN index.** The full map holds
  <!--TOK:ISBN_MAP_ROWS-->37168957<!--/TOK--> rows /
  <!--TOK:ISBN_MAP_DISTINCT_ISBN13-->34612211<!--/TOK-->
  distinct ISBN-13s against the plan's ~1M-index assumption; the index
  itself is identifiers-only and is cut to ~1M at load time (Step 3).
- **Masked-sample bias (§3.4 hazard).** B-mask / B-open overweight
  pre-1990 and Chinese-language editions ×3 per trait (×9 combined) via
  bucket quotas, because a uniform masked sample would be younger and
  more English than the real ISBN-less population. B-shelf remains the
  reality check and is still PENDING (owner step).
- **What the trigram baseline cannot see.** It has no author-alias,
  year, publisher, language, or embedding evidence, and its blocking
  never fetches a candidate whose title shares no token and no author
  key with the case — its candidate recall is therefore a floor for
  §3.2's blocking, not an estimate of it. The B-pairs separability rows
  show the same limit from the other side: title similarity alone
  cannot separate volumes, translations, and companions from plain
  reprints, which is why §3.2 scores evidence bands and applies vetoes
  instead of thresholding one similarity.
- **Reproducibility.** Re-running `slice.py` on the same dump snapshot
  must reproduce the slice byte-for-byte (check the sha256 prefixes in
  §1 against a re-run before trusting any later number in this file).

## 6. v2 re-measurement (2026-11-13) — supersedes the v1 numbers

The pipeline was re-run end to end (slice → benchmarks → baselines)
after the fixes from Lily's PR #62 review (CHANGES_REQUESTED):
`plan_edition_quotas` now distributes the remainder by fair-share
deficit (v1 used the deficit against the work's full edition count),
`VOLUME_RE` no longer matches bare `part` / 上 / 下 substrings, and
`trigram_set` applies NFKC normalisation. One further defect was
found and fixed during the re-measurement (last bullet). Where v1
figures are quoted below, they are the original PR #62 measurements.

- **Slice: unchanged, byte-for-byte.** Same 4,993 works / 20,000
  editions / 5,070 authors; the §1 sha256 prefixes are identical to
  v1's, and the per-work edition allocation is identical for all
  5,000 works. The quota defect did not skew the delivered slice: on
  the real catalogue the slice works hold 661,296 editions against a
  20,000 cap, so the floored quotas (minimum 1 per work) sum to
  20,910 — above the cap — and the reduction loop, identical in both
  versions, set the final quotas; the corrected remainder loop never
  governed. The defect is real (on a synthetic 37,196-edition
  distribution the v1 rule gave the largest work 1,194 editions
  against a 646 fair share) and the fix stands; its blast radius on
  this slice is zero. The collisions stratum re-measured at 1,448 —
  unchanged, and the §2 explanation stands as written.
- **Headline baselines: unchanged.** Path A control join hit rate
  0.9996; trigram B-mask candidate recall 0.0462 and auto-link
  precision 0.1514 (199/1,314); B-open false-link rate 0.2270
  (454/2,000). The B-mask / B-open / B-enzh suite files are
  byte-identical to v1.
- **B-pairs separability: small moves.** Positives with similarity
  ≥ 0.5: 0.9768 (19,537/20,000) → 0.9779 (19,559/20,000). The
  positive pair set is identical across versions, so this +22 is the
  NFKC normalisation's effect on scoring alone. Negatives: 0.1596
  (3,193/20,000) → 0.1578 (3,156/20,000) — the v2 negative set is a
  fresh draw (see the determinism bullet), so that delta mixes the
  redraw with NFKC and is not a pair-by-pair comparison.
- **B-pairs strata: the `volumes` label shrank as intended.**
  Volumes-labelled pairs: 800 → 482 of 40,000. On the identical
  positive set: 307 → 204 (−34%) — the v1 pattern had been labelling
  ordinary titles ("The Departure", 上海故事…) as volumes.
- **Determinism defect found and fixed.** v1's hard-negative draw
  was not reproducible despite the fixed seed: the author-pool query
  in `build_pairs` had no ORDER BY, so the seeded rng indexed into
  an author list ordered by DuckDB's unstable scan order (15,598 of
  20,000 negatives differed between two v1-code runs). The query now
  ends `ORDER BY first_author, edition_key`, and the hash orderings
  feeding it carry key tiebreaks. Proof: two consecutive v2 runs of
  the benchmarks stage produce byte-identical suite files (all
  four).

## 7. v3 re-measurement (2026-11-22) — PR 1 v3 pass

**Visual summary （图文速览）**

![v3 pass overview — the five fixes mapped to their files, the two adversarial review rounds, and the v2 to v3 baseline deltas](gifs/v3-pass-overview.svg)

*One picture: the five fixes and their files, the review outcome, and the deltas tabled below. Theme-friendly (transparent, adapts to light/dark).*

![catalogue selftest — real run for this pass: 27 PASS, 1 WARN, 0 FAIL](gifs/v3-selftest.gif)

*The catalogue selftest as run for this pass: **27 PASS / 1 WARN / 0 FAIL** (the WARN is the known §4.3 collisions cap). Terminal replay rendered from the real run log, per the `make_gifs.py` convention.*

![user impact — what the VOLUME_RE fix means for readers, eventually: real titles the old rule mislabelled as volume sets, and true volumes it still catches](gifs/v3-user-impact.gif)

*What the fix means for readers — eventually. Every title shown is a real catalogue title whose old/new verdict was computed by running the two regexes over the data: the two 手册 hard negatives are the only pairs reclassified in this section (482 → 480 volumes-labelled pairs), and the 第1册 / 上册 titles still match. An impact illustration drawn from real data — **not a UI recording**: this PR changed no frontend; the difference is what Path B will surface when it ships (PR 5).*

The benchmarks and baselines stages were re-run with the v3-pass
fixes on the **same** slice (snapshot `ol-2026-11-13`); the slice
itself was NOT regenerated, and its §1 sha256 prefixes are identical
to v2's. Five fixes shipped in this pass: (1) `allocate_quotas` now
allocates truly proportionally to weight × bucket population
(floored fair share, capped at the population, remainder to the
bucket furthest below its fair share); (2) `title_tokens` applies
NFKC normalisation before tokenising, like `trigram_set` already
did; (3) DuckDB `executemany` calls whose row list can be empty are
guarded (an empty list raises `InvalidInputException`); (4) the
`benchmarks.py` module docstring now describes the current
`VOLUME_RE`; (5) `VOLUME_RE` no longer matches bare 册 — only the
positional compounds 上/中/下 + 册/卷/篇 and the explicit
第<volume number>册/卷 forms (plus the unchanged Latin markers)
mark a volume (the 第 forms and the positional sets were
finalised in the review round — see the addendum at the end of
this section).

Old → new (v2 → v3):

| Measure | v2 | v3 | Moved? |
|---|---|---|---|
| Path A control join hit-rate | 0.9996 (4,998/5,000) | 0.9996 (4,998/5,000) | **No** |
| ISBN-only on masked suites (auto-links / recall) | 0 / 0.0000 | 0 / 0.0000 | **No** (by construction) |
| Trigram B-mask candidate recall | 0.0462 | 0.0464 | Yes |
| Trigram B-mask predicted / correct | 1,314 / 199 | 1,315 / 201 | Yes |
| Trigram B-mask auto-link precision | 0.1514 | 0.1529 | Yes |
| Trigram B-open candidate recall | 0.0000 | 0.0000 | **No** (by construction) |
| Trigram B-open predicted | 454 | 452 | Yes |
| Trigram B-open false-link rate | 0.2270 | 0.2260 | Yes |
| B-pairs positives ≥ 0.5 | 0.9779 (19,559/20,000) | 0.9779 (19,559/20,000) | **No** |
| B-pairs negatives ≥ 0.5 | 0.1578 (3,156/20,000) | 0.1578 (3,156/20,000) | **No** |
| Volumes-labelled pairs (of 40,000) | 482 (204 pos / 278 neg) | 480 (204 pos / 276 neg) | Yes (−2) |

Attribution, per fix:

- **Fix 1 (`allocate_quotas`) moved every headline trigram number
  above, via suite composition.** On the real eligible populations
  (pre1990_zh 854 / pre1990 660,785 / zh 45,610 / modern 11,323,222)
  the old allocator produced B-mask quotas 3 / 848 / 48 / 4,101; the
  proportional allocator produces 3 / 737 / 51 / 4,209, and the
  re-sampled B-mask's bucket counts are exactly those quotas.
  4,889 of 5,000 B-mask edition keys and 1,745 of 2,000 B-open
  edition keys are retained from v2. Proof that the movement is
  composition, not scorer: scoring the **v2 suites** with the **v3
  code** reproduces the v2 numbers exactly (recall 0.0462,
  199/1,314, precision 0.1514; B-open 454 predicted, false-link
  0.2270).
- **Fix 2 (`title_tokens` NFKC) moved no number.** The same
  v2-suites-with-v3-code scoring run above is identical to v2 in
  every cell, so — on the v2 suites, which is the scope that run
  actually demonstrates — the NFKC change has zero measurable
  effect; it stands as a consistency fix (the blocking tokeniser
  now matches `trigram_set`'s normalisation). The v3-suite deltas
  in the table above are attributed to fix 1's re-composition
  (previous bullet), not to an NFKC measurement on the v3 suites.
- **Fix 5 (`VOLUME_RE`) moved only the strata labels.** The B-pairs
  pair set is identical to v2's (40,000 of 40,000 pairs, labels
  included), and exactly 2 pairs changed stratum, `volumes` →
  `plain`: both are hard negatives whose only volume marker was
  手册 — 《党纪党风常用条规手册》 and 《深度学习实战手册（r语言版）》.
  Volumes-labelled positives did not move (204 → 204). B-pairs
  separability is unaffected (the scorer never consults
  `VOLUME_RE`). Recorded judgement call: 全册 and 分册 are
  deliberately excluded under the same position (positional
  compounds + 第-form only) — neither is a positional volume
  compound nor a 第-form, so neither marks a volume here.
- **Fixes 3 and 4 moved no number.** The `executemany` guards fire
  only on an empty row list and every list in this run was
  non-empty; the docstring change is documentation only.
- **B-enzh is byte-identical to v2** (it uses neither quotas nor
  `VOLUME_RE`), and the Path A control did not move even though
  111 of its 5,000 B-mask cases were re-sampled.

### Review-round addendum (2026-11-22) — final v3 numbers

The adversarial review of the v3 pass found one defect in fix 5
as first shipped: `第.+册`'s `.+` was unbounded and bridged
arbitrary text, re-admitting the non-volume nouns whenever a
第… prefix appeared earlier in a title (第三版手册, 第一本画册,
第一次印刷画册, 第一章 名册汇总 all matched). The pattern was
tightened in the review round: the 第 forms are now
`第[0-9０-９一二三四五六七八九十百千零〇两]+册` and the same
restriction applied to the sibling `第…卷` form, and the
positional sets were completed symmetrically (中卷 and 中篇
added alongside 中册). Verified by probes: the four bridging
titles above no longer match; 第一册, 第十二册, 第1册, 第108册,
第１２册 (full-width digits) and 第一卷 still do.

The benchmarks and baselines stages were then re-run on the
same slice (its §1 sha256 prefixes are again identical — the
slice was not regenerated). **Result: no number moved.** All
four suite files are byte-identical to the pre-review v3 files
above, and a title-level scan of all 76,082 distinct titles in
the B-pairs pool found zero titles matching the old pattern but
not the new one, and zero matching the new but not the old —
the bridging and 中卷/中篇 defects are real at pattern level,
but no title in this suite's pool exercises either, so the
tightening cost zero pairs and gained zero pairs.

Pre-review v3 → post-review v3 (final):

| Measure | Pre-review v3 | Post-review v3 (final) | Moved? |
|---|---|---|---|
| Path A control join hit-rate | 0.9996 (4,998/5,000) | 0.9996 (4,998/5,000) | **No** |
| Trigram B-mask candidate recall | 0.0464 | 0.0464 | **No** |
| Trigram B-mask predicted / correct | 1,315 / 201 | 1,315 / 201 | **No** |
| Trigram B-mask auto-link precision | 0.1529 | 0.1529 | **No** |
| Trigram B-open predicted | 452 | 452 | **No** |
| Trigram B-open false-link rate | 0.2260 | 0.2260 | **No** |
| B-pairs positives ≥ 0.5 | 0.9779 (19,559/20,000) | 0.9779 (19,559/20,000) | **No** |
| B-pairs negatives ≥ 0.5 | 0.1578 (3,156/20,000) | 0.1578 (3,156/20,000) | **No** |
| Volumes-labelled pairs (of 40,000) | 480 (204 pos / 276 neg) | 480 (204 pos / 276 neg) | **No** |

The only cells that changed in this round are the §1
benchmarks/baselines `generated_at` timestamps, refilled by the
re-run's render.
