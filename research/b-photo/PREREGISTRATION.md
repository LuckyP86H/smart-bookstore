# B-photo pre-registration (WP-8A)

Plan: `docs/P4-BOOKS-FINAL-PLAN.md` §7.1 (gold set and scoring defined
before anything runs), §7.3 (call budget), §7.4 (keep/replace rule),
§3.4 (small suites report with intervals). Written 2026-11-25, **before
any B-photo photograph exists**. The git commit that adds this file
(`f37a8ff`, 2026-11-25) is the timestamp for the rules. Each photo's
`captured_at` date is the timestamp for the photos (PR-10, amendment
A1). The scorer that implements it is
`scripts/photo/score.py`. Each rule below carries a `PR-n` tag, and the
matching constant in the scorer carries the same tag.

**Every number marked _(proposed)_ needs the owner's nod before WP-8D
runs.** Silence is not consent (plan §12).

## 0. What is fixed and what may still change

| Class | What it covers | Who may change it, and when |
|---|---|---|
| **Pre-registered (fixed by this commit)** | PR-1 normalisation and exactness rules; PR-2 absent-value rule; PR-3 the "partial" definition and its exclusion from every decision; PR-4 first attempt only; PR-6 strata definitions; PR-7 the *structure* of the keep/replace rule (margin + interval + stratum guard + minimum n, and the fallback as the default); PR-8 flow universes; PR-9 what the candidate-count measurement records; PR-5's Box truth source and PR-10's date proof (both added by amendment A1, before any photo) | Nobody, once a photo exists. Before then, only through a dated amendment (§13) |
| **Amendable before photos are taken** | Every _(proposed)_ number: the margin, the stratum margin, the minimum n values, the IoU thresholds, the Box admission bar, the subrequest headroom, and the primary field per flow | The owner, through a dated amendment committed before the first photo is taken |
| **After the first photo, before WP-8D** | Nothing changes. The owner may still *nod to* the numbers as written. Any change after this point is reported as a deviation, and RESULTS.md must show the verdict under **both** the old and the new values | — |

## 1. Inputs

- **Truth:** the shared capture CSV owned by WP-S1 (23 columns as of
  S1 commit `a6acf7c`). The scorer imports S1's column list, so this
  document defines no other truth format. A row is a B-photo case only
  when `photo_file` is non-empty **and** its `captured_at` passes PR-10.
  Rows without a photo are B-shelf-only rows; they are counted and never
  scored here. Rows whose `case_id` starts with `EXAMPLE` (any case) are
  the template's synthetic examples, not cases: the scorer skips them by
  S1's own rule (`is_example_case_id`) and reports
  `inputs.example_rows_skipped` (A3).
- **Re-shoots (A1):** an extra photo of the same book is its own row,
  with `case_id` = `<base>-R<n>` and the book columns copied from the
  base row (S1 enforces this). Each re-shoot is a separate B-photo case,
  with its own `photo_condition`, so re-shoots are how the `adverse`
  stratum is filled. Re-shoots of one book are not independent
  observations. The scorer therefore reports
  `inputs.distinct_books_photographed` next to the case counts. The
  PR-6 minimum n counts cases, and the RESULTS write-up must state the
  distinct-book count for every stratum that contains re-shoots.
- **Answers:** JSONL, one object per line with
  `system, flow, case_id, field, value, attempt`. `value` may be JSON
  `null`. `attempt` is an integer ≥ 1.
- **Truth fields:**

  | Scored field | From capture column(s) | Truth is "absent" when |
  |---|---|---|
  | `isbn13` | `canonicalise(isbn13_printed)` | `isbn13_printed` is empty |
  | `publisher` | `publishers` (`;`-separated, as printed) | empty |
  | `year` | `publish_year` (int) | empty |
  | `edition_statement` | `edition_statement` | empty (none printed) |
  | `printing_line` | `printing_line` | empty (none printed) |
  | `unified_book_number` | `unified_book_number` (统一书号) | empty |
  | `edition_key` | `true_edition_key` | empty: the decided answer is "no reference edition" (confirmed by WP-S1's contract, A1) |
  | `work_key` | `true_work_key` | empty: the decided answer is "no reference work" |

- **Capture errors:** a truth value that is present but fails its own
  rule is a capture error, not a scoring event. That means an
  `isbn13_printed` that fails `canonicalise`, a non-integer
  `publish_year`, a `unified_book_number` that is not UBN-shaped, or
  (A1) a `box_*` value that fails S1's `parse_box`. The case is dropped
  from that field's n (or, for a bad box, from the Box targets), and the scorer lists it under
  `inputs.capture_errors` so the owner can fix the row.

## 2. PR-1 — per-field normalisation and exactness

Base text normalisation is `facets.normalize_text`, the same function
Path B uses for fitting and serving: **Unicode NFKC → OpenCC `t2s`
(traditional→simplified) → casefold → collapse runs of whitespace to
one space → trim**. "Strip" below means: then delete every Unicode
punctuation character (general category `P*`) and every whitespace
character. Symbols (`S*`) are kept.

| Field | Exact when (both values present) |
|---|---|
| `isbn13` | `canonicalise(answer)` (from `scripts/catalogue/build_isbn_map.py`) returns a 13-digit string equal to the canonical truth. Hyphens, spaces and full-width digits are absorbed by `canonicalise`. A valid ISBN-10 reading is converted to its ISBN-13 and compared. An answer that fails `canonicalise` is wrong |
| `publisher` | Split both sides on `;` **after** NFKC, so a full-width `；` also separates. Each part gets base normalisation + strip. Exact when the two **sets** of parts are equal and non-empty; order does not matter |
| `year` | The answer is NFKC'd. If it is a bare integer, that integer is the year; otherwise the first standalone 4-digit run in 1000–2099 is. Exact when it equals the truth integer. Era years (民国, 昭和) are not converted, so they score wrong unless the reader also wrote the Gregorian year |
| `edition_statement` | Exact when the base-normalised + stripped strings are equal, **or** both sides yield the same non-null key from `facets.extract_edition_statement` (`第二版` = `第2版` → `ed:2`; `修訂版` = `修订版` → `ed:revised`; `2005年1月第1版` = `第1版` → `ed:1`). Outside those keys the field is **transcription, not interpretation**: `Second edition` ≠ `2nd edition` |
| `printing_line` | **Printing-line rule:** base normalisation, then derive a printing number. (i) If the text contains `第N次印` (N in Arabic or Chinese numerals, read by `facets.chinese_numeral_to_int`), the number is N, and a `YYYY年M月` date is recorded if present. (ii) Otherwise, if the text is only digits, whitespace and the separators `, / - · .`, it is a number line: drop the year group (4-digit tokens, and 2-digit tokens with a leading zero), and the printing number is the smallest remaining integer. Exact when both sides yield a number and the numbers are equal (`10 9 8 7 6` = `6`; `08 07 06 05 04 5 4 3 2 1` = `1`; `2001年5月第3次印刷` = `第三次印刷`). If either side yields no number, exact only when the base-normalised + stripped strings are equal (`First printing` = `first printing`, ≠ `1`). Known gap: a year group printed without zero padding (`14 13 12 …`) is read as printing digits. The owner may note such cases in `notes` |
| `unified_book_number` | `facets.normalize_ubn` on both sides (`10019·2891` = `10019.2891`). An answer that is not UBN-shaped is wrong. A bare digit string is not a UBN, because the separator is part of the printed form |
| `edition_key`, `work_key` | Trim, drop a trailing `/`, take the last path segment, casefold, then compare for equality (`/books/OL1M` = `OL1M`) |

## 3. PR-2 — absent values and outcomes

An answer is **absent** if and only if it is JSON `null`, or its NFKC'd,
trimmed, casefolded text is one of `""`, `none`, `null`, `n/a`,
`absent`, `无`. Every (case, field) gets exactly one outcome:

| Outcome | Condition | Counts as exact? |
|---|---|---|
| `exact` | both absent, or both present and exact under PR-1 | yes |
| `partial` | both present, not exact, partial under PR-3 | **no** |
| `wrong` | both present, neither exact nor partial | no |
| `miss` | truth present, answer explicitly absent | no |
| `hallucination` | truth absent, answer present (for example an ISBN "read" off a pre-ISBN page) | no |
| `no_answer` | no first-attempt row for this case/field | no, **whatever the truth is** |

A runner that wants credit for "not printed" must write an explicit
absent value. A missing row is never exact. Exactness = `exact / n`,
where n is every case in the flow's universe (PR-8) minus that field's
capture errors.

## 4. PR-3 — the definition of "partial"

A partial is an answer that is **not exact** but reads part of the
truth correctly. Partials are reported per cell (`partial` count) and
**never** enter exactness, the keep/replace rule, or any headline.
Field by field:

| Field | Partial when |
|---|---|
| `isbn13`, `year`, `edition_key`, `work_key` | never (these fields are binary) |
| `publisher` | some normalised answer part contains, or is contained in, some normalised truth part (`Penguin` vs `Penguin Books`; one of two co-publishers) |
| `edition_statement` | one stripped string contains the other |
| `printing_line` | number lines whose kept-integer sets are a strict subset/superset of each other (`10 9 8 7` vs `10 9 8 7 6`), or the same `YYYY年M月` date with a different or unreadable printing number |
| `unified_book_number` | same class number (before the dot), different serial |
| Box (PR-5) | 0.3 ≤ IoU < 0.5 |

## 5. PR-4 — first attempt only

Only `attempt == 1` is scored. Rows with `attempt > 1` (re-asks,
re-runs, retries after an error) are **counted** per system and flow
(`attempts.reasks`) and reported next to the scores, but never scored.
§7.1(c) is the reason: 39 of 42 on the first pass is the number,
not 70 of 74 after re-asks. Two `attempt == 1` rows for the same
(system, flow, case, field) make the input invalid, and the scorer
refuses it. A retry after a transport error is still attempt 2: the
runner must not renumber.

## 6. PR-5 — Locate / Box

- No flow may depend on raw Locate (§7.3). Flows use Choice/Score
  over candidates or crops.
- A Box answer is a **hit** when IoU ≥ **0.5** _(proposed: the PASCAL
  VOC convention; loose enough for a printed line's box, strict enough
  that a box on the neighbouring line, typically IoU < 0.3, misses)_,
  partial at 0.3 ≤ IoU < 0.5, wrong below 0.3.
- Box is admitted to a flow only when its first-attempt hit rate on
  the flow's B-photo box targets (amended, A2: Box targets on cases in
  that flow's PR-8 universe) has a **Wilson 95% lower bound ≥ 0.80 on ≥ 60
  targets** _(proposed: at n = 60 a lower bound of 0.80 needs 55 hits
  (54/60 gives 0.7985), i.e. ~0.92 observed, so Box earns its place only by being
  reliably better than "usually right")_.
- **Box truth (amended, A1).** Box truth is in the capture contract.
  It comes from four optional capture columns: `box_isbn13`,
  `box_unified_book_number`, `box_edition_statement` and
  `box_printing_line`. Each one is `x0 y0 x1 y1` as fractions (0–1) of
  the **upright** image (the frame WP-8B bakes), with the origin at the
  top left, and is parsed by S1's `parse_box`. One filled box column on
  one photographed, date-proven row is one **Box target**. A target
  exists only where the boxed field is printed (S1 rejects a box on an
  empty field), so Box truth is never absent.
- **Box answers.** A first-attempt answer row with `field` set to the
  capture column name (`box_isbn13`, …), and `value` either
  `"x0 y0 x1 y1"` or a 4-number list in the same frame. An answer that
  `parse_box` cannot read is `wrong`. An explicit absent value is a
  `miss`. No row is `no_answer`. PR-4 applies unchanged.
- **Admission is pooled over all four box columns** per system and
  flow, and each column is also reported on its own. An empty box
  column is no target, not a failure: Box is judged only where the
  owner drew a box. With fewer than 60 targets in total, Box stays
  unadmitted. `score.load_box_targets`, `score.score_box` and
  `score.score_boxes` implement this; `score.iou` / `box_outcome` apply
  the thresholds.

## 7. PR-6 — strata

Strata are overlapping tags, derived from capture columns only. Every
cell is also reported for `all`.

| Stratum | Rule | Plan text (§7.1) |
|---|---|---|
| `zh` | `languages` contains `zho`/`chi`/`cmn`/`yue` (`facets.language_tags`); bilingual EN+ZH books count as `zh` | ZH pages（版权页） |
| `en` | contains `eng` and not ZH | EN pages |
| `other_lang` | neither | reported only |
| `adverse` | `photo_condition` ∈ {`sideways`, `low_light`}; usually re-shoot rows `<base>-R<n>` (A1) | sideways / poor-light photos |
| `no_isbn` | `isbn13_printed` empty | pages with no ISBN |
| `no_isbn_ubn` / `no_isbn_no_ubn` | `no_isbn` split by whether `unified_book_number` is present | 统一书号 items / pre-ISBN items (reported only) |

**Minimum n per stratum** _(proposed)_, with the Wilson 95% full width
each n buys (computed with `enzh_eval.wilson`; reproduce with
`python scripts/photo/score.py n-table`):

| n | p = 0.5 | p = 0.7 | p = 0.8 | p = 0.9 | p = 0.95 |
|---|---|---|---|---|---|
| 20 | 0.401 | 0.374 | 0.335 | 0.273 | 0.227 |
| 30 | 0.337 | 0.312 | 0.278 | 0.222 | 0.195 |
| 40 | 0.296 | 0.274 | 0.243 | 0.191 | 0.151 |
| 50 | 0.267 | 0.247 | 0.218 | 0.170 | 0.124 |
| 60 | 0.245 | 0.226 | 0.200 | 0.155 | 0.120 |
| 80 | 0.214 | 0.197 | 0.173 | 0.134 | 0.102 |
| 100 | 0.192 | 0.177 | 0.155 | 0.119 | 0.090 |
| 150 | 0.158 | 0.145 | 0.127 | 0.097 | 0.074 |
| 200 | 0.137 | 0.126 | 0.110 | 0.084 | 0.062 |

| Stratum | Minimum n _(proposed)_ | Width it buys at p = 0.8 | Reasoning |
|---|---|---|---|
| `en` | **60** | 0.200 | The two language strata carry the flagship comparison; 60 each keeps a ±0.10 interval at typical accuracy and fits ~200 photos |
| `zh` | **60** | 0.200 | Same as EN. §7.2(c) says the ZH stratum is never averaged away, so it must be able to fail on its own |
| `adverse` | **40** | 0.243 | The owner's test conditions; overlaps the language strata, so it costs re-shoots rather than new books |
| `no_isbn` | **30** | 0.278 | Pre-ISBN and 统一书号 books are scarce on a modern shelf. At 30, intervals for 0.8 and 0.5 still overlap slightly ([0.627, 0.905] vs [0.332, 0.668]); 40 would separate them, but 40 pre-ISBN books is likely more than a modern shelf holds. The owner may raise it |
| all (flow a) | **150** | 0.127 | The headline needs a width near the 0.10 margin it judges |

The ~200 photos of O3 meet these targets if the shelf pass aims for
≥ 60 EN, ≥ 60 ZH, ≥ 30 without an ISBN, and re-shoots ≥ 40 of them
sideways or in low light. A re-shot book becomes a re-shoot row
`<base>-R<n>` with its own `photo_condition` (A1, §1).

## 8. PR-7 — the per-flow keep/replace rule (§7.4)

For each flow, the candidate is Jev (`jev`), the fallback is Workers
AI vision (`workers_ai_vision`, `@cf/meta/llama-3.2-11b-vision-instruct`),
and both are scored on the identical case universe (PR-8). The decision
uses the flow's **primary field**: flow (a) `edition_key`, flow (b)
`edition_key`, flow (c) `work_key` _(proposed: each flow's product
output is an identification. The field reads of flow (a) are reported
as secondary rows and do not decide)_.

**Jev is kept for a flow only if ALL of these hold. Otherwise the
fallback ships for that flow and Jev remains a spike:**

1. **Minimum n.** The universe n ≥ the flow minimum: (a) **150**,
   (b) **60**, (c) **60** _(proposed: flow (b)'s universe is the
   split-shortlist cases, which are fewer by nature)_. Each of the
   flow's required strata meets its PR-6 minimum. For (a) that is
   `en`, `zh`, `adverse` and `no_isbn`; for (c) it is `zh`; (b) has
   none.
2. **Margin.** First-attempt exactness: Jev − fallback ≥ **0.10**
   _(proposed: Jev costs prepaid money on every call while the fallback
   runs inside the free neuron allocation. Ten points means one in ten
   listings needs no correction, the smallest gain a merchant would
   notice. At n ≈ 200 it is 1.5–1.8× the Wilson half-width
   (0.069 at p = 0.5, 0.055 at p = 0.8), so it is detectable)_.
3. **Interval condition.** Jev's Wilson 95% **lower bound** > the
   fallback's **point estimate** _(proposed: the margin could otherwise
   pass on noise when the universe is small. With exactly a 0.10 gap,
   the lower bound clears the fallback point only from n = 91 (fallback
   at 0.5), 77 (at 0.7) or 54 (at 0.8). So at n = 150–200 it is implied
   by 2., and it binds on small universes such as flows (b) and (c))_.
4. **No stratum regression.** In every plan stratum (`en`, `zh`,
   `adverse`, `no_isbn`) whose n meets its PR-6 minimum, Jev's
   exactness ≥ fallback − **0.10** _(proposed: a headline gain must not
   hide a stratum that gets markedly worse, §7.2(c))_. A plan stratum
   below its minimum is reported as underpowered and does not gate,
   except where 1. already requires it.

Ties, missing systems, or any failed check → **replace** (the fallback
ships). The scorer also reports the paired 2×2 on the primary field
(both right / Jev only / fallback only / neither) as context. It does
not decide: it was not part of the rule above, and it would need a new
interval helper.

## 9. PR-8 — flow universes

| Flow | Scored on |
|---|---|
| (a) copyright page → edition | every photographed case |
| (b) self-questioning shortlist | photographed cases with any first-attempt scored-field row for flow (b) from either system (amended, A2: measurement-only rows do not count; a (b) run that asked nothing is not a (b) case). WP-8D must trigger (b) from the pre-model shortlist (≥ 2 candidates left after blocking/scoring), so both systems face the same cases |
| (c) EN/ZH cross-lingual | photographed cases in stratum `zh` |

A case in the universe with no row from a system scores `no_answer`
for that system (PR-2).

## 10. PR-9 — the candidate-count measurement (§7.3 "week 1")

For every flow (a)/(b) invocation, the runner writes three measurement
rows (same JSONL, `field` values below, integer `value`, attempt 1):

- `candidates_raw`: candidate editions after blocking, before the cap;
- `candidates_sent`: after the shortlist cap (what Jev or vision sees);
- `subrequests`: outbound subrequests the invocation needed, including
  model calls, DB and ledger calls.

The scorer reports n, median, p90, p99 and max (nearest rank) for each,
and the share of cases where the cap bound (`raw > sent`). **Trigger:**
orchestration moves client-side (§7.3) if any invocation needs > 50
subrequests, or if p99 of `subrequests` > **40** _(proposed: 10 of the
50 are held back for DB, ledger and retry calls the runner may
undercount)_.

## 11. The ISBN free grader (§7.1)

`isbn_self_grade(value)` says whether a read ISBN passes its own check
digit, through `canonicalise`. An ISBN-10 read is checked with its own
mod-11 digit. The ISBN-13 check (weights 1, 3, mod 10) catches **every
single-digit substitution**. It is verified on 1,000 real ISBN-13s
(117,000/117,000 rejected; build log). It does **not** catch an adjacent
transposition of two digits that differ by 5, and it cannot tell a
correct read from a read of the *wrong* valid ISBN on the same page (for
example a sibling binding's ISBN). So self-graded validity is an
**upper bound on accuracy**. It is reported as validity, never as
accuracy. On hand-labelled cases the scorer splits it into
valid-correct, valid-wrong (escaped) and invalid (caught). That lets the
unlabelled ISBN row grow to thousands of photos, with its escape rate
measured on the labelled ones.

## 12. PR-10 — proof that the photos came after this document (A1)

The rules are dated by git (`f37a8ff`, committed 2026-11-25 02:30
-05:00). The photos are dated by the capture column `captured_at`
(ISO 8601 date or date-time, required by S1 whenever `photo_file` is
set). It is the only date record, because WP-8B strips EXIF.

- A photographed row counts as a B-photo case only if `captured_at`
  parses (S1's `parse_captured_at`) to a date **on or after
  2026-11-26**, the first full day after the pre-registration commit.
  Same-day photos are excluded because a date-only value cannot show
  that it came after 02:30.
- A row that fails (no date, an unreadable date, or one that is too
  early) is **demoted to unphotographed**: it is never scored, and it
  is listed under `date_proof.excluded` with the reason. Excluded rows
  are never rescued by editing the date after the fact. A corrected date
  needs the owner's note in `notes` and is reported as a deviation.
- The scorer applies this by default (`--not-before 2026-11-26`).
  S1's converter applies the same check with its own `--not-before`
  flag at capture time, so a bad date is caught at entry, not at
  scoring.
- RESULTS.md (WP-8D) must quote `date_proof`: the number of photos
  dated, the earliest and latest `captured_at`, and the number
  excluded.

`captured_at` is owner-entered, so it is attested, not cryptographic.
Committing photo hashes when the photos are taken would make it
verifiable. That would be a WP-S1/8D option, not a rule here.

## 13. Amendments

An amendment is a dated subsection here, committed **before the first
photo is taken**, that names the rule, the old value, the new value and
the reason.

### A1 — 2026-11-25: Box truth, date proof, re-shoots (before any photo exists)

Made on 2026-11-25, after `f37a8ff` and **before any B-photo
photograph exists**. No photo has been taken, and the capture template
holds only synthetic example rows. Trigger: WP-S1 commit `a6acf7c`
(PR #83) extended the capture contract in response to the original
"Needs" list of the WP-8A build log. No _(proposed)_ number changed.

| Rule | Was (`f37a8ff`) | Now | Reason |
|---|---|---|---|
| §1 Inputs | 18 columns. Re-shoots not addressed. Empty `true_edition_key` assumed to mean "no reference edition" | S1's 23 columns, imported. Re-shoot rows `<base>-R<n>` are separate cases, and distinct books are reported. Empty `true_edition_key` confirmed as decided | Contract extension |
| PR-5 Box truth | "Not in the capture contract"; Box unadmitted until annotations exist | Box truth = the four `box_*` columns. Answer shape, outcome rules and pooled admission as written in §6 | Box can now be measured, so admission is decided by the pre-set bar, not by default |
| PR-10 (new) | Proof of order rested on the git timestamp alone. Photo dates were unrecorded | `captured_at` ≥ 2026-11-26, or the row is not scored | The proof needs a date on each photo, not just on the rules |
| §7 adverse | "A second row with its own `case_id`" | The re-shoot row convention | Same convention, now named by S1 |

### A2 — 2026-11-25: Box universe and flow-(b) universe (before any photo exists)

Made on 2026-11-25, **before any B-photo photograph exists**. Trigger:
PR #84 Round 1 review. No _(proposed)_ number changed.

| Rule | Was (A1) | Now | Reason |
|---|---|---|---|
| PR-5 admission | "on B-photo box targets": every photographed case's box truth counted for every flow, and a target with no row for that flow scored `no_answer` | On the flow's B-photo box targets: only cases in that flow's PR-8 universe. Within it, "No row is `no_answer`" stands | Otherwise flows (b)/(c) are scored on cases they never see, and per-flow admission is meaningless |
| PR-8 flow (b) | "any first-attempt row for flow (b)" | "any first-attempt scored-field row for flow (b)" | Measurement rows (PR-9) record a run, not an answer. This matches what the scorer counted |

### A3 — 2026-11-25: template EXAMPLE rows are not cases (before any photo exists)

Made on 2026-11-25, **before any B-photo photograph exists**. Trigger:
PR #84 Round 2 follow-up. No _(proposed)_ number changed.

| Rule | Was (A2) | Now | Reason |
|---|---|---|---|
| §1 Inputs | Every CSV row was a case, so the template's `EXAMPLE*` rows loaded as cases if left in the file | Rows whose `case_id` starts with `EXAMPLE` are skipped by S1's rule and counted in `inputs.example_rows_skipped` | S1's contract: the template's `EXAMPLE` rows are synthetic, never shelf data. Scoring them would add fictional cases to every n |
