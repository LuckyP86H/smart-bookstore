# WP-S1 build log — B-shelf: absent-answer accounting + capture template (first half)

**Status: merged** into `feat/worker-native-route-b` as PR #83, merge `170ee42`, 2026-11-25.

Branch `feat/p4-wp-s1`, from `8f70953` (`docs/p4-status-dispatch` =
`feat/worker-native-route-b` @ `4cbbc31` + one docs commit). Built
2026-11-25.

## Scope vs plan

The governing text (§16.3 S1 row, PART NOW): *"Now: the
absent-answer accounting that `scripts/enzh/README.md` records as owed
(null-true-work cases scored B-open-style), plus a capture template
(CSV) that serves B-shelf **and** B-photo in one pass. Later: the
run."* Gate (now): *"synthetic null-true-work cases score
correctly."* §16.4 item 5: one shelf pass feeds both B-shelf (O6) and
B-photo (O3). §9 Step 8: B-shelf reported, pre-1987 items resolve or
rest as local works by decision, none force-linked.

**Completion claim, worded exactly:** the first half of WP-S1 is
built and its gate is met on synthetic fixtures: null-true-work cases
score B-open-style, and suites without them produce output identical
to the previous code path. The second half — the B-shelf run — has
NOT happened. It needs owner data (O6). No shelf data exists, nothing
was fabricated, and `out/enzh_results.json`'s `"PENDING OWNER DATA"`
marker stays.

## What shipped, mapped to the plan

| Plan item | Shipped |
|---|---|
| Absent-answer accounting (README's owed adaptation) | `enzh_eval.account_variant`: the per-variant case loop, extracted as a pure function. Cases with a null/empty true work are excluded from the candidate-recall / top-1 / band-share denominators and scored like `pathb.py`'s B-open (`evaluate_cases` + `false_link_rate`). The output block `absent_answer` holds `false_link_rate` (best non-vetoed score ≥ upper), `proposal_rate` (lower ≤ best < upper), `declined`, each with a Wilson 95% interval from the existing `wilson`, plus `n_auto_links`, a `vacuous` flag (upper NULL → 0 by construction, pathb's wording) and `band_share_all_cases`. Suite level: `n_cases_present_answer` / `n_cases_absent_answer`. The true-work embedding-coverage denominator is now the present-answer count. Every addition appears **only when a suite holds an absent-answer case** |
| B-shelf reported separately (§3.4) | Already a separate `b_shelf` key; `main` now prints the B-shelf block on its own (it used to print only `evaluated`) |
| Capture template, one pass for both suites (§16.4 item 5) | `scripts/enzh/capture_template.csv`: the fixed 18-column contract plus 3 synthetic `EXAMPLE-` rows: EN book with ISBN, ZH 版权页 book with 统一书号 and no ISBN, a book with no reference work. Owner guide in `scripts/enzh/README.md`: photograph the page first, then fill the row from the book in hand, then decide the OL answer; photo naming `photos/<case_id>.jpg`; conditions `clean/sideways/low_light/other` |
| Converter (§4.2 step 5 rejects) | `scripts/enzh/capture_to_cases.py`: header must be exactly the contract; row-level validation with every reason; rejects → `out/b_shelf_rejected.jsonl`; summary → `out/b_shelf_capture.json`; writes `parquet/benchmarks/b_shelf.parquet` with `benchmarks.CASE_SCHEMA` + `unified_book_number`. Strict by default: nothing is written while any row is rejected (`--allow-rejects` overrides). `EXAMPLE` rows are always rejected |
| Reuse, never copy | `facets.author_name_key` (author keys), `facets.normalize_ubn` (UBN shape), `build_isbn_map.canonicalise` (ISBN check), `benchmarks.CASE_SCHEMA` + `write_cases` (schema and writer), `enzh_eval.wilson`/`prop` (intervals), `pathb.Catalogue.add_authors` (author registration). No new helper duplicates an existing one |

### Converter field rules

- `author_keys` = `facets.author_name_key` of each `;`-separated
  printed name (full-width `；` accepted), de-duplicated in order.
- `isbn_masked` follows `benchmarks.py`: cases never carry an ISBN.
  The flag is `true` when the book has an ISBN (validated, then
  withheld) and `false` when it genuinely has none. The printed ISBN
  stays in the CSV for B-photo.
- `unified_book_number` is written as printed; `Catalogue.case_record`
  canonicalises it to `ubn:<class>.<serial>`.
- OL keys are accepted as `OL…M`/`OL…W`, `/books/…`/`/works/…`, or
  openlibrary.org URLs, and written in the dump's `/books/…` /
  `/works/…` form. A row with an edition key but no work key is
  rejected (ambiguous); both empty = "no reference work".
- `photo_file` must be relative inside the capture folder, have an
  image extension, and exist (unless `--skip-photo-check`);
  `photo_condition` is required exactly when there is a photo.

## Deviations from the brief

1. **`register_listing_authors` added to `enzh_eval.py`'s B-shelf
   branch.** This goes slightly beyond "accounting only", and it is
   needed. The brief asks for `author_keys` derived via facets, which
   gives printed-name keys, not OL author keys. `Catalogue.case_record`
   resolves name and pinyin keys by author key, so an unregistered
   name key resolves to nothing. `author_verdict` then returns
   `conflict` against every candidate, and `author_conflict` is a hard
   work veto in `pathb_compare.sql`. Every shelf case would have been
   unscorable. The fix registers each non-`/authors/` key as an author
   record named by the key itself, through the one `add_authors` path
   (`author_name_key` is idempotent). `test_absent_answer.py` shows
   the `conflict` → `alias` change for "Cao Xueqin" against an OL
   author 曹雪芹. It touches only the B-shelf branch, so B-enzh is
   unaffected.
2. **Template examples are fictional.** The first draft used a real
   EN title with a mistyped ISBN. The converter test caught the bad
   check digit, and all three examples are now invented titles with
   placeholder keys, so no example can be mistaken for shelf data.
3. **Old-code bug fixed as a side effect.** Before, a null-true-work
   case whose best candidate edition had no work key scored as
   recalled and top-1 "correct" (`None == None`). It is now a
   proposal (test case `s:7`).
4. **Not built (deliberately):** per-stratum B-shelf breakdown
   (language / pre-1987 / no-ISBN). §3.4 asks for per-stratum
   reporting, but `case_record` drops `isbn_masked`, so doing it
   cleanly needs a `pathb.py` change outside this WP's paths. Listed
   below as a follow-up.

## B-enzh unchanged — how it is shown

The full B-enzh rerun needs the VM data dir (`b_enzh.parquet`,
`pathb_model.json`, full-dump parquets) and scratch Postgres. The
local read-only seed data has only the slice parquets. So the rerun is
**not run (data dir + scratch PG not available here)**. Equivalence is
proven by tests instead:

- `test_no_absent_case_identical_to_previous_code_path`: 400 random
  suites × 4 threshold shapes. `account_variant` equals a frozen
  oracle, the 8f70953 loop kept verbatim in the test file as a test
  oracle only.
- `test_evaluate_suite_no_absent_matches_oracle`: `evaluate_suite`
  end to end, with Postgres, blocking and scoring mocked. The
  top-level key set is exactly the old one, every variant equals the
  oracle, and the embedding-coverage denominator is unchanged.
- `test_present_metrics_ignore_absent_cases`: adding absent cases
  never moves the present-answer metrics.

## Test tallies (this head)

| Suite | Baseline (`8f70953`) | WP-S1 |
|---|---|---|
| `scripts/enzh` pytest (new) | — | **21/21** (`test_capture_to_cases.py` 13, `test_absent_answer.py` 8) |
| `test_pathb.py` | 28/28 | **28/28** (direct run and pytest) |
| `test_benchmarks.py` | 8/8 | **8/8** (direct run and pytest) |
| Converter smoke (template → scratch data dir) | — | exit 1, 4/4 EXAMPLE rows rejected, no parquet written (as designed) |
| B-enzh full rerun | recall 1.000, top-1 0.986, band 1.000 (PR 7) | **not run** — needs the VM data dir + scratch PG |
| `npm test`, worker typecheck, root build | 293/293, clean, green | **not run** — no TS/JS/frontend file touched |
| `test_reembed_books.py` | 9/9 | **not run** — untouched module, unrelated to this WP |
| PR 5/6/7 Postgres gates, catalogue selftest | 17/17, 19/19, 11/11, 27/1/0 | **not run** — no SQL touched; selftest needs the full data dir |

Toolchain: Python 3.12.14 (local data venv: duckdb, pyarrow, numpy,
opencc, pypinyin, pytest).

## Visual

Machinery only (an evaluation accounting change, a CSV contract and a
converter). There is no user-visible surface, so no visual is staged.
This paragraph is the disclosure (PR 7 precedent).

## Needs from other WPs

- **WP-8A** reads `capture_template.csv` as B-photo truth. The
  contract is fixed as above. The scorer must skip rows whose
  `case_id` starts with `EXAMPLE` and rows with empty `photo_file`.
  Use `photo_condition` (+ `languages`, empty `isbn13_printed`) for
  strata. Verified 2026-11-25: #84's scorer at its current head
  (`26481bd`) does **not** yet skip `EXAMPLE*` rows —
  `score.load_truth` loads all 4 template EXAMPLE rows as cases —
  so that requirement stays open on #84's side until its reader
  lands it.
- **pathb.py owner (follow-up):** carry `isbn_masked` through
  `Catalogue.case_record`, so B-shelf can report per stratum
  (no-ISBN / pre-1987 ZH) without a parallel record path.

## Parked owner-gated items

1. O6/O3: the shelf pass itself (≈150 books; photos for B-photo in
   the same pass).
2. The B-shelf run (convert → `enzh_eval.py` on the VM) and its
   build-log section.

## Owner questions

1. Printed ISBNs with a bad check digit are rejected. Are misprinted
   ISBNs on real books to be kept as truth (with a note column flag)?
2. Orphan OL editions (edition with no work) are rejected for now. Is
   that acceptable, or should they count as "no reference work"?

## Follow-up round — WP-8A contract needs (PR #84)

WP-8A's scorer (`scripts/photo/score.py`, `research/b-photo/
PREREGISTRATION.md`, build-log "Needs" (a)–(d)) asked for four
contract changes. All four are done in one additional local commit.
The contract is now **23 columns**: the original 18, with five new
columns inserted before `notes`. WP-8A's `REQUIRED_COLUMNS` checks
presence only, so its reader is unaffected.

| 8A need | Change |
|---|---|
| (c) capture date (WP-8B strips EXIF) | New `captured_at` column (ISO date, optional time), **required whenever `photo_file` is set**, rejected if unparseable or in the future. New `--not-before DATE` flag rejects photos dated before the pre-registration commit. The flag is a checker, not proof by itself: the owner records the date |
| (d) Box truth | `box_isbn13`, `box_unified_book_number`, `box_edition_statement`, `box_printing_line`: optional, `x0 y0 x1 y1` as fractions (0..1) of the upright image. That is the `[x0, y0, x1, y1]` order `score.iou` / `box_outcome` take; IoU is scale-free, so fractions of the image are a valid frame. Validated: 4 numbers, in range, x0<x1 and y0<y1; needs a photo and that field's printed value. `capture_to_cases.parse_box` returns the list form. WP-8A still has to add the reader that maps these columns to Box targets (its PR-5 currently says Box truth is not in the contract) |
| (b) one `photo_condition` per row → re-shoots | Documented convention: a re-shoot is its own row with `case_id` = `<base>-R<n>`. The book-truth columns must repeat the base row exactly (enforced); only `photo_file`, `photo_condition`, `captured_at`, `box_*` and `notes` may differ. Re-shoot rows are B-photo cases only: they are **not** written to `b_shelf.parquet` (one physical book = one B-shelf case), and they are counted in the summary as `reshoot_rows_photo_only` |
| (a) empty `true_edition_key` | Documented in the converter docstring, the README owner guide and the template examples: an empty edition key is the *decided* "no reference edition", never "not looked up". This matches the scorer's assumption |

The template now has 4 synthetic EXAMPLE rows: EN with boxes, ZH
统一书号 with no edition key, its sideways re-shoot, and no reference
work.

**Compatibility check (run, read-only):** I extracted WP-8A's
`score.py` from `feat/p4-wp-8a` @ `a37683d` into the scratchpad and
ran `score.load_truth` on the template with EXAMPLE renamed. All 4
rows loaded with no capture errors. Strata came out as expected:
`en`; `zh`+`no_isbn_ubn`; the re-shoot adds `adverse`; the
no-reference row is unphotographed.

Tallies for this round: `scripts/enzh` **21/21** (converter 13: +4
new tests for captured_at, Box, re-shoots and the edition-key
decision, and 3 existing tests updated for the wider contract;
absent-answer 8). `test_pathb.py` **28/28**, `test_benchmarks.py`
**8/8**. Everything marked "not run" above remains not run, for the
same reasons.

## Plan doc disposition

`docs/P4-BOOKS-FINAL-PLAN.md` and `scripts/docs/*` are untouched. The
§16 state change to report: S1 first half done → "PART DONE, run
NEEDS O6".
