# PR 4 — Path B offline: fitted report

Step 5 of `P4-BOOKS-FINAL-PLAN.md` (§3.2 Path B, §3.4 benchmarks and gates, §3.7 normalisation, §6 embeddings, §12 decision 6, §15 PR 4). Offline only: no online behaviour changes, no live-DB writes.

Generated: 2026-11-23T00:03:12Z · fitting round: round2 · ANN blocking enabled: True

## Protocol (anti-leakage)

- EM weight fitting is **unsupervised**: it sees candidate-pair comparison bands only, never labels. u-probabilities come from 20,000 random pairs (10,000 edition-edition from different works + 10,000 fit-case vs random-edition).
- Thresholds were chosen **only** on the calibration split: B-pairs (40,000 labelled pairs) + the deterministic fit half of B-mask (split by sha256(case_id) parity), pooled at pair level. Calibration pairs used: 69,891 — all non-vetoed (the round-2 calibration pool is filtered to non-vetoed pairs with true labels).
- Gate metrics are reported on the **held-out eval half** of B-mask and on **full B-open** (never threshold-tuned). If eval-half auto-links < 1,000, precision is reported on full B-mask with thresholds frozen from the fit half — the gate table says which source each number came from.
- **Across-rounds disclosure**: the eval half is held out *within* each round — no threshold ever saw it — but it is **adaptive across rounds**: round 1's eval-half results (candidate recall 0.0457) were read and motivated round 2's model changes, reference completion above all. Round 2's eval-half numbers are therefore not measured on a pristine held-out set untouched by design decisions; read them as the second measurement of an iterated design, not as a final untouched test.
- No threshold was picked by looking at eval-half results. A failed round changes the MODEL (bands / weights / features), never the eval protocol. Max two fitting rounds (§3.4 pre-written fallback).
- **Reference construction**: B-mask / B-enzh were sampled from the full catalogue (only 232 of 5,000 B-mask cases — 189 distinct true works — have their true work in the Postgres slice), so a slice-only reference makes the recall gate unreachable by construction and contradicts the suites' contract (BASELINES.md: B-mask = 'answer present in the reference'). The fitted reference is the slice PLUS every edition (cap 25/work) of each B-mask / B-enzh true work, with B-open's excluded works kept out (verified disjoint). Read the recall gate as conditioned on the answer being present, exactly as B-open conditions the false-link gate on its absence. PR 1's trigram 'candidate recall 0.0464' measured slice membership more than blocking; this report's blocking numbers are not comparable to it.
- Comparison bands for every scored pair were assigned by the one SQL implementation (`pathb_compare.sql`, loaded into scratch Postgres); the Python mirror of `pathb_title_band` was cross-checked against it on 6000 pairs: 6000 agreed.
- Embedding design decision: embeddings enter the comparison as a **precomputed cosine input** to the SQL banding (the fitting cluster has pg_trgm but no pgvector; ANN neighbours are computed Python-side with numpy over the 4,993 work vectors). Fit and serve share the band logic in `pathb_compare.sql` either way — a serving deployment with pgvector computes the same cosine in SQL and feeds the same input column. The embedding witness is work-level: for edition-edition pairs (B-pairs) it is 'missing' by construction, since both editions of a work share one work vector.

## Gate table (§3.4)

| Measure | Gate | Measured | Source | Verdict |
|---|---|---|---|---|
| Candidate recall | 0.98 | 1.0000 — **conditioned**: measured after label-based reference completion, so each case's answer is present in the reference by construction (near-tautological as an end-to-end recall figure; it certifies blocking given presence) | B-mask eval half | PASS |
| Auto-link precision | 0.99 | — on 0 links | full_bmask_frozen_thresholds | FAIL |
| B-open false-link rate | 0.01 | 0.0000 — **vacuous**: the upper threshold is None, so nothing can auto-link and the false-link rate is 0 by construction | B-open full (never tuned) | PASS |
| Review-band share (decision-6 tripwire) | 0.10 | 1.0000 | B-mask eval half (decision 6 tripwire) | FAIL |

**Verdict: GATES NOT ALL MET — Path B ships PROPOSE-ONLY per the §3.4 pre-written fallback (it ranks; a person confirms every link), with the numbers above as the record.**

How to read this table: the two PASSes carry their conditions with them. The recall PASS is conditioned on reference completion (Protocol, above): it shows blocking finds the answer *when the answer is in the reference*, not that Path B recalls 100% against the raw slice. The B-open PASS is vacuous in the propose-only outcome: with no upper threshold there are no auto-links at all, so a false-link rate of 0 certifies nothing about discrimination — the same fact appears from the other side as the band-share FAIL (with the upper threshold None and the lower threshold at the observed score floor, effectively every scored pair waits in the band; there is no operative auto-link band). The binding results are the two FAILs: no threshold reaches 0.99 precision, so nothing may auto-link.

## Fitted weights (Fellegi–Sunter, log2 m/u)

EM: match prior p = 1.0000, 51 iterations, 358672 candidate pairs (fitted over ALL candidate pairs — vetoes apply at decision time, not as an EM filter).

| Witness | agree | disjoint | missing | high | mid | low | none | alias | partial | conflict | exact | near | far | distant | disagree | same | overlap |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| identifier | -14.61 | -28.49 | 0.68 | · | · | · | · | · | · | · | · | · | · | · | · | · | · |
| title | · | · | -14.61 | 8.41 | 8.11 | 5.46 | -0.16 | · | · | · | · | · | · | · | · | · | · |
| author | 5.72 | · | -0.33 | · | · | · | · | -0.58 | -1.68 | -0.08 | · | · | · | · | · | · | · |
| year | · | · | -0.62 | · | · | · | · | · | · | · | 0.52 | -0.20 | -0.29 | 0.09 | · | · | · |
| publisher | 1.32 | · | -0.32 | · | · | · | · | · | · | · | · | · | · | · | -0.08 | · | · |
| language | · | -1.49 | 0.09 | · | · | · | · | · | · | · | · | · | · | · | · | 0.31 | -0.50 |
| pages | · | · | -0.13 | · | · | · | · | · | · | · | 0.74 | 0.39 | 0.27 | · | · | · | · |

Term-frequency adjustment (§3.2 rule 2): when the title band is high/mid, the pair score gains log2((N+1)/(df_min+1)) − 6 clamped to [−3, +3], where df_min is the reference document frequency of the rarest title token the pair shares — agreement on a rare title counts for more than agreement on “Complete Works”.

## Thresholds

- Upper (auto-link): **—** — the lowest score whose at-or-above calibration set keeps precision ≥ 0.99 with ≥ 30 pairs.
- Lower (auto-reject below): **-27.759** — the highest score whose at-or-below calibration set keeps match rate ≤ 0.01 with ≥ 30 pairs.
- Between the thresholds a pair is **proposed** and waits in the review band (singleton-by-default is the resting state, §3.2).

## Suite results

Recall figures below carry the gate table's condition with them: all are measured after reference completion (each case's answer present in the reference by construction), and the eval half is the adaptive-across-rounds split disclosed in the Protocol.

- **B-mask eval half**: 2473 cases · candidate recall 1.0000 · auto-links 0 · precision — · band 2473 (1.0000 share)
- **B-mask full (frozen thresholds)**: 5000 cases · candidate recall 1.0000 · auto-links 0 · precision — · band 4998 (0.9996 share)
- **B-open (answer absent)**: 2000 cases · candidate recall 0.0000 · auto-links 0 · precision — · band 428 (0.2140 share)
- **B-enzh (cross-language stratum)**: 1000 cases · candidate recall 1.0000 · auto-links 0 · precision — · band 1000 (1.0000 share)
- **B-open false-link rate**: 0.0000 (0 false links of 2000 cases)

## Per-stratum results

B-pairs (pair-level, frozen thresholds):

| Stratum | Pairs | Auto-linked | Precision | In band |
|---|---|---|---|---|
| companions | 154 | 0 | — | 154 |
| plain | 32077 | 0 | — | 32077 |
| translations | 7289 | 0 | — | 7289 |
| volumes | 480 | 0 | — | 480 |

B-mask eval half, by case stratum:

| Stratum | Cases | Recall | Auto-linked | Precision |
|---|---|---|---|---|
| companion_case | 17 | 1.0000 | 0 | — |
| modern | 2103 | 1.0000 | 0 | — |
| multi_volume | 54 | 1.0000 | 0 | — |
| non_zh | 2448 | 1.0000 | 0 | — |
| pre1990 | 370 | 1.0000 | 0 | — |
| zh | 25 | 1.0000 | 0 | — |

## Calibration

Bins over B-pairs scored pairs (posterior from the fitted prior + weights). Plot: [pathb_calibration.svg](pathb_calibration.svg).

| Bin n | Mean predicted | Empirical match rate | Score range |
|---|---|---|---|
| 4000 | 0.396 | 0.038 | -27.76 … -22.73 |
| 4000 | 0.537 | 0.020 | -22.73 … -22.33 |
| 4000 | 0.689 | 0.043 | -22.33 … -20.91 |
| 4000 | 0.950 | 0.363 | -20.91 … -11.76 |
| 4000 | 1.000 | 0.873 | -11.76 … -10.48 |
| 4000 | 1.000 | 0.852 | -10.47 … -9.34 |
| 4000 | 1.000 | 0.916 | -9.34 … -8.47 |
| 4000 | 1.000 | 0.679 | -8.47 … 6.22 |
| 4000 | 1.000 | 0.319 | 6.22 … 18.01 |
| 4000 | 1.000 | 0.897 | 18.01 … 20.70 |

## Embeddings run record (§6)

- Model: `@cf/baai/bge-m3` (EMBEDDING_MODEL constant; asserted at job start — F7: probe returned dim 1024, response shape [1, 1024], pooling cls).
- Rows embedded: 4993 slice works · recipe `work-v1:title+author_names+subjects[:10]` · artefact `/home/hatch/workspace/review-scratch/smart-bookstore-p4-data/out/ref_work_embeddings.parquet` (local data dir only).
- Cost: 575419 input tokens, 618.338 neurons — measured from result.meta per call.
- Live DB untouched: `ref_works.embedding` in Supabase stays NULL; writing it is a later owner-gated step.

## Second opinion (§12 decision 6 — measurement only)

Band pairs available: 748106; sampled 120 (60 vetoed / 60 non-vetoed), first-attempt, veto-bound (a judge 'link' on a vetoed pair counts as a veto violation, never a link). Sample provenance: 46 pairs from the B-mask fit half, 46 from the B-mask eval half, 28 from B-pairs. Note what "band" means in the propose-only outcome: with the upper threshold None and the lower threshold at the observed score floor (-27.759), the exported band holds effectively every scored pair — it is not a selective band, so this is a sample of scored pairs generally, not of a narrow review queue.

- Jev (jev-1.14.0): available, model echo jev-1.14.0. Headline: **0 veto violations** in 60 vetoed pairs. Decided accuracy — vetoed: 1.000, non-vetoed: 0.967, all: 0.983. Read the vetoed figure with its caveat: it is tautological post-veto — every vetoed pair in the sample is a true non-match and the veto already forbids the link, so vetoed accuracy is fixed by the veto rather than earned by the judge; the judge's real signal on vetoed pairs is the violation count.
- Workers AI (@cf/meta/llama-3.1-8b-instruct): headline: **11 veto violations** in 60 vetoed pairs. Decided accuracy — vetoed: 0.807 (same post-veto caveat), non-vetoed: 0.700, all: 0.752.

The feature stays **OFF** (§12 decision 6): this is the prescribed measurement for the owner's decision, not a shipped behaviour. Full records: `out/second_opinion_results.json` in the data dir.

## Fitting rounds

- Rounds used: round2 (max two; a second round changes the model, never the protocol).
- **Round 1** (same protocol): eval-half candidate recall 0.0457 against the slice-only reference, EM collapsed to p_match = 1.0 on a veto-filtered 18,356-pair residue (identifier 'agree' weight -12.16), no upper threshold reached 0.99 calibration precision, band share 0.1427. **Round 2 model changes**: reference completion (above); EM over ALL fit candidate pairs (vetoes moved to decision time only); calibration B-pairs filtered to non-vetoed pairs with true labels; EM p_init 0.05.

## Deviations

- Scratch Postgres for fitting runs on 127.0.0.1:54331 from /tmp/pg-pr4 (the data-dir filesystem denies the ownership change initdb requires); the cluster is scratch either way.
- The v3 分册 position is untouched: VOLUME_RE is imported as-is and part extraction never widens it.
- Observed nondeterminism, recorded and not chased: the round-2 run's calibration pool held 69,891 pairs; the post-gate diagnostic run over the same inputs recorded 69,895 — a 4-pair difference between runs with no identified cause. No gate outcome depends on it (both runs produced upper threshold None and identical gate verdicts); it is documented here as an observation for whoever runs the next round.

## Post-gate diagnostic experiment (NOT a fitting round)

The two gate rounds above stand as the §3.4 measurement. Under the
owner's latitude, one further **diagnostic experiment** was run to
identify why EM collapsed in both rounds; it changes no gate number.

**Diagnosis (reproduced data-free, now unit tests in
`test_pathb.py`).** Vanilla Fellegi–Sunter EM with u-probabilities
from *unconditional* random pairs is misspecified on a
blocking-selected candidate pool: blocking conditions the pool's
non-match distribution (a pair is present *because* it shares an
identifier, an author key, title tokens, trigram or embedding
neighbourhood), so the degenerate solution p_match = 1 — the free
m-component absorbing the whole pool — beats the truth in
likelihood. On a synthetic blocking-selected pool (2 fields, 2.3%
matches in-pool), marginal init, informative init and seed init all
collapse to p_match = 1.0 with identical mush weights; the same
code recovers the truth exactly on an unblocked pool.

**Anchored variant** (`pathb.py --estimator anchored`): fixed
component = the pool's own per-field marginals (independence
baseline); m for identifier/title/author seeded from deterministic
high-precision pairs (identifier agree, or title high + author
agree — rules, never labels) and anchored; EM free on the
remaining fields and the prior. On the synthetic pool it separates
(median match score 0.0 vs non-match −24.1). On the real fit pool:

- EM converged without collapse: **p_match = 0.0233**, 9 iterations,
  358,672 pairs.
- Calibration (B-pairs, same split discipline) is **near-monotone**:
  across the ten bins the empirical match rate rises 0.049 → 0.052 →
  0.088 → 0.183 → 0.296 → 0.714 → 0.849 → 0.918 → 0.928, then the
  final bin **dips to 0.923** — not strictly monotone. The top of
  the range **plateaus at ≈0.93**, below the 0.99 the auto-link
  gate needs, so the upper threshold is again None and the
  experiment's gate-shaped numbers match the rounds': recall 1.0,
  0 auto-links, B-open false-link 0.0.
- Known artefacts, disclosed: anchoring identifier from seeds gives
  identifier *disjoint* a positive weight (+5.80) — seed pairs
  admitted on title+author often carry disjoint ISBNs, and the
  pool-marginal u for disjoint is tiny. The anchor set should not
  have included identifier. A second artefact comes from the same
  anchor: title *missing* also carries a positive weight (+5.79) —
  seed pairs admitted on identifier or author evidence often have
  no comparable title on one side, while the pool-marginal rate of
  the missing band is smaller still, so the anchored m stands
  above it. Anchored fields' non-agree bands inherit the seed
  rules' blind spots.

**Conclusion.** The estimator was a real defect and is now
understood and reproduced in tests; but even with a sound
estimator, top-end pair precision plateaus ≈0.93 with this witness
set — the binding constraint is top-end ambiguity (near-identical
distinct works, Open Library label noise), not the fitting method.
Propose-only is therefore the correct PR 4 outcome on the merits,
not only on the fallback rule. A future round (owner's call) would
start from: anchored EM without the identifier anchor, plus
top-end features aimed at the 0.93 plateau.
