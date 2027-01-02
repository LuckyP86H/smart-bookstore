# How the B-photo benchmark runs (WP-8D)

`PREREGISTRATION.md` says how answers are scored. This file says how they
are obtained: the choices the pre-registration left to the runner. Written
2027-01-02, before any B-photo photograph exists. It changes no rule.

**Items marked _(proposed)_ need the owner's nod before the first photo.**
After that, a change is a deviation and RESULTS.md must say so.

## Where the answers come from

1. **Photo.** Prepared as the site would upload it: upright, longest side
   1,200 px, JPEG, no metadata.
2. **What the models are told.** The title and authors, as a merchant would
   type them, and the photo. No other column of the capture file is sent.
   (The ISBN, publisher and year are what the models are asked to find.)
3. **Shortlist.** Path B's own ranking for that title and author, on the live
   catalogue, read-only. Built once before any model is asked, then frozen.
   Every system gets the same one.
4. **Questions.** The code in `worker/src/identity/photo-flow.ts`, which WP-8E
   is to ship. Yes means a probability of 0.5 or more.
   - Flow (a): which edition on the list, is it on the list at all, and what
     the page says.
   - Flow (b): one question at a time, the one that best splits the
     list, at most three _(proposed)_. It runs when the list can be split.
     It is closed-world: narrowing to one edition names it, even though an
     off-shortlist edition could share the answers given _(proposed)_.
   - Flow (c): which work on the list, in any language.
5. **Nothing is guessed.** "Not on the list" and "not printed" are written as
   `null`. An answer the model did not give, or two editions it could not
   tell apart, writes no row and scores as `no_answer`.

## First attempts

- Each question is written to the record before it is sent. If the run dies
  before the reply is saved, that was the first attempt, and it failed.
- A timeout, a rate limit or a broken reply is a failed first attempt.
  `--retry-failed` asks again as attempt 2, which is never scored.
- **Refused accounts** _(proposed)_: a missing key or credit, an unaccepted
  licence (HTTP 401, 402, 403) or a used-up daily allowance means no model saw
  the page. The run stops and that case keeps its first attempt.
- The photos, capture file, shortlists, models and code are fingerprinted at
  the start. The run refuses to continue if any of them changes.

## Who is compared

| System | Model | Decides? |
|---|---|---|
| `jev` | `jev-1.16.0` _(proposed; the version the site is set to)_ | yes |
| `workers_ai_vision` | `@cf/meta/llama-3.2-11b-vision-instruct` | yes |
| `clef_flash`, `clef` | `@cf/cloudflare/clef-flash`, `clef-2`: same questions as Jev, on Cloudflare | no |
| `clairic` | `@cf/cloudflare/clairic`: reads the values, then code finds the edition (flow (a) only; a known ISBN may match anywhere in the catalogue, so it is not bound by the shortlist ceiling) | no |
| `no_photo` | none: the top of the shortlist | no |

Verdicts are scored on the first two alone. The extras are reported beside
them. **If the owner wants Clef to be able to win a flow, that is an amendment
to PR-7 and must be committed before the first photo.**

## What is measured besides the score

- **Best possible score.** The share of cases whose true edition is on the
  shortlist, or has no reference. Known before any money is spent.
- **Requests** (PR-9): model calls + 2, for the stored photo and the database
  connection. Database queries share that connection and are listed apart.
- Cost at list price, time per call and failures, from the record.

## Photo hashes (the option in PR-10)

`run_benchmark.py check capture.csv --write-hashes` writes
`PHOTO_HASHES.json` here. Commit it the day the photos are taken, and the run
will refuse a photo that changed since.

Box answers (PR-5) are not emitted by this runner; whether to draw boxes
before the first photo, or defer Box, is an owner decision _(proposed)_.
The title, authors, prepared photo and candidate metadata are sent to
TypeSafe and Cloudflare for every system run; the extras are on by default
unless `--systems` leaves them out _(proposed)_.
