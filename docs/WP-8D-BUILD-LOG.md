# WP-8D build log: the photo benchmark runner

**Status: runner built 2027-01-02. The scored run is NOT RUN**: there are no
photos yet. No number below is a result.

## Scope vs plan

The §16.3 row asks for the pre-registered benchmark, a keep/replace verdict per
flow, the candidate counts, and 8C's assumptions checked against real
responses.

| Plan item | State |
|---|---|
| `scripts/photo/run_benchmark.py` | Built and rehearsed on generated pages |
| Verdict per flow with intervals, `RESULTS.md` | **Not run.** `report` writes it after the scored run |
| Jev spend from the run log | Built (`calls.jsonl`) |
| Candidate counts and requests (PR-9) | Built; **not run** on real cases |
| 8C's assumptions | Checked; see below |

## What shipped

| File | What it does |
|---|---|
| `worker/src/identity/photo-flow.ts` | The three flows. Not wired in. WP-8E wires this file, so the benchmark measures what ships |
| `worker/src/identity/shortlist.ts` | New questions: what the page says, is the printed value on the list, which work |
| `scripts/photo/driver.ts` | Runs that Worker code under Node. It holds no keys |
| `scripts/photo/run_benchmark.py`, `report.py` | The runner and `RESULTS.md` |
| `research/b-photo/PROTOCOL.md` | The runner's own rules, fixed before the first photo |

Beyond the plan:

- **Two more kinds of model**, reported but never deciding: Cloudflare Clef
  (`worker/src/ai/clef.ts`, the same questions as Jev) and Clairic
  (`worker/src/ai/clairic.ts`, reads the values itself).
- **A no-photo baseline**, to show what the photo adds.
- **Best possible score**, before any money is spent.
- **`check`**: photos still to take, and ones to retake.
- **Photo hashes**, the option PR-10 left open.
- **`verify`**: every answer rebuilt offline from the record.
- **`rehearse`**: a made-up shelf to try it all on.

## 8C's assumptions

| # | Finding (2027-01-02) |
|---|---|
| A2 | Confirmed: `jpg` and `png` assets both work |
| A5 | 40 questions in one Jev request were answered. The docs give no maximum |
| A7 | Partly. Seen: 400 for an unknown model, 422 for an invalid request (both map to `bad_request`). 402 and 429 not seen |
| A9 | **Not checked**: Llama 3.2 vision refuses this account until its licence is accepted |
| A10 | Confirmed: HTTP 403, "Model Agreement". Not accepted; that is the owner's to do |

## Deviations

1. `second_opinion.jev_ask` is not reused: it depends on a helper that exists
   only on the old VM. The runner uses the Worker's own Jev client, which is
   also what would ship. `score.py` and `embed_works.cf_call` are reused.
2. `pathb.ts` gained `countBlockedEditions`, because its own query stops at 20
   and PR-9 wants the count before the cap. The ranking query is unchanged.

## Found on the way

- **The catalogue may limit the score more than the models do.** It holds 20,000
  editions, 830 of them Chinese. If a shelf book's edition is not there,
  the right answer is "no reference". If it is there but not among the 20
  closest titles, no model can find it. By title alone, about 87% of the English
  editions would be in the first 20 (a rough figure: same-title editions ranked
  by id).
- The first rehearsal showed the English "is a printing line there?" question
  missing 第3次印刷, and edition statements spelled in the wrong language. Both
  were fixed, on generated pages only.

## Parked for the owner

1. Approve or change the _(proposed)_ numbers in `PREREGISTRATION.md` and
   `PROTOCOL.md`, before the first photo.
2. Accept Meta's licence for Llama 3.2 vision, or amend PR-7 to name another
   fallback.
3. Decide whether Clef may win a flow (an amendment to PR-7).
4. O3: the photos. O1: TypeSafe credit. A Cloudflare API token with Workers AI
   access, for the machine that runs this.
