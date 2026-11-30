# J1 pre-registration: Jev on the real review band

Plan: `docs/P4-BOOKS-FINAL-PLAN.md` §16.3 J1, §16.4 items 4 and 14, §16.6 item 44.
Written 2026-11-30, **before any shelf listing exists**. The commit that adds this
file is the timestamp. Runner: `scripts/band-trial/trial.py`.

The owner approved every number in §4 as proposed on 2026-11-30 (A1). Anything else changes only through a dated amendment at
the end of this file, committed before the shelf pass starts.

## 1. What is frozen

| Item | Value |
|---|---|
| Model | `jev-1.14.0` |
| Wording | `scripts/band-trial/questions.py` at this commit, `questions_hash` **`982a0cde40b5`** |
| Thresholds | yes ≥ 0.70, no ≤ 0.30 (inclusive) |
| Verdict | `trial.decide`: settled-same when the top work is a yes, "any match" is a yes and every other work is a no; settled-none when "any match" and the top work are both no; otherwise unsettled |
| State | `state_recipe`: editions in Path B's order, at most 5 works and 3 editions per work |
| Candidates | the works live `SuggestIdentityCandidates` proposes at run time; vetoed and rejected works are never sent |

The wording was tuned on B-mask/B-open only (`scripts/band-trial/README.md`), never
on shelf items. Every run record carries `questions_hash` and `state_recipe`; a
record with any other value is not part of the scored run.

## 2. Procedure

1. The owner lists the shelf books (O6) ISBN-less through the real merchant flow and
   works the review band as usual, **blind to Jev**: no Jev call touches a shelf
   listing before the owner says the pass is done.
2. Then, once: `trial.py --capture <S1 capture CSV>`. Each listing is asked once;
   the first answer stands. A listing whose call failed (no answer recorded) may be
   asked again.
3. `runs.jsonl` is the record. LangSmith (`smart-bookstore-j1`) is a disposable
   mirror.

## 3. Labels and metrics

- **Label:** the owner's decision on the band, latest assertion wins
  (`trial.owner_labels`). A listing the owner never decided is not scored.
- **Truth:** S1's `true_work_key`, joined on title and first author
  (`trial.truth_labels`); an empty key or a work missing from the reference reads
  as "none". Listings that join no row, or more than one, are listed and left
  without truth.
- **Reported, all with Wilson 95% intervals:** top-1 agreement, settled share and
  settled-and-right, each against the owner's labels and against the truth; the
  owner's agreement with the truth; where the owner's pick sits in Jev's order;
  veto violations; total spend.

## 4. Numbers (approved 2026-11-30)

- **Minimum n:** 40 labelled bands. Below that, the result is reported with its
  intervals and no verdict.
- **Verdict for decision 6** (§16.4 item 4), against the owner's labels: Jev-sorting
  the band is supported when settled-and-right's lower bound is ≥ 0.90, the settled
  share is ≥ 0.50, and there are 0 veto violations. Otherwise it is not, and the
  numbers are still reported.
- **Budget:** the $5 J1 cap (owner, 2026-11-29) covers tuning and the scored run
  together. Tuning has used about $0.05; a 150-band run costs about $0.02.
- **Flow (b)'s discriminating question:** left out of this run. It answers a
  different question (which edition), and the band verdict does not need it.
- **Photos in the same shelf pass:** only after 8A's answers (§16.6 item 22). That
  is the owner's call and does not change anything above.

## 5. Amendments

### A1: 2026-11-30, owner's approval (before any shelf listing exists)

The owner approved §4 as proposed: a minimum of 40 labelled bands; the decision-6
verdict rule (lower bound ≥ 0.90, settled share ≥ 0.50, 0 veto violations); flow
(b)'s question left out of this run. Nothing else changed.
