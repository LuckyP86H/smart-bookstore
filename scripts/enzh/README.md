# scripts/enzh — EN/ZH stratum gate (PR 7) and B-shelf capture (WP-S1)

## Postgres gate

`gate.py` (runner: `run_gate.sh`) proves the SQL-level parts of
PR 7 on the scratch Postgres cluster (the data dir's
`pg_bootstrap.sh`; never live): the shared `pathb_compare.sql`
applies verbatim, the §3.2 rule-3 trigram/embedding fold behaves,
OpenCC-before-trigram holds end to end at SQL level, and the
serving alias/pinyin lookup shapes from `worker/src/db/pathb.ts`
find the right author. PR 7 adds no migration (see the build log),
so the gate uses labelled replicas in the PR 5/6 pattern.

## B-enzh evaluation

`scripts/catalogue/enzh_eval.py` executes B-enzh against the frozen
PR 4 model with a per-witness ablation ladder and Wilson 95%
intervals, and writes `out/enzh_results.json` in the data dir. See
its module docstring for the protocol.

## B-shelf — PENDING OWNER DATA

B-shelf (~150 hand-checked books from the owner's own shelf,
including ISBN-less and pre-1987 Chinese items) is owner-provided
data (plan §10 item 6, §16.2 O6). It has NOT been provided, so
nothing has been executed and nothing is fabricated: the
`"b_shelf": "PENDING OWNER DATA"` marker in `out/enzh_results.json`
stays until real data exists. WP-S1 built everything the run needs:

1. **Capture** — the owner fills `capture_template.csv` (guide
   below). The same pass collects B-photo (§7.1, O3): one labour
   session, the same books in both suites (§16.4 item 5).
2. **Convert** — `capture_to_cases.py CAPTURE.csv` validates every
   row and writes `$DATA_DIR/parquet/benchmarks/b_shelf.parquet`
   (benchmark case schema + `unified_book_number`). Rejected rows go
   to `$DATA_DIR/out/b_shelf_rejected.jsonl` with every reason; by
   default nothing is written while any row is rejected
   (`--allow-rejects` overrides). Summary:
   `$DATA_DIR/out/b_shelf_capture.json`.
3. **Run** — `enzh_eval.py` detects `b_shelf.parquet` and reports
   it under its own `b_shelf` key, never averaged into B-enzh.
4. Report the B-shelf section of a build log from that output.

**Absent-answer accounting (the adaptation PR 7 recorded as owed —
now built).** A case whose `true_work_key` is empty has the decided
answer "no reference work". It is scored the way `pathb.py` scores
B-open: the correct outcome is that nothing auto-links. Per variant,
`absent_answer` reports `false_link_rate` (best non-vetoed score ≥
upper), `proposal_rate` (lower ≤ best < upper) and `declined`, each
with a Wilson 95% interval, plus `band_share_all_cases`. These cases
are excluded from the candidate-recall / top-1 / band-share
denominators, which count present-answer cases only; the suite
reports `n_cases_present_answer` and `n_cases_absent_answer`. With
the frozen model's upper threshold NULL the false-link rate is 0 by
construction and is flagged `vacuous` (pathb's B-open reading);
`proposal_rate` is then the informative figure. A suite with no
absent-answer case (B-enzh) produces output identical to the
pre-WP-S1 code (`test_absent_answer.py`).

**Author keys.** The shelf has no OL author keys, so the converter
writes `facets.author_name_key` of each printed name, and
`enzh_eval.register_listing_authors` registers those keys before
scoring (without it, every pair would read `author_conflict`, a hard
veto). The `author_conflict` veto therefore does not fire for shelf cases;
candidates come from title tokens, trigram neighbours and the ANN
witness — the same position a merchant listing is in.

### Owner guide — one pass per book

Work through the shelf one book at a time. For each book, with the
book open at its copyright page （版权页 / imprint page）:

1. **Photograph the copyright page first**, before writing anything,
   so the photo is not "helped" by what you have typed. Save it as
   `photos/<case_id>.jpg` next to the CSV (any of `.jpg .jpeg .png
   .heic .webp`; one photo per row — the row's `photo_file`). Put
   `photo_condition` = `clean` for a normal flat, well-lit shot.
   Aim for some deliberately hard shots, as in the owner's 2026-11-10
   test conditions: `sideways` (rotated 90°/180°), `low_light`, or
   `other` (glare, curved page, partial — say which in `notes`).
   No photo? Leave both `photo_file` and `photo_condition` empty.
   - `captured_at`: the date you took the photo, `YYYY-MM-DD`
     (a time is optional). **Required with every photo**: WP-8B strips
     EXIF, so this column is the only record that the photo was taken
     after the B-photo pre-registration was committed. Run the
     converter with `--not-before <that commit's date>` to check it.
   - **Re-shoots**: each row has one `photo_condition`, so every extra
     photo of the same book (e.g. a deliberate sideways or low-light
     shot) gets its **own row and its own `case_id`**: the base id plus
     `-R1`, `-R2`, … (`S-007-R1`). Copy the book's columns exactly;
     only `photo_file`, `photo_condition`, `captured_at`, the `box_*`
     columns and `notes` may differ. A re-shoot row is a B-photo case
     only; it is not a second B-shelf book.
   - Box truth (optional; needed only if Box is to be scored, WP-8A
     PR-5): `box_isbn13`, `box_unified_book_number`,
     `box_edition_statement`, `box_printing_line` — where that printed
     value sits on the photo, as `x0 y0 x1 y1` (four numbers separated
     by spaces): left, top, right, bottom as **fractions of the image
     width/height** (0 to 1, origin top-left, the photo viewed
     upright). Example: `0.10 0.72 0.62 0.76`. Leave empty to skip; a
     box needs both a photo and the field's value.
2. **Fill the row from the book in your hand, exactly as printed.**
   - `case_id`: your own unique id, e.g. `S-001`, `S-002` (letters,
     digits, `_ - .`; never starting with `EXAMPLE`).
   - `title`, `subtitle`: as on the title page.
   - `authors`: the creators' names as printed (script and spelling
     as on the page), separated by `;`. Names only: leave out role
     words such as 著 / 编 / 译 / "edited by". List translators only
     when no author is printed.
   - `publish_year`: the year of THIS edition/printing on the page.
   - `publishers`: as printed, `;`-separated.
   - `number_of_pages`: the last numbered page.
   - `languages`: three-letter codes, `;`-separated: `eng`, `chi`
     (Open Library's code for Chinese), etc.
   - `isbn13_printed`: copy as printed, hyphens and all; ISBN-10 is
     fine. Empty if the book has none. The converter checks the check
     digit — a rejected ISBN almost always means a typo, so look
     again.
   - `unified_book_number`: the 统一书号 as printed (e.g.
     `10019·3050`), empty if none.
   - `edition_statement`: e.g. `第2版`, `Revised edition`; empty if
     none is printed.
   - `printing_line`: e.g. `10 9 8 7 6 5 4 3 2 1` or
     `2001年5月第3次印刷`.
   - `list_price`: optional, as printed.
3. **Decide the answer.** Look the book up on openlibrary.org.
   `true_work_key` = the OL work (`OL…W`, or paste the URL); add
   `true_edition_key` (`OL…M`) when one OL edition is this exact one.
   **An empty key is a decision, not a blank**: an empty
   `true_edition_key` means you decided there is *no reference
   edition* for this book (WP-8A scores it that way), and an empty
   `true_work_key` means you decided there is *no reference work*
   (e.g. a pre-1987 local item). So fill both columns before moving
   on; never leave one empty for "didn't look". No work means no
   edition, so in that case leave both empty and say why in `notes`
   — the row is then an absent-answer case, a valued test, not a gap.
4. Delete the four `EXAMPLE-` rows before converting (the converter
   rejects them in any case). Save as UTF-8 CSV (Excel's "CSV UTF-8"
   is fine).

The column contract is fixed (WP-8A's B-photo scorer reads this CSV
directly): `case_id, title, subtitle, authors, publish_year,
publishers, number_of_pages, languages, isbn13_printed,
unified_book_number, edition_statement, printing_line, list_price,
true_edition_key, true_work_key, photo_file, photo_condition,
captured_at, box_isbn13, box_unified_book_number,
box_edition_statement, box_printing_line, notes` (23 columns; the
last five before `notes` were added for WP-8A on 2026-11-25).

Tests: `python -m pytest scripts/enzh` (data-free; every row in them
is a synthetic fixture).
