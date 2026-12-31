# Refresh-drill phase build log: Path A re-runs, and WP-9B's tooling

**Status: in review.** Branch `feat/p4-phase-refresh-drill`, cut from `main` @ `c3d5f92`, rebased onto `4b500e8` (#158).
Built 2026-12-30. Nothing was written to a live database, nothing was deployed, no secret was used.

## Scope vs plan

Every open package in §16.3 waits on an owner input. This phase builds the parts that do not:

| Chunk | Governing text |
|---|---|
| 1. Path A when it runs again | §16.6 item 43's known gap; §3.6 "assertions are constraints the derivation must respect" |
| 2. The refresh drill's tooling and gate | §16.3 WP-9B, ahead of O7 (as S1's first half was built ahead of O6) |

**Completion claim, worded exactly:** the 9B gate properties hold on a hand-made catalogue and on the
real 4,993-work slice with a **simulated** newer dump. **9B itself is not done**: no real newer dump
has been processed.

## Chunk 1: Path A when it runs again

Until #156 Path A ran once per listing, when it was added. `UpdateBook` runs it again, which exposed
four problems. The last two were reproduced on scratch Postgres before the fix.

| Problem on `main` | Now |
|---|---|
| Clearing or changing an ISBN left the link the old ISBN had made | The link is removed with an `unlink` receipt (`stale_isbn:<why>`) |
| The old ISBN stayed in `listing_facets`, which Path B reads as a witness, so it kept arguing for the wrong edition | The facet moves with the link |
| A title edit re-linked a work a person had said "not the same" about | Rejected editions and works are never candidates |
| A title edit replaced a person's confirmed link with an automatic one. The sweep did not repair it, because the new receipt was newer than the assertion | A confirmed link, and a residue group a person made, are left alone (`status: "asserted"`) |

An unchanged ISBN that finds no edition keeps its link: that only means the Open Library fallback was
unavailable. Two smaller fixes make re-runs quiet: Path A does not repeat an identical proposal or
rejection, and the review band shows only the newest row per listing and edition.

## Chunk 2: the refresh drill

See `scripts/refresh/README.md`. The design choice to review is **refreshing rows in place** rather
than loading a second slice beside the first. Ids stay stable, so assertions keep their meaning
without being rewritten.

Real slice with the simulated newer dump (invented edits, so the rates mean nothing beyond this run):
1,040 listings and 40 assertions; 997 links before, 985 after, 21 changed, each with a receipt; 52
links rest on retired rows.

## Tallies

| Check | Result |
|---|---|
| `npm test` | 569/569 (15 new here; #158 added the rest) |
| Worker typecheck | clean |
| Refresh gate | 30/30; real slice 8/8 |
| Refresh gate against `main`'s `identity.ts` | 28/29 before the last check was added: "a second run changes nothing" fails, as it should |
| 9A residue gate | 50/50 |
| PR 5, 6 and 7 Postgres gates | pass |
| `test_pathb.py`, `test_benchmarks.py`, `scripts/enzh`, `scripts/photo` | 117 passed |
| `test_reembed_books.py` | 23/23 |
| `scripts/live-apply/tests` | 40/40 |

**Not run:** the seed gate (`scripts/seed/run_gate.sh` needs pgvector, absent here); the frontend
suite (no frontend file changed); a browser check of an edit; anything on live or staging. Scratch
Postgres has no pgvector, so vector columns are `real[]` there.

## For the owner

1. **O7 is available.** Open Library published the 2026-11-30 dumps (works 4.1 GB, editions 12.7 GB,
   plus authors), checked by HTTP headers on 2026-12-30. Not downloaded.
2. **Confirmed links after an ISBN change.** When a merchant changes the ISBN on a listing whose link a
   person confirmed, the confirmation still wins. The alternative is to send it back to the review band.
3. **A live refresh** is not supported by these scripts. If wanted, it needs its own runbook.
4. Machinery only, so no visual.
