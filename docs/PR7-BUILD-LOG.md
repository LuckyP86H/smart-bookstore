# PR 7 build log — EN/ZH stratum (P4 Step 8)

**Status: merged** into `feat/worker-native-route-b` as PR #80, merge `4cbbc31`, 2026-11-25.

Branch `feat/p4-pr7-enzh`, built stacked on PR #79
(`feat/p4-pr6-work-pages` @ `affa6212`) and retargeted to
`feat/worker-native-route-b` after #79 merged. Built 2026-11-24.
Push route: Git Data API via the `custom.github` PAT surrogate
(authenticates as LuckyP86H, verified before pushing).

## Scope vs plan

The governing text (§15 PR 7 row): *"OpenCC normalisation before
trigram indexing; pinyin author keys; Wikidata alias harvest;
统一书号 as witness. B-enzh and B-shelf reported separately, with
intervals."* Gate: *"EN/ZH stratum measured on its own sets; no
regression on the English suites."*

§9 Step 8 gate: *"B-enzh reported separately with its own numbers
(no averaging into the EN headline); B-shelf (~150 hand-checked)
reported; pre-1987 Chinese items resolve or rest as local works
by decision, none force-linked; if the ZH stratum only meets
propose-only, that is the recorded outcome, not a failure to hide."*

**Completion claim, worded exactly:** everything in PR 7 except
the B-shelf execution; §15's gate is met for B-enzh only. B-shelf
is owner-gated data (§10 item 6) and has not been provided — see
the PENDING OWNER DATA section below. Nothing was fabricated in
its place.

## What shipped, mapped to the plan

| Plan item | Shipped |
|---|---|
| §3.7 OpenCC before trigram indexing, both sides of fit/serve | Python: `facets.py` already normalised (NFKC + OpenCC) before tokenisation/trigrams since PR 4, but its part/companion GATES ran on raw text, so traditional markers （上冊， 導讀） could never fire — the gates now also search the normalised text (regexes unchanged). TS: new `worker/src/identity/opencc.ts` (opencc-js, `from:"t"` → `to:"cn"`, the t2s analogue) wired into `agreement.normalizeForAgreement` and every facet-lite extractor in `worker/src/db/pathb.ts`. The PR 5 sanctioned TS/Python divergence （修訂版/增訂版） is closed — see the parity probe below |
| §3.7 pinyin author keys | Python: `facets.pinyin_key/pinyin_keys` (pypinyin, toneless; syllable-spaced + compact forms), per-author pinyin key sets in `pathb.Catalogue`, and a pinyin path in `author_verdict` returning `alias` (never `agree` — romanisation is many-to-one). TS serving: the alias lookup also matches `ref_authors.pinyin_key` (spaced or compact) and `authorVerdict` takes the pinyin path in both directions, using the stored keys the seed loader now fills (below). Wade–Giles forms come only from alias data — no Wade–Giles rules were built |
| §3.7 Wikidata alias harvest | `scripts/catalogue/harvest_wikidata_aliases.py`: reproducible §4.2 harvest from the OL wikidata dump (verified present: `dumps/ol_dump_wikidata_latest.txt.gz`, 830,245,707 bytes, sha256 `4b2f1b25…`, fetched 2026-11-11; parsed parquet 166,665 author rows) into `out/enzh_author_aliases.parquet` + manifest `out/enzh_alias_harvest.json`, for slice authors. `pathb.Catalogue` merges the same rows into author comparison; `scripts/seed/load_slice.py` fills `ref_authors.pinyin_key` from the harvest when present (NULL, i.e. pre-PR-7 behaviour, when absent — no count or gate changes either way) |
| §6 bge-m3 ANN witness live for ZH | The folded title comparison (§3.2 rule 3) is where the witness lives, exactly as PR 4 designed it: a precomputed cosine input to the one SQL band function, folded with the trigram band taking the stronger — never double-counted. It is ACTIVE in the offline stratum measurement (`enzh_eval.py` `+emb`/`full` variants, PR 4's 4,993-work parquet). It is NOT wired in TS serving: `pathb.ts` still passes a NULL title embedding, because serving vectors do not exist yet — `ref_works.embedding` in the live DB stays NULL (owner-gated write, parked) and there is no listing vector before the F2 re-embed runs (also parked). Coverage measured below |
| §3.1/§3.2 统一书号 as witness identifier | `facets.normalize_ubn/ubn_identifier` (Python) and `worker/src/identity/ubn.ts` (TS mirror): canonical `ubn:<class>.<serial>` entries join the identifier sets in `pathb.py`'s edition/case records, and `bandsFor` in TS compares a listing's `unified_book_number` (loaded from `listing_facets` by the sweep) as identifier evidence. Never a key, never a Path A join. Data reality: the OL editions dump carries NO UBN field (verified against the parsed editions schema), so dump-sourced candidates never carry one today; the witness fires where a UBN exists — in principle listing facets and future B-shelf data, but no writer populates listing-side UBN today, so it is data-empty on both sides in production (see deviation 3). Pre-1987 items therefore still resolve or rest as local works by decision; nothing in this PR force-links any of them |
| §3.4/§9 Step 8 B-enzh executed separately, with intervals | `scripts/catalogue/enzh_eval.py`, results in §"B-enzh results" below. Frozen PR 4 model — NO refit (the §11 two-round budget is untouched; PR 7 changes witnesses, then measures them under the frozen model and says so) |
| B-shelf harness | `scripts/enzh/README.md`: the one-step future run (case-file shape incl. the `unified_book_number` column the machinery already reads, the automatic detection in `enzh_eval.py`, and the one absent-answer adaptation still owed). NOT executed — no owner data |

## OpenCC parity probe (item 1's exit evidence)

Expectations were produced by running Python `facets.py` first
(the PR 5 discipline), then asserted in TS:

- Facet probes (in `test_pathb.py` + `pathb.test.ts`, same inputs
  both sides): `叢書（上冊）` → `pos:upper`, `叢書（下卷）` →
  `pos:lower`, `講義第十二冊` → `vol:12`, `小說（修訂版）` →
  `ed:revised`, `小說（增訂版）` → `ed:expanded`, `物理學（第3版）`
  → `ed:3`, `紅樓夢導讀/解讀` companion fires, `西遊記（縮寫本）`
  abridged fires. **All agree, including the two PR 5 residue
  cases.** Before PR 7: TS returned null for 修訂版/增訂版， and
  BOTH sides returned no part/companion for the traditional
  volume/companion forms (raw-text gates).
- Agreement normalisation: `紅樓夢` and `红楼梦` now normalise to
  the same key in TS (`agreement.test.ts`), as they already did
  in Python.
- SQL level (PR 7 gate): `extensions.similarity` of the
  UNnormalised traditional title against the simplified reference
  key is **0.0**; of the OpenCC-normalised title, **1.0**.
- opencc-js vs Python OpenCC on a 16-string probe set （紅樓夢，
  臺灣文學， 修訂版， 增訂版， 錢鍾書， …): byte-identical outputs.

## Wikidata harvest — counts (from `out/enzh_alias_harvest.json`)

| Measure | Count |
|---|---|
| Wikidata parsed rows (authors with P648) | 166,665 |
| Slice authors | 5,070 |
| Slice authors with a wikidata row | 1,296 wikidata rows covering 1,292 distinct slice authors |
| Harvested alias rows (wikidata source, PR 7-normalised keys) | 7,983 |
| — by script: en / zh-hans / zh-hant | 4,194 / 2,311 / 1,478 |
| Cross-script authors (both en and zh forms) | 910 wikidata rows covering 909 distinct authors |
| Authors with a derived pinyin key | 1,110 rows covering 1,109 distinct authors with pinyin keys |
| Work-title alias rows | **0** — the OL wikidata dump is authors-only (plan §1; `parse_wikidata.py` keeps P648 author entities only). Cross-language work identity rests on the reference holding both-language editions under one work (§3.7), not on harvested work titles. Recorded as a deviation from the brief's expectation, with the reason |

The harvest's alias rows are a PR 7-normalised row set
(`alias_key` via `facets.author_name_key`, OpenCC applied); they
are not a recount of the seed loader's 21,597 aliases (which use
the loader's pre-PR-7 `norm_key` and were left untouched — the
seed gate's pinned count stands).

## B-enzh results (frozen PR 4 model, `out/enzh_results.json`)

Protocol: B-enzh's 1,000 cases scored against the slice +
reference completion (25,225 editions; the same completion
construction as PR 4, so candidate recall carries PR 4's
condition: it certifies blocking given the answer is present).
Bands from the one SQL implementation on scratch Postgres;
thresholds frozen at round 2's (upper NULL, lower −27.759).
Variants ablate one witness at a time (Rule 6). Wilson 95%
intervals throughout; the 0.99-on-1,000 gate does not apply to
this suite (§3.4).

| Variant | Candidate recall | Top-1 accuracy | Band share |
|---|---|---|---|
| base (pre-PR-7 witnesses, emb off) | 1.000 [0.996, 1.000] | 0.987 [0.978, 0.992] | 1.000 |
| +emb | 1.000 [0.996, 1.000] | 0.986 [0.977, 0.992] | 1.000 |
| +wikidata | 1.000 [0.996, 1.000] | 0.987 [0.978, 0.992] | 1.000 |
| +pinyin | 1.000 [0.996, 1.000] | 0.987 [0.978, 0.992] | 1.000 |
| full (PR 7 stratum) | 1.000 [0.996, 1.000] | 0.986 [0.977, 0.992] | 1.000 |

Before/after, plainly: PR 4's published B-enzh row was recall
1.000, band share 1.000, 0 auto-links (propose-only). The PR 7
full stratum measures the same recall and band share, with top-1
accuracy 0.986 [0.977, 0.992] now reported (PR 4 did not report
top-1). **The recorded outcome is unchanged: the ZH stratum meets
propose-only** — with the frozen model's upper threshold NULL,
nothing auto-links, and no refit was run to change that (§11).

Per-witness deltas, where the suite can see them:

- **Embedding witness**: coverage is the binding constraint —
  only **57/1,000** B-enzh true works carry a PR 4 vector (the
  vectors cover the 4,993 slice works; B-enzh true works are
  mostly completion works). Every case has *some* candidate with
  a vector (ANN blocking brings slice works in), so the witness
  mostly fires for competitors: top-1 moves 0.987 → 0.986
  (−1 case, far inside interval noise). No measurable help on
  this suite at frozen weights; the honest fix is embedding the
  completion works, which is a new embedding run (owner-gated
  cost decision), not a tuning change.
- **Wikidata + pinyin on B-enzh pairs**: pinyin gained `alias`
  on 5 candidate pairs; wikidata changed 297 pairs' author band
  without gaining `alias` (movements among partial/conflict on
  non-matching pairs). Case-level top-1 is unchanged — B-enzh
  cases share author keys with their candidate editions (both
  come from the same OL work), so the author band is usually
  `agree` before any witness fires. The witnesses' real surface
  is cross-script names typed differently from the reference —
  measured directly by the probe below.
- **Cross-script author probe** (1,090 slice authors whose
  wikidata row carries both an en and a zh label; listing author
  typed as one script's label, candidate author in the other
  script; both directions, identical counts):

  | Variant | alias | partial | conflict |
  |---|---|---|---|
  | base | 0 | 1 | 1,089 |
  | +wikidata | 1,090 | 0 | 0 |
  | +pinyin | 1,090 | 0 | 0 |
  | full | 1,090 | 0 | 0 |

  Reading it honestly: at base, a cross-script author name is
  `conflict` — which is a HARD VETO (`author_conflict`) against
  the true work. Each of wikidata and pinyin independently flips
  all 1,090 to `alias`. The wikidata row is near-tautological by
  design (alias data contains the typed form — that is what alias
  data is for); the pinyin row is a derivation (for these authors
  the en label is the pinyin romanisation of the zh label, and
  the derived key meets it). Either witness alone closes the
  veto; together they are belt and braces for names one source
  lacks.

## B-shelf — PENDING OWNER DATA

B-shelf has NOT been provided (owner's shelf, §10 item 6). It was
not executed and no shelf data was fabricated. The harness is
ready for a one-step run (`scripts/enzh/README.md`): case-file
shape, automatic detection in `enzh_eval.py`, reporting slot in
`out/enzh_results.json` (currently the literal marker
`"b_shelf": "PENDING OWNER DATA"`), and the one adaptation still
owed (absent-answer accounting for null-true-work cases) recorded
in that README. This PR's §15 gate claim covers B-enzh only.

## Follow-ups sweep (PR 5/6 logs + plan, judged for PR 7)

| Candidate | Decision | Reason |
|---|---|---|
| PR 5 facet-lite OpenCC residue （修訂版/增訂版） | **Folded in** (item 1) | It IS PR 7 item 1; closed on both sides, probe above |
| PR 5 deviation 3: Path B serving divergences (trigram-only title witness online; `tf_adj` not computable online) — left parked by PR 6 | Left parked | PR 7 wires the ANN witness offline (where vectors exist) and states the serving position precisely (above); the online half still waits on the owner-gated `ref_works.embedding` write + F2 re-embed. `tf_adj` remains offline-only for the PR 5 reason (no document-frequency data in the DB) |
| PR 6 follow-up: `works.author_display` NULL for online-derived rows (no work→author linkage in the reference schema) | Left parked | Unchanged by PR 7; closing it needs the schema-level linkage, not an EN/ZH change |
| Plan §3.7: PGroonga as documented fallback if pg_trgm recall is poor | Not built | B-enzh candidate recall is 1.000 under the completion-conditioned reading; the trigger condition ("recall is poor") is not met on the measured suite |
| Plan §12 candidate: a duplicates report for Open Library / B-enzh published as an open benchmark | Not built | Candidate additions, not PR 7 scope; no owner nod recorded |
| VOLUME_RE / 分册 behaviour | **Out of scope (owner's open decision)** | Untouched: the regex is imported as-is on both sides; OpenCC normalisation does not widen it |
| F2 live application; live re-embed; `ref_works.embedding` write; staging gate run; second opinion (stays OFF) | Left parked (owner-gated) | Standing owner gates; PR 7 changes none of them |

## Deviations from the plan text

1. **Work-title aliases: none harvested.** The brief and §3.7
   name "well-known work titles" among Wikidata's value; the
   actual OL wikidata dump is authors-only (plan §1 says so
   itself), so the harvest yields author aliases only and reports
   the work-title count as 0 with the reason, rather than
   substituting another source.
2. **No refit for ZH.** §11 caps fitting at two rounds without a
   new witness + owner say-so. PR 7's witnesses ARE new, but the
   round count is stated honestly: PR 4 used rounds 1–2 on the EN
   model; PR 7 ran ZERO additional fitting rounds — it measured
   the new witnesses under the frozen round-2 model. A ZH refit
   (which could in principle re-derive thresholds) remains an
   owner decision, and the propose-only outcome above is recorded
   without one.
3. **UBN witness is machinery-complete but data-empty on BOTH
   sides.** The OL dump carries no UBN field, so no reference
   candidate can agree on one today; and the listing side is
   equally empty in production: no writer populates
   `listing_facets.unified_book_number` today — neither facets
   writer sets it (the Path A writer in `worker/src/db/
   identity.ts` writes isbn13/title_key/author_keys/language;
   the ISBN-recovery writer in `worker/src/db/pathb.ts` writes
   isbn13 only), the `books` table has no UBN column, the proto
   has no UBN field, and AddBookForm has no UBN input. The only
   UBN-bearing input anywhere is the offline B-shelf case-file
   column — evaluation data, not serving data. So the witness
   is live in the identifier sets, the TS band input, and unit
   tests, but the `bandsFor` UBN branch and the sweep's read of
   the column cannot fire until a writer lands; that writer is
   parked future work, not part of this PR. Stated here rather
   than implied otherwise.
4. **TS pinyin is data-driven, not a TS pinyin library.** Serving
   compares against `ref_authors.pinyin_key` values derived
   offline by pypinyin (harvest → loader). A listing author typed
   in Chinese against a display author whose pinyin key is not in
   the DB (author outside the harvest scope, or the live DB not
   yet reloaded) gets no pinyin evidence — the same coverage
   shape as the alias table itself.
5. **opencc-js bundle weight.** opencc-js 1.4.2 (~6 MB unpacked
   incl. dictionaries) is now a Worker dependency. Act 1 does not
   deploy to production (decision 12), and correctness of the
   conversion outweighed bundle size here; a future deploy pass
   can move conversion behind the facet-lite call sites or to a
   smaller dictionary build. Recorded, not hidden.

## Migrations and gates

**No new migration.** `ref_authors.pinyin_key` and
`listing_facets.unified_book_number` already exist (PR 2 series,
migrations 130000/130100); `ref_author_aliases` is unchanged; the
shared comparison SQL's band logic is untouched (header comment
only). Because the PR 5/6 SQL surface is untouched, their gates
were regression-run instead of extended: PR 5 gate **17/17**,
PR 6 gate **19/19** (details below). The new PR 7 gate
(`scripts/enzh/gate.py`) covers the stratum's SQL-level claims.

## Test tallies (final head, copied from run logs)

| Suite | Baseline (`affa6212`) | PR 7 final head |
|---|---|---|
| npm test (vitest) | 271/271 (24 files) | **293/293 (25 files)** — +22: pathb.test +12 (OpenCC parity 9, pinyin verdicts 3), agreement.test +2 (traditional normalisation + traditional-vs-simplified guard case), ubn.test +8 (new file) |
| `test_pathb.py` | 23/23 | **28/28** — +5: traditional part gate, traditional companion gate, pinyin key, UBN normalisation, pinyin author verdict |
| `test_benchmarks.py` | 8/8 | **8/8** |
| `test_reembed_books.py` | 9/9 | **9/9** |
| Worker typecheck | clean | **clean** |
| Frontend build (`tsc -b && vite build`) | green | **green** (root build + frontend build both exit 0) |
| Catalogue selftest | 27 PASS / 1 WARN / 0 FAIL (full run) | **23 PASS / 1 WARN / 0 FAIL with `--skip-idempotency`** — the skipped section is exactly the 4 per-stage idempotency checks (23 + 4 = 27); every shared check matches the baseline, including the same pre-existing WARN (`stratum_collisions` 1,448 > §4.3 cap ~800) |
| PR 7 Postgres gate (`scripts/enzh/gate.py`) | — | **10/10 PASS** (scratch PG 16.4) |
| PR 5 Postgres gate (regression) | 17/17 | **17/17 PASS** |
| PR 6 Postgres gate (regression) | 19/19 | **19/19 PASS** |
| B-enzh (frozen model, full stratum) | PR 4 row: recall 1.000, band 1.000, 0 auto | recall 1.000 [0.996, 1.000], top-1 0.986 [0.977, 0.992], band 1.000, 0 auto — **propose-only** |

Toolchain: Python 3.12.3 (data venv) · pip 26.3 (floor 26.2.2 ✓)
· uv 0.13.4 (floor 0.13.4 ✓) · certifi absent in the data venv
(as in PR 4/5/6) · Node v24.22.1 / vitest 3.2.7 · scratch
Postgres 16.4 (Zonky, pg_trgm; pgvector absent — the standing
limitation; no PR 7 claim needs pgvector, since the ANN witness
enters as a precomputed cosine, per the PR 4 design).

## Visual

PR 7 is matching/indexing machinery — normalisation, author keys,
alias data, a witness identifier, and an offline evaluation. It
has **no user-visible surface**: no page, form, or RPC response
changes shape (the review band and assisted entry render the
same bands; some of those bands are now computed with OpenCC and
pinyin evidence behind them). Per the standing project-visuals
rule, no visual is staged; this paragraph is the disclosure.

## Plan doc disposition

Both copies of `P4-BOOKS-FINAL-PLAN.md` (repo `docs/` and the
pr51 scratch copy) are **untouched** — no genuine correction was
required — and remain sha256-identical
(`c6cd8446739ad4665da883c1fd9984014b1bdfa2b62a12a39a0bc3b08cd79189`).

## Parked owner-gated items (not done, by design)

1. B-shelf execution — owner data (§10 item 6); harness ready.
2. A ZH refit under §11 (new witnesses exist; the say-so is the
   owner's) — the frozen-model measurement above is the input
   to that decision.
3. Embedding the completion/B-enzh works (a new bge-m3 run) —
   the measured coverage gap (57/1,000) is the case for it;
   costed as an embedding run, owner-gated like PR 4's.
4. Everything parked from PR 5/6 (F2 live application, live
   re-embed, `ref_works.embedding` write, staging runs) —
   unchanged; items 2–3 of the PR 7 serving story wait on them.

## Review fix round

The adversarial review of PR 7 completed with verdict: no
blockers; every headline number was independently confirmed,
including a full catalogue selftest run at 27 PASS / 1 WARN /
0 FAIL. One records nit was found and is corrected here: in the
harvest counts table above, "1,296" and "1,110" are counts of
wikidata ROWS, not distinct authors, and were previously worded
as author counts. The reviewer's recount from
`out/enzh_author_aliases.parquet` and the harvest data: 1,296
rows cover 1,292 distinct slice authors (4 authors — OL18485A,
OL6975334A, OL5174238A, OL5516743A — carry 2 wikidata rows
each), and 1,110 rows cover 1,109 distinct authors with pinyin
keys (matching the harvest parquet's distinct pinyin count
exactly). The table rows now state both numbers. No downstream
numbers are affected: the alias-row totals (7,983 = en 4,194 /
zh-hans 2,311 / zh-hant 1,478) are row counts and correct as
such, the harvest dedupes alias rows, and the cross-script
probe's 1,090 is a correct distinct-author count. The generated
manifest `out/enzh_alias_harvest.json` is left as-is (generated
artefacts are not hand-edited; its values are the row counts);
this log entry is the clarification of record. Docs-only fix —
no code, tests, or data changed.

## Review fix round 2 (Lily's CHANGES_REQUESTED review of PR #80)

Three items, all addressed:

1. **Deviation 3 corrected (docs).** The deviation previously
   implied the UBN witness "fires on listing-side data when it
   exists"; in fact no repo path can produce listing-side UBN
   data today, so the witness is data-empty on BOTH sides in
   production. Deviation 3 and the §3.1/§3.2 "What shipped" row
   now state this plainly (no writer populates
   `listing_facets.unified_book_number`; the only UBN-bearing
   input is the offline B-shelf case-file column, evaluation
   data not serving data), and the writer is recorded there as
   parked future work. No writer was wired in this round.
2. **`displayPinyinKey` same-name collision (code + gate).**
   `name_key` has no unique constraint and same-name authors
   are common, so the unordered `LIMIT 1` could pick a
   NULL-pinyin namesake row and silently miss the alias
   evidence. The query now orders by `pinyin_key NULLS LAST`,
   and its doc comment no longer claims an indexed lookup (no
   index exists on `name_key`, `pinyin_key`, or `alias_key` in
   any migration — sequential scan, fine at Act 1 scale; no new
   migration). The PR 7 gate's verbatim SQL copy matches, and
   the gate gains a collision case (two `ref_authors` rows
   sharing one `name_key`, the NULL-pinyin row inserted first):
   verified to FAIL against the old query (which returns the
   NULL row) and PASS with the fix. PR 7 gate is now **11/11**.
3. **Cross-script distinct count (records).** The harvest's
   910 is a per-wikidata-row count (the harvest increments per
   row). Recomputed from the harvest data, deduping on
   `author_key` (the OL author key): 910 cross-script rows
   cover **909 distinct authors**. The harvest table row above
   is worded accordingly. The PR body was corrected the same
   way for pinyin (1,110 rows covering 1,109 distinct authors)
   and for cross-script (910 rows covering 909 distinct
   authors), its Verification line now carries the current
   gate/selftest figures (11/11; 27 PASS / 1 WARN / 0 FAIL),
   and its stacked-on line now records that #79 is open and
   APPROVED by Lily, awaiting the owner's merge.

Verification for this round (copied from run logs): npm
293/293 (25 files) · worker typecheck clean · `test_pathb.py`
28/28 · `test_benchmarks.py` 8/8 · `test_reembed_books.py`
9/9 · PR 7 gate 11/11 · PR 5 gate 17/17 · PR 6 gate 19/19 ·
catalogue selftest 27 PASS / 1 WARN / 0 FAIL (full run; the
same pre-existing WARN as the baseline).
