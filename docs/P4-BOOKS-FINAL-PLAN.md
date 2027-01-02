# P4 Act 1 — BOOKS, final plan （图书定版计划）

- Repo: LuckyP86H/smart-bookstore · Branch `feat/worker-native-route-b` @ `5d0e5eab` (P0–P3 done)
- In-repo copy: the P4 Act 1 final plan (owner's v2 + §15 addendum, 2026-11-11).
- Direction: **Direction 1, owner's cut** — books, computed identity, Open Library spine. Chosen by the
  owner 2026-11-10 after the challenge rounds (v1 synthesis → v2 audit/re-cut → v3/v4 records pivot →
  three-pass V4 review). The records pivot and Pokémon were dropped by the owner (per-item dual-rights
  clearance labour; Pokémon API offline 2027-03-01). This document is the buildable consolidation.
- Authority, in order: the owner's decisions of 2026-11-09/10 → `SYNTHESIS.v2.md` §2/§3/§5 (the audited
  re-cut; its surviving machinery is owner-endorsed) → challenge `SYNTHESIS.md` Direction 1 →
  `P4-ACT1-PLAN.md` (sequencing discipline, T4 verification, migration approach carry over; its
  ISBN-keyed works layer does **not**) → `V4-REVIEW.md` (transferable findings + failure lessons only).
- Status: PLANNING ONLY. No code, no pushes, no DB changes were made for this document. Building
  starts only on the owner's nod on this plan.
- **Status update (2026-11-25): BUILDING — PRs 1–7 are merged** (#62/#74, #63, #67, #75, #78,
  #79, #80), **and so is wave 1 of §16's work packages** (#81–#88, then #89–#91), **and waves 2–3** (H2 #93, H3 #94, H4 #97, H5 #96, then #98–#104), **and the main-merge phase** (#105, #107, then `feat/worker-native-route-b` into `main` as #106; `main` @ `d1af5a4`). What
  remains of Act 1 — the rest of PR 8 and PR 9, the live apply, the open follow-ups and the owner
  inputs — is in **§16**, laid out as work packages that can be handed to several coding agents
  at once. The sections above §16 are the plan of record; dated annotations mark
  where the build changed them.

![P4 Act 1 dispatch board: merged PRs, remaining work packages, owner inputs](p4-dispatch-board.svg)
- Scope in one line: replace the ISBN-derived `work_key` with a **computed identity engine**
  (link-first to an offline-built Open Library reference catalogue; score only the residue;
  assertions and evidence are the stored truth; links are derived and reversible), seed a **real
  OL slice** (~1–5k works incl. adversarial cases), ship **work pages** over derived membership,
  and land the **Jev copyright-page flow** behind a benchmark gate with a measured non-Jev fallback.

---

## 0. What changed versus the original Act 1 plan — and where the sources disagreed

The original plan's skeleton survives (migration series authored in repo and applied by the owner;
staging-smoke discipline; `ai_runs` + prompt registry; `GetWork` + work page; owner-run backfill).
Its centre of gravity does not: the queue-driven enrich pipeline around an ISBN key is replaced by
the identity engine. Five disagreements between the source documents were resolved as follows —
each is flagged again where it lands:

| # | Disagreement | Resolution in this plan |
|---|---|---|
| D1 | **Clustering vs linking.** Challenge synthesis (v1) designs listing↔listing clustering throughout, with merges/splits as events *on work ids*. v2 §2.3 Rule 3 corrects both: link listings to reference works first (linear cost, no chaining), cluster only the residue; store **evidence + assertions on stable record ids**, because an event naming a cluster stops meaning anything once re-clustering dissolves the cluster. | v2 governs. Candidate pairs, scoring, vetoes and thresholds (§3) are implemented over listing↔candidate evidence rows; derived-membership changes are logged as audit events carrying the evidence receipt (§3.6) — the brief's "event-sourced, reversible" requirement is met by derivation + receipts, not by cluster events. |
| D2 | **Queues: trio vs none.** The original plan + challenge synthesis keep Cloudflare Queues as transport in a trio (Queue + Postgres backlog + cron sweep). v2 §3.3 argues for removing Queues entirely (a task table + `pg_cron`/cron tick does everything; the queue only adds a 24 h retention and a 10k ops/day cap to work around). | **Revised 2026-11-10 after review, with the owner's go-ahead:** Act 1 builds the task table and the cron sweep only. **Postgres task/status tables are the system of record** (the point both sides agree on) and no job semantics ever live in a queue. The Cloudflare Queue is **not built in Act 1**: at tens of online jobs a day it would carry nothing the sweep does not. It stays the documented add-on (wake-up transport only, §5) if measured wake-up delay becomes a problem. |
| D3 | **Embedding model.** Original plan recipe v2: `@cf/baai/bge-small-en-v1.5` (384-dim, English-only). v2 §2.6: the current MiniLM/bge-small line *cannot* do EN/ZH matching; `bge-m3` (1,024-dim, multilingual) is required — and is cheaper (verified §1: 1,075 vs 1,841 neurons/M tokens). | **bge-m3 adopted.** Consequence: `books.embedding` changes `vector(384)` → `vector(1024)` in the new migration series. The live catalog is empty, so the switch costs nothing today — the one moment it ever will. **Annotations (PR 5 fix round, 2026-11-23):** (1) the "live catalog is empty" premise is dated 2026-11-10 and no longer holds for the reference side — the Step 3 live load (2026-11-21) populated `ref_authors` 5,070, `ref_works` 4,993, `ref_editions` 20,000, `isbn_index` 13,940 and the `works` projection 4,993 rows; the F2 switch's `USING NULL` therefore has real (reference-derived) context to respect, and its live application stays owner-gated. (2) Attribution corrected: the `books.embedding` switch was NOT delivered in the PR 2 migration series — it was deferred there and authored in **PR 5** as migration `20261111130700` (see §6, Step 2 and the PR 2/PR 5 rows, annotated likewise). |
| D4 | **"The database is empty."** The original plan's verified fact is narrow: live `books` count = 0 (P0). V4 review 2B caught the widening of that fact into "the database is empty". Re-checked live on 2026-11-10: the database is 11 MB with 3 migrations applied, and **all four tables — `stores`, `books`, `sales`, `reviews` — hold 0 rows**. No accounts exist remotely yet. | Facts are stated at verified scope throughout this plan. Step 2 is still a **live-DB schema migration** to be rehearsed, but it moves no data (§2, §9 risks). |
| D5 | **Review-aspect extraction in Act 1.** Original plan: `extract` job + `review_aspects` in Act 1. v2 §9.4: not in Act 1 — no real reviews exist, and synthetic rows must never feed insight features (§4.5 rule). | The `review_aspects` **table + counts view** are still created in Step 2 (cheap Act 3 substrate, as the original planned); the **extract job is deferred to Act 3**. |
| D6 | **Tracing.** Challenge synthesis: Langfuse ADOPT as disposable dual-write. v2 §10.12 leans ledger-only. | `ai_runs` (upgraded: `parent_run_id` + full input/output) is the only Act 1 system of record. Langfuse dual-write is an owner decision (§12), default **off**. |
| D7 | **Workflows as review successor.** Challenge synthesis: designated successor (`waitForEvent`). v2 §3.3: a pending review is a row, not a sleeping process. | v2 governs for Act 1: the review band is rows + assertions. Workflows are not adopted; revisit only if a genuinely multi-step waiting process appears. |

---

## 1. Verified figures (checked against official sources, 2026-11-10, unless dated)

**Open Library — dumps** (openlibrary.org/developers/dumps, read 2026-11-10):

| Item | Figure |
|---|---|
| Cadence | Monthly |
| Format | Tab-separated: `type · key · revision · last_modified · JSON` |
| Editions dump | ~9.2 GB gz |
| Works dump | ~2.9 GB gz |
| Authors dump | ~0.5 GB gz |
| All-types dump | ~12.4 GB gz (complete dump with revisions ~29.6 GB — not needed) |
| Wikidata dump (new) | ~700 MB — Wikidata records relevant to OL, currently authors only (the alias source for §3.7) |

**Open Library — API** (openlibrary.org/developers/api, read 2026-11-10):

| Item | Figure / rule |
|---|---|
| Default rate | **1 request/second** |
| Identified rate | **3 requests/second** — requires a `User-Agent` header naming the application + a contact email |
| Intended use | Human-time lookup. **Not a bulk backend** — bulk access is the dumps; OL asks apps to register their use-case and to cache responses |

**Open Library — Covers API** (openlibrary.org/dev/docs/api/covers, read 2026-11-10): access by
ISBN/OCLC/LCCN is rate-limited to **100 requests/IP per 5 minutes** (access by cover ID / OLID is
not under that limit); a missing cover returns a blank 1×1 image unless `?default=false` (then 404);
covers are for **display via hotlinked `covers.openlibrary.org` URLs — do not crawl, do not rehost**.

**Open Library — licence:** bibliographic data and user contributions are dedicated under
**CC0 1.0** (Creative Commons case study on Open Library; OL FAQ ownership answer). The nuance v2
insists on, kept: the Internet Archive asserts no *new* rights and third-party rights may attach to
some content — covers are the standing example (link, never rehost). Every snapshot's manifest
(§4.2) records source + dump date so a terms change is detectable at refresh time.

**Cloudflare Queues** (T4, verified 2026-11-09 against the official Workers pricing page; carried
from the original plan §1): Free = **10,000 operations/day** account-wide; one delivered message
< 64 KB = 3 ops (write+read+delete) → **≈3,333 delivered messages/day**; retries +1 read op each;
Free retention **24 h, non-configurable**. Act 1 volumes are ~1% of this (§5).

**Workers AI** (developers.cloudflare.com/workers-ai/platform/pricing/, page updated 2026-10-20,
read 2026-11-10): Free allocation **10,000 neurons/day**; `@cf/baai/bge-m3` = **1,075 neurons per
M input tokens**; `@cf/baai/bge-small-en-v1.5` = 1,841 neurons/M; `@cf/meta/llama-3.2-11b-vision-instruct`
= 4,410 neurons/M input tokens (the non-Jev vision candidate, §7.4); `@cf/google/gemma-4-26b-a4b-it`
= 9,091 in / 27,273 out neurons per M tokens (v2's in-band second-opinion costing checks out:
≈600 in + 150 out ≈ 9.5 neurons/call → ~1,000 calls/day inside the free allocation).

**Jev / TypeSafe** (from V4-REVIEW Pass 1B, verified against vendor docs 2026-11-10; the live test
itself was run in-session by Claude on generated test images, not on real photographs): **$0.042 per M input tokens, output free; there is
no free tier** (prepaid credit required). Image input on Choice/Score/Noul is real but
vendor-labelled *experimental* (opt-in header `TypeSafe-Danger-Zone-Images: true`). **Box requires
Jev 1.14** — 1.13 rejects it. The 2026-11-10 test: **39 of 42 on the first pass** (round 1,
each case asked once). Counting re-asks and re-runs it is 70 of 74, or 66 of 70 by the V4 review's
cut. Misses concentrated in Locate (16/19). A 1,200-pixel image cost about 3,800 input tokens per
copy. Rounds 2 and 3 named the image asset `i`, so every letter i in a question attached another
copy of the image; that script bug, not a platform limit, caused the nine context errors and
inflated the 151,000-token total ($0.0063). Scripts, images and raw answers are in
`research/jev-test-2026-11-10/`. Standard-plan data posture: no
training on customer input; zero-data-retention is enterprise-only; hosting is US.

**Carried platform facts** (from the original plan §0, verified 2026-11-09): schema = 3 migrations,
4 tables (`stores`, `books`, `sales`, `reviews`); `books.isbn varchar(20)` nullable,
`UNIQUE(store_id, isbn)`; `books.embedding extensions.vector(384)` HNSW; RLS on, 0 policies, app
connects as table owner. **Live `books` count = 0** (P0); the database as a whole is ~11 MB (v2 [F]).

---

## 2. Ground truth and starting posture

- Branch head `5d0e5eab`; P0–P3 parity surface (8 read + 6 write RPCs, PBKDF2 auth) is frozen —
  identity work must not change `AddBook` behaviour or the `(store_id, isbn)` upsert key (v2 §2.3
  Rule 1). Identity reads **derived** keys, never the stored ones.
- The catalog is unseeded remotely (`stores`, `books`, `sales` and `reviews` all hold 0 rows,
  re-checked 2026-11-10). All Act 1 verification therefore
  runs on scratch fixtures and the offline slice first; the live seed is an owner-run step (§10).
- Deploy blockers from earlier phases are unchanged by Act 1 and are **not** Act 1 content: owner
  credential rotation into Cloudflare secrets, first-deploy Durable-Object-class provisioning,
  Workers Paid declined. (V4 review B2 lesson: a plan must not claim a done-condition that
  owner-only provisioning silently gates — §10 lists every owner step up front instead.)
- Worker layout today has **no `ai/` module and no Workers AI binding** — both are Step 2/6
  deliverables, as in the original plan.
- **Route B does not deploy to production during Act 1, by the existing phase plan.** `wrangler.jsonc`
  still declares the Go and Python containers, which need the paid plan, and the original Act 1 plan
  assigns their removal to P5. *(Superseded as built: PR 5, #78, removed the container declarations
  — see the §12 item 12 annotation. The "no production deploy in Act 1" rule itself stands.)* Two further owner-only blockers stand beside it (credential rotation
  into secrets, first-deploy provisioning; V4 review B2). So every "staging" gate in §9 means the
  throwaway Worker used in P1–P3, with zero remote writes. §12 item 12 asks whether to change that.


---

## 3. The identity engine

Terminology (v2 §2, adopted verbatim): a **listing** is one store's offer (today's `books` row);
an **edition** is one published form (what an ISBN names); a **work** is the text across editions
and translations; the **reference catalogue** is our local Open Library copy; a **link** states
that a listing is a copy of an edition, and through it of a work; a **witness** is one source of
evidence about a link; an **assertion** is a person's decision that two things are, or are not,
the same.

**The routing rule (v2 §2.1): an ISBN decides which route an item takes and what it costs to
resolve. It never decides what the item is.** The with/without-ISBN split is kept — as a routing
rule, not an identity. The ISBN'd majority is never "classified" at all; it is joined.

### 3.1 The four populations and the three paths

"No ISBN" is three situations, and "has ISBN" hides a fourth (v2 §2.2):

| Population | Situation | Path |
|---|---|---|
| Has a valid ISBN | The majority | **Path A — lookup.** Canonical ISBN-13 (978-prefix + recomputed check digit — a ten-line function, *not* an identity problem) joins against the local ISBN index → edition → work. A local miss falls through to one identified OL API lookup (≤3 req/s), then to Path B with the ISBN kept as evidence. |
| Omitted | The book has an ISBN; the merchant didn't type it | **Assisted entry** (§3.5): at the add-book form, title+author candidates are shown while the merchant is still there; picking one recovers the ISBN and the item rejoins Path A. The merchant's answer is simultaneously the review and a labelled example. |
| Never had one | Pre-~1967–70 Western books; mainland Chinese books before 1987, which carry a 统一书号 (Unified Book Number) instead; zines/small-press/self-published | **Path B — evidence.** Other identifiers (LCCN, OCLC, 统一书号） are witnesses, not keys. |
| Unknown to the reference | Nothing in the reference matches | **Path C — residue.** Stays a singleton **local work**; re-tested at every reference refresh. |
| Lying ISBN | Checksum-valid ISBN naming a *different* book (mistyped into another valid number, publisher reuse) | Path A runs a cheap **agreement check** after the join (title/author vs the edition the ISBN names). Disagreement demotes the listing to Path B and flags it. v1's design had no guard for this row; this plan does. |

### 3.2 Path B — evidence, scoring, vetoes, thresholds

Candidate generation (**blocking**) per listing, against the reference slice and (for the residue)
against other unlinked listings: exact/canonical identifier pass · author-key + title-token pass ·
`pg_trgm` neighbours · embedding ANN neighbours over reference-work vectors (§6). Candidate recall
is a gated metric (§3.4) because a match never fetched can never be scored — the silent failure.

Each candidate pair is scored **Fellegi–Sunter-style**: per-field comparison bands converted to
log-odds weights, with the five soundness requirements from v2 §2.5:

1. **Weights are estimated without labels to start**: non-match agreement rates from random pairs,
   match rates by expectation–maximisation over candidate pairs (the classical fit; Splink is the
   reference implementation). Harvested labels (§3.4) choose thresholds and check calibration —
   they are not needed to begin.
2. **Rare values count for more**: term-frequency adjustment — agreement on 王伟 or "Complete
   Works" is weak; agreement on a rare title is strong.
3. **Correlated witnesses are not counted twice**: trigram similarity and embedding similarity of
   the same title are folded into one comparison taking the stronger band (or the final score is
   calibrated against the benchmark and thresholds set from *measured* precision, never from the
   nominal probability).
4. **Fit and serve with the same comparisons**: comparison bands are computed by the same SQL in
   fitting (laptop Postgres) and serving (Supabase), so fitted weights mean the same thing online.
5. **Vetoes are constraints on groups, not only pairs** (Path C): two groups containing a vetoed
   pair never merge; connected components of pairwise matches do not guarantee this, so grouping
   checks constraints explicitly. There are **two veto sets** — a language difference vetoes
   "same edition" and does not veto "same work".

**Witnesses** (v2 Rule 5 — every witness weighed, none decides alone): identifier agreement
(canonical ISBN, LCCN, OCLC, 统一书号） · the reference's own grouping · title similarity in bands ·
author agreement (alias-aware) · publication-year proximity · publisher · language · page count ·
embedding distance · Wikidata cross-script labels for authors and well-known works.

**Hard vetoes** (override any score): conflicting volume/part numbers · conflicting edition
statements · author conflict with no alias evidence · study-guide/companion markers （导读/解读/
summary/workbook) against the parent work · "same edition" across conflicting part numbers or
languages.

**Two thresholds, one human band:** above the upper threshold → auto-link; below the lower →
auto-reject (the pair is *kept*, §3.6); between → **proposed**, and waits in the review band.
The resting state below the band is exactly the owner's T5 decision: **singleton-by-default**.
A NULL-ISBN listing starts as a singleton local work and *graduates* when evidence — or the
owner's assertion — says so. T5 survives as the engine's prior; only its ISBN-key mechanism is
retired.

### 3.3 Editorial policy (defaults — owner's nod, §12; these become vetoes in code)

| Case | Same work? | Same edition? | Note |
|---|---|---|---|
| Translation | **Yes** | No | Goodreads and LibraryThing both combine translations (v2 [S]) |
| Abridgement vs unabridged | **No — separate sibling work**, linked by an explicit `abridgement_of` relation, flagged | No | Goodreads combines abridgements; LibraryThing separates them — the sites disagree (v2 [S]). Recommendation here is *separate*: an abridged text is a different reading experience, and price/rating comparison against the full text misleads — the same argument as volumes. This **differs from v2's default** (same work unless the reference separates them); flagged for the owner's nod precisely because it is his editorial call. Implementation: the sibling is a **variant under the same reference work id**, so Path A and snapshot refresh keep working. An abridgement with no marker in its metadata will still link to the parent; that is the known limit. |
| Annotated / critical / illustrated edition | Yes | No | |
| Study guide, summary, workbook, 导读/解读 companion | **No** | No | Hard veto against the parent work |
| Volumes of one multi-volume work （上/下， Vol. 1/2) | Yes | No | A `part` field is mandatory on the listing: a price for Vol. 1 is not comparable with a price for the set |
| Series members (book 1, book 2) | No | No | A series is a *relation* between works, not an identity |
| Box set / omnibus | Its own work | — | `contains` relations to members; deferred beyond Act 1 |

When unsure, follow how the reference catalogue models the case (v2 §2.8).

### 3.4 Benchmarks first — the ISBN'd half grades the ISBN-less half

No threshold is chosen and no witness added until a benchmark can say whether the change helped
(v2 Rule 6). The benchmark suite is built in Step 1, before engine code:

| Suite | Built from | Tests | Size |
|---|---|---|---|
| **B-mask** | Reference editions with the ISBN hidden | Path B end-to-end: candidate recall, auto-link precision | Thousands |
| **B-open** | B-mask with the true work *removed* from the reference | Declining to link when the answer is absent (the costliest error) | Thousands |
| **B-pairs** | Edition pairs inside one OL work (positives) vs different works by one author (hard negatives) — OL reports 6,438,282 works with ≥2 editions (v2 [A]) | The scorer on hard negatives; strata: volumes, translations, companions | Tens of thousands |
| **B-enzh** | Works with English + Chinese editions (958,112 OL works have ≥1 Chinese edition, v2 [A]); Wikidata labels in both scripts | The cross-language stratum | Hundreds–thousands |
| **B-shelf** | ~150 real books, hand-checked, incl. ISBN-less and pre-1987 Chinese items — the owner's own shelf entered as a store (§4.4) | Reality check on all of the above; the only hand-labelling in the plan | ~150 |

**Proposed gates** (v2 §2.4; owner's nod, §12):

| Measure | Gate |
|---|---|
| Candidate recall | ≥ 0.98 |
| Automatic-link precision | ≥ 0.99 observed on ≥1,000 automatic links (95% lower bound ≈ 0.98) |
| False-link rate when the answer is absent (B-open) | ≤ 1% |
| Share of Path B items left for a person | ≤ 10% |
| Recall | Reported, not gated (a missed link is visible and heals on confirmation) |
| Calibration | Plotted per model version |

The 0.99-on-1,000 precision gate applies to the large harvested suites (B-mask, B-pairs). B-shelf
(~150) and B-photo (~200) are too small to carry it and report with confidence intervals instead.

All measures also reported per stratum (language, era, multi-volume, translations, companions).
Known benchmark hazards, with countermeasures (v2 §2.4): masked books are younger/more-English/
metadata-richer than real ISBN-less books → weight the masked sample to the real profile and check
against B-shelf; the reference's own grouping contains duplicates only OL librarians may merge →
sample disagreements, and where a second opinion exists (LibraryThing ISBN→work, Wikidata
work→edition links) keep only positives both sources agree on; masking alone never tests the
absent-answer case → B-open exists for exactly that.

**Fallback written in advance:** if the precision gate cannot be met after two fitting rounds,
Path B ships **propose-only** (it ranks, a person confirms every link) and tuning stops. That is
still a better product than an ISBN key, and the decision is recorded with the numbers.

### 3.5 When resolution runs (v2 Rule 4 — resolve when it matters)

Path A always runs; it is a join. Path B runs in three situations only: (1) **at the add-book
form** — "is it one of these?" — the merchant's answer is the review *and* a labelled example;
(2) **when a listing is first viewed or sold**; (3) **a background sweep ordered by value**
(sales velocity, views, recency — §5). An ISBN-less listing nobody has looked at can stay a
singleton indefinitely. This is what keeps the review band at one person's scale: the owner is
the reviewer in Act 1 (§12).

### 3.6 What is stored, what is derived — receipts and negative lineage

Stored, as source of truth (new migration series, §9 Step 2):

- **Listings** — today's `books` rows, unchanged in shape; plus **listing facets**: canonical
  ISBN-13, normalised title key, author keys, part number, edition statement, format and companion
  markers, language. (The discriminating tokens are kept as fields, never normalised away.)
- **Reference tables** — `ref_works`, `ref_editions`, `ref_authors`, `ref_author_aliases`,
  `isbn_index` (canonical ISBN-13 → edition). Every row carries source, source key, snapshot id.
- **Evidence** — one row per listing↔candidate scored: comparison bands, weights applied, total,
  model version, outcome (auto-linked / proposed / rejected). **Rejected pairs are kept forever**
  — **negative lineage**: they are the threshold-tuning gold and the reason a rejected pair is
  never re-proposed unchanged.
- **Assertions** — a person's statement about two stable ids (same / not-same, at work or edition
  level), with who, when, reason. Assertions are constraints the derivation must respect,
  including vetoes between groups.
- **Model versions** — weights, thresholds, comparison definitions, and the benchmark results at
  fitting time.
- **Tasks** — the §5 work list, written in the same transaction as the listing it concerns.
- **`ai_runs`** — as the original plan, upgraded with `parent_run_id` and full input/output
  (D6: the only observability system of record).

Derived, rebuildable at any time:

- **Listing links** (`listing_links`: listing → edition → work, or → local work; status
  automatic/confirmed/proposed; derivation run id).
- **Local works** for the residue, grouped under assertion/veto constraints.
- **The display `works` projection** (§8): canonical fields, categories union, EN/ZH summaries,
  per-work rollups (offers, ratings) — computed through *current* membership at read time.

**Merge evidence receipts:** every change in derived membership (link, unlink, relink, group
merge/split) appends an `identity_events` row carrying its **evidence manifest**: the evidence
row ids, bands and weights, thresholds and model version in force, the actor (engine version or
the asserting person), and the prior state. A receipt proves *what evidence the decision rested
on* — it does not claim metaphysical truth (the PD-receipt lesson from the V4 proposals, kept at
its honest scope). Because sales and reviews stay attached to the listing they were written
against and roll up through the *current* link, **undoing a link instantly un-poisons a merged
review set** — reversibility is a property of the derivation, not a cleanup job.

### 3.7 English and Chinese (v2 §2.6 — first-class, not a stratum of leftovers)

- Normalise for comparison, keep the original for display: Unicode NFKC; traditional→simplified
  via OpenCC; 《》 and bracketed qualifiers parsed into facet fields, not discarded; a **pinyin key**
  for personal names （曹雪芹 ↔ "Cao Xueqin"); Wade–Giles forms ("Tsao Hsueh-chin") need alias data,
  not rules.
- **Wikidata earns its place here** — author names and famous-work titles across scripts (the new
  OL wikidata dump, ~700 MB, authors, is the harvest path). v1 dismissed Wikidata on ISBN counts;
  its value in this plan is aliases.
- Cross-language titles are translations, not transliterations （红楼梦 = *Dream of the Red
  Chamber* = *The Story of the Stone*): string similarity is useless; the evidence is author
  alias + multilingual embedding + the reference already holding both-language editions under one
  work + Wikidata labels. Expect this to be the hardest stratum; B-enzh reports it separately.
- `pg_trgm` on Chinese needs care: DB locale is `en_US.UTF-8`; a 3-character title yields ~4
  trigrams and simplified/traditional spellings share none — hence OpenCC *before* trigram
  indexing. One `show_trgm` probe settles behaviour once `pg_trgm` is enabled (available, not yet
  installed). PGroonga is the documented fallback if recall is poor.

### 3.8 Born-identified creations

Anything created *inside* the system is born identified: when a user creates a **shelf, bundle,
reading list, or derived entry** (e.g., a "same-text, three translations" comparison set), the
creation records its **derivation** — the exact listing/edition/work ids it was made from, by
whom, when — and that derivation *is* its identity statement, written in advance. Such objects
never enter Path B; their membership changes only by explicit edit, and each edit appends to the
same event log (§3.6), so a bundle's lineage is auditable exactly like a merge's. Only arrivals
from outside (merchant listings, imports) go through resolution. (This is the transferable core
of the v4 records insight — identity and derivation are one graph read in two directions — with
the records-specific content removed.)

---

## 4. Data — Open Library spine, built offline

### 4.1 The data rule (owner's nod, §12)

**Persist only from dumps and explicitly open data. Treat every API as a transient, attributed
lookup.** This one rule covers Google Books, bulk use of the OL API, and everything else. The
shipped `LookupBookByISBN` prefill is audited against it in Step 4 (§4.6).

### 4.2 The offline pipeline (owner's laptop; v2 §5.2)

Runs on the laptop, reproducible end to end; nothing in it touches the Worker or the 10 ms CPU cap:

1. Fetch the OL dumps (works 2.9 GB, authors 0.5 GB, editions 9.2 GB gz) + the wikidata dump
   (~700 MB). Record file name, date, size, checksum in the manifest.
2. Read the gzipped TSV+JSON with DuckDB; write compressed Parquet once. (Gzip reads are
   single-threaded — this first pass is the slow one; everything after reads Parquet.)
3. Build the full ISBN → edition → work map in Parquet. It stays on the laptop and feeds the
   benchmarks at full size.
4. Select the Postgres slice (§4.3).
5. Normalise, parse facets, validate against a schema; rejected rows go to a file with a reason.
6. Embed reference-work titles+authors with the production model (`bge-m3`, §6) through its REST
   endpoint — the same model id the Worker uses — storing model id + dimension with each vector.
7. Load into Supabase, one transaction per table, with a **manifest**: sources, checksums,
   selection queries, row counts, model ids. Every reference row carries the snapshot id.
8. Same inputs → same slice. A new dump = a new snapshot id; links re-derive against it (§9
   Step 10) with **zero assertions lost** — that property is a gate, not a hope.

Laptop cost, stated up front (V4 review MAJ-1 lesson — pipeline weight is never left implicit):
~13 GB of downloads, tens of GB of scratch, one long unattended first pass. The owner's disk and
an overnight window are an owner step (§10).

### 4.3 The slice — composition and the 500 MB arithmetic

Target **~5,000 works / ~20,000 editions** of full records (the top of the brief's 1–5k range),
plus a deliberately oversized ISBN index. Selection is adversarial by construction, not a random
sample: the canon (Gutenberg/Standard Ebooks overlap) · works with many editions · same-title
different-work collisions · translations (EN↔ZH weighted up: B-enzh needs hundreds of works with
Chinese editions) · reprint chains · the owner's shelf (B-shelf) · a stratum of NULL-ISBN and
pre-1987 Chinese items. The ISBN index is identifiers-only, so Path A can resolve ~1M ISBNs
without the database holding ~1M titles; full records grow on demand from single OL lookups.

Supabase Free budget = **500 MB**; the database is ~11 MB today. Estimates below are v2 §5.3's,
to be **replaced by measurements in Step 1** (the v2 discipline: estimates are placeholders, not
figures):

| Item | Basis | Estimate |
|---|---|---|
| ISBN index, ~1M ISBNs | 70–90 B/row incl. index | 70–90 MB |
| Full reference records: ~5k works + ~20k editions + authors/aliases, with trigram index | | 15–25 MB |
| Reference-work embeddings: 5,000 × bge-m3 1,024-dim at half precision (`halfvec`), + HNSW | ~2 KB/vector, as much again for the index | 20–25 MB |
| Listing embeddings (seed-scale listings, §6) | ~2 KB/vector + index | 10–15 MB |
| Evidence + assertions + events + tasks (+ negative lineage growth) | | 10–20 MB |
| `ai_runs` with full input/output | ~4 KB/run | ~20 MB per 5,000 runs — **retention rule required** (payloads pruned after 90 days; aggregates kept) |
| Born-identified creations + lineage edges | | < 5 MB |
| Marketplace tables at seed scale | | Negligible |
| **Total** | | **≈ 150–200 MB of 500 MB (~2.5× headroom)** |

Two standing warnings (v2 §5.3): embed **works**, not editions — editions are told apart by
structured fields, and embedding every edition would not fit; `pgvector 0.8.2` (already installed)
supports half-precision vectors.

### 4.4 Stores, listings, and the one real store

The reference catalogue is not the storefront catalog: listings arrive as (a) **synthetic
fixtures** — flagged `is_synthetic` in-DB and disclosed in the UI as demo data, never presented
as real social proof (the labelling rule, owner's nod §12) — exercising mechanics across the
slice's works (multiple stores per work, price/stock spread, a sales ledger history); and (b) the
**owner's own shelf, entered as one real store** — real listings, real missing ISBNs, doubling as
B-shelf. **No analytic or insight feature is built on synthetic rows** (v2 §5.6): fixtures
exercise mechanics; they do not support findings. Act 2's eval inherits this rule.

### 4.5 Categories, covers, summaries — what persists, from where

- **Categories persist — from Open Library subjects** (CC0), via the reference slice and single
  lookups. This replaces the original plan's Google-Books-categories flow, which §5(e) forbids
  warehousing. `books.categories` per listing; `works.categories` = union across member listings
  (derived). The seed script's `GENRE_PSYCHOLOGY` bug class (original codebase-map §8.10) is
  handled by enum validation at facet-parse time → mismatch flags the listing, never propagates.
- **Covers are linked, never stored**: `covers.openlibrary.org` URLs by OLID/cover id (the
  un-rate-limited key path, §1), with `?default=false` semantics so the 1×1 blank-cover trap is a
  catchable 404.
- **Bilingual work summaries** (original plan §4 step 4, kept): generated by the batch LLM from
  canonical OL metadata, prompt-registry-versioned, logged in `ai_runs`, stored on the works
  projection. Source metadata is CC0; the summary is our own text — no §5(e) exposure.

### 4.6 Google Books — demoted, and the shipped prefill audited

Google Books is the **third fallback at the add-book form only**: local ISBN index → OL API →
live Google Books lookup, shown to the merchant **with attribution, used to prefill the form,
never stored** (Google APIs Terms §5(e): no databases or permanent copies of API content; caching
only as response headers allow). The already-shipped `LookupBookByISBN` prefill currently lets a
Google-supplied **description and cover link be persisted by `AddBook`** (v2 §5.5 [F]). Under the
data rule, Step 4 changes the prefill source order to OL-first and stops persisting those two
fields from Google. The fix lives in the add-book form, which shows Google's description and cover
but does not submit them: `AddBook` cannot know where a field came from and must stay at P3 parity.
This is a behaviour change to a shipped surface — it is therefore an explicit
owner decision (§12), not a silent fix.

**Annotation (2026-11-16, PR #67 fix round — the D3-16 reading, confirmed on review):**
the RPC-layer marking IS the intended P3 reading of this section. This branch's SPA has
no add-book form component (the frontend ships a customer grid plus an unused public
merchant client), so there is no form in which the fix could literally live; what §4.6
requires — the prefill stops treating Google as the source, and Google content is never
persisted — is enforced where the data flows: `LookupBookByISBN` orders local index →
Open Library → Google and marks Google's description/cover with the additive proto
fields `description_transient` / `cover_transient` (+ `source` / `attribution`), which
is the contract any future form must honour. `AddBook` stays at P3 parity precisely
because it cannot know a field's provenance — the plan's own reasoning above. The §9
Step 4 criterion ("a listing added with a Google-only ISBN shows attribution and stores
no Google content") is therefore observable at the RPC layer, and should be read that
way; it does not assert a form behaviour nobody can observe.

---

## 5. Orchestration — Postgres is the backlog; the Queue is a trigger; the sweep reconciles

Where each kind of work runs (v2 §3.1, adopted): **the laptop** for everything heavy and offline
(dump filtering, weight fitting, benchmarks, bulk embedding); **Postgres** for everything
set-based (candidate fetch, scoring with fitted weights, link derivation, residue grouping,
rollups — and the task list itself); **the Worker** for the request path and thin I/O on a cron
tick (a few OL lookups, one batched embedding call — waiting on network/DB does not count against
the 10 ms CPU cap); **the browser** for the add-book "is it one of these?" and the review screen.
No orchestrator switch buys CPU on Workers Free; the placement *is* the design.

**The task table is the queue of record** (v2 §3.2): a task row is written in the same transaction
as the listing it concerns, so a task can be neither lost nor duplicated — a guarantee no external
queue can give across two systems. Workers claim rows with `FOR UPDATE SKIP LOCKED`;
`locked_until` is the visibility timeout; `attempts` + backoff are retries; terminal `failed`
with the error text is the dead-letter list; a **priority column** is how "resolve the fast
sellers first" is said — honestly, as data, not as a fictitious priority lane. (`pgmq` exists on
the project but is FIFO without priorities; a plain table fits this workload better.)

**Revised after review (D2): the Queue described below is not built in Act 1.** The task table and
the cron sweep carry every job, and request-path jobs are picked up by the next sweep tick. The
paragraph that follows is kept as the design for adding the Queue later, if measured wake-up delay
ever justifies it.

**The T4 trio, as originally reconciled:** the Cloudflare Queue (`smart-bookstore-jobs` + DLQ, per the
original plan §3 envelope and consumer semantics — idempotent consumers, ack only after DB commit,
poison shapes acked to `ai_runs` as errors) is retained **only as wake-up transport** for online
jobs that originate in the request path (re-embed on write, second-opinion calls, single-lookup
enrichment). It is never the backlog: job state lives in the task table and status columns, and
the **cron sweep** (one Workers cron trigger; `pg_cron` for pure-SQL steps) reconciles — it
re-derives any job whose status column says the work is undone, which is also what makes the
Queue's 24 h Free retention a non-event, and what produces the regular DB activity that keeps a
Free Supabase project from pausing. Volume check against T4: seed-scale online jobs are tens/day;
the backfill wave is Postgres-internal and never enters the Queue at all. If the owner later
adopts v2 §3.3 wholesale and deletes the Queue, every job degrades to sweep-claimed task rows with
no semantic change — that exit is designed in, and the disagreement is on the record (§0 D2).

**Sales-velocity ordering** lives where it can be true: the sweep's `ORDER BY` over the priority
column (trailing-90-day ledger quantity, `total_sold` as proxy), not in any queue.

## 6. Embeddings — bge-m3, provenance, and the cost of the switch

- **Model: `@cf/baai/bge-m3`** (multilingual, 1,024-dim, 1,075 neurons/M input tokens — §1). It is
  the only embedding choice consistent with the EN/ZH requirement (D3). Model id lives in
  configuration, never in code paths (Workers AI retires models on short notice — v2 [F]: the
  2026-11-05 notice withdraws 24 models on 2026-11-20; `bge-m3` is not on that list, and it has
  open weights as a last-resort exit).
- **Migration consequence:** `books.embedding` `vector(384)` → `vector(1024)`; provenance columns
  from the original plan §2.2 carry over (`embedding_model`, `embedding_recipe`, `embedding_text_hash`,
  `embedded_at`) — the hash is what makes re-embed-on-write honest (re-embed only when the recipe
  text changed) and turns embedding drift into a queryable report. Reference-work vectors live in
  the reference tables as `halfvec(1024)` (§4.3). **As built (PR 5 fix-round annotation):** this
  F2 switch was authored in PR 5 (migration `20261111130700_p4_pr5_embedding_switch.sql`), not in
  Step 2/PR 2 as the original sequencing implied — PR 2 deferred it because the Python ai-service
  still owned the 384-dim contract.
- **What gets embedded:** reference works (title+author+subjects, offline, §4.2 step 6) for the
  ANN witness; listings (recipe: title + author + genre + categories + description) on write, for
  Act 2's search continuity. Editions are *not* embedded (§4.3 warning).
- **Neuron arithmetic:** 5,000 work strings × ~200 tokens ≈ 1M tokens ≈ **~1,075 neurons ≈ 11% of
  one day's free allocation**. Steady-state listing re-embeds are noise. The full-catalog
  re-embed on a future model change is a laptop/REST batch job, sized before it runs, and its
  cost is read back from `ai_runs` — measured, not assumed (original plan §9 discipline).

## 7. Jev — books-shaped, behind a benchmark gate, with a real fallback

Jev is **owner-provisioned**: prepaid TypeSafe credit loaded by the owner, the API key entered by
the owner as a Worker secret (dashboard only — §10). There is no free tier (§1), so every Jev
call in Act 1 is either inside the benchmark or on the listing path, logged in `ai_runs` with its
token count. The vendor labels image support *experimental*; the plan treats Jev as a measured
component, never a load-bearing assumption. **Version is pinned: Jev ≥ 1.14** (Box requires it —
V4 review 1B; the version condition is stated here because v4's silence on it was a finding).

### 7.1 The gold set comes first, and its scoring is defined before anything runs

The V4 lessons, applied as rules: (a) a gate is meaningless if the gold set is too small for its
threshold — MAJ-4's ≥0.99-on-≥1,000 gate was unreachable at n≈100 — so each flow's gold set is
sized to its gate *before* the gate is set; (b) "partial" hits and overlap thresholds are defined
in writing before scoring (the 16/19 Locate row was not reproducible without them); (c) scores
are **first-attempt** (39 of 42 on the first pass of the 2026-11-10 test, not the 70 of 74 after re-asks and re-runs); (d) gold is built from ground
truth (physical books, reference records), never by the heuristic it must judge (MAJ-3).

**B-photo** (new suite, Step 9): ~200 copyright-page photographs of real books (owner's shelf +
seed canon), each with hand-verified field truth: ISBN, publisher, year, edition statement,
printing line. Field-level exactness is the score; any Locate/Box use carries a pre-registered
IoU threshold. Strata: EN pages, ZH pages （版权页）, sideways/poor-light photos (the owner's
test conditions), pages with no ISBN (pre-ISBN and 统一书号 items).

**A free grader for the ISBN field:** a misread ISBN almost always fails its check digit, so any
photograph containing an ISBN scores its own reading. This lets the ISBN-reading row of B-photo
grow to thousands of cases with no hand labels. Hand-verified truth is still required for
publisher, year, edition statement and printing line.

### 7.2 The three flows

**(a) Copyright-page photo → edition identification — the flagship.** A merchant (or the owner)
photographs the one page that carries ISBN, edition and printing. Jev Choice/Score over the
candidate editions (generated by the §3.2 blocking from whatever the photo yields) reads the
page against them: the photo *becomes* the listing — facets filled, edition linked, listing
created — with the merchant confirming, never silently. This is the books-native form of
"a photo can be the listing": shelf-spine scanning for books is a commodity (V4 review 1C), but
copyright-page reading is not established as novel either: at least one app's store listing claims
edition identification from a photographed page (accuracy unverified; one search, 2026-11-10). What
this plan can own is narrower and checkable: measured accuracy on B-photo, printing-level detail,
and the EN/ZH stratum.

**(b) The self-questioning shortlist.** When candidates remain split after scoring, the candidate
set generates its own **discriminating question** — the single field whose answer best splits the
remaining editions (boxed logo? printing line digit? publisher city?) — and Jev is asked exactly
that, or the merchant is. (Transferred from the V4 proposals' #1 KEEP, re-shaped for editions.
It attacks the precise point where photo-cataloguing products punt to manual inspection.)

**(c) EN/ZH cross-lingual matching as a first-class test row.** Title-page/spine photos of Chinese
editions matched against EN/ZH candidate works — a stratum the 2026-11-10 test went 5-for-5 on as text and read correctly on
clean images, now measured properly inside B-photo/B-enzh conditions (sideways shelves included),
reported separately, never averaged away into the headline number.

### 7.3 The call budget is a design constraint, not a surprise

Per-candidate Jev questions collide with the Worker's **50 outbound subrequests per invocation**
at unmeasured candidate counts (V4 review MAJ-6). Therefore: candidate sets are capped before
any Jev call (blocking + cheap witnesses first — Jev sees the shortlist, not the catalogue);
questions are batched per candidate set; candidate counts are *measured* in Step 9's first week;
and if the cap still binds, orchestration moves client-side (the browser sequences the calls).
Jev's known weakness is Locate (16/19 in the 2026-11-10 test) — so no flow may depend on raw Locate
alone; flows use Choice/Score over candidate crops, with Box (≥1.14) only where its gold-set
numbers earn it.

**Image cost and asset naming (corrected 2026-11-10).** A 1,200-pixel image placed once in the
state cost about 3,800 input tokens for the whole request, with up to eight questions asked of it,
against a 64,000-token request limit. An earlier note here blamed a context limit; the real cause
was a test-script bug. Jev treats an asset's key as a reference wherever that string appears, so an
asset named `i` was attached again for every letter i in the question text. **Asset keys must be
long unique strings** (the vendor recommends a UUID per image), and each image goes in the state
once. Rules carried from the test: point at things by what is printed on them, never by position
or colour; pair every "which" or "where" with a yes/no "is it there at all"; probe with near-misses
(a number one digit off) before trusting a yes; crop before locating small targets; and do not use
the returned confidence as a gate.

### 7.4 The fallback is real, in the plan, and measured on the same gold set

If Jev fails its gate, is withdrawn, or the credit runs out, Act 1 still ships: **typed entry +
assisted entry (§3.5) is the baseline flow** — it exists from Step 6, before Jev appears at all —
and **Workers AI vision** (`@cf/meta/llama-3.2-11b-vision-instruct`, 4,410 neurons/M input tokens,
§1) is benchmarked on the *identical* B-photo set in Step 9, so the keep/replace decision is a
number, not a preference (the pre-registered rule: Jev ships per-flow only where its first-attempt
score beats the fallback's by the margin set at Step 9's start; otherwise the fallback ships and
Jev remains a spike). V4 review MAJ-7's standard — a fallback that appears in no milestone is
hollow — is met by construction: the fallback is Steps 4–6, Jev is Step 9.

### 7.5 Photo handling, specified end-to-end (V4 review MAJ-5's checklist)

Upload path (presigned direct-to-storage or Worker route within the 100 MB body cap — photos are
small; Worker route suffices, HEIC→JPEG conversion client-side before upload, with location metadata stripped and the rotation
baked into the pixels, because Jev ignores orientation tags), resize before any
model call, retention posture is an **owner decision** (§10): originals stored (they are B-photo
gold and re-runnable evidence) or deleted after facet extraction (TypeSafe's standard plan has no
zero-data-retention; US hosting). The default in code is *store the photo with the listing it
created*, because a photo that created a listing is part of that listing's evidence receipt
(§3.6) — the owner may override to delete-after-extract at the cost of re-runnability.

## 8. Work pages and born-identified surfaces

**Contract:** `GetWork` joins `CustomerService` in `proto/bookstore.proto` (original plan
§7, kept): request by `book_id` (the frontend only ever holds listing ids) or by projection work
id; the Worker resolves through `listing_links` to the current work. Response: canonical fields,
categories, EN/ZH summaries, `offers[]` (listing id, store, price, stock, per-listing rating,
`total_sold`), merged `reviews[]` across member listings with **store attribution**, and aggregates
with **exact denominators** (review count, mean rating, price spread). Additive proto change →
both gens regenerated with the pinned protoc-gen-es and byte-checked (P1/P3 pattern). Go-side
disposition: Worker-only with the divergence written in DEPLOY.md (the identity layer is
Worker-native per v2 §10.11's lean — freeze Go parity at the P3 surface; §12 asks the owner to
confirm).

**Two-axis trust** (original plan §7, kept): the work's aggregated rating is displayed separately
from each offer's seller signals. The schema conflated them; the page un-conflates them.

**Reviews roll up through current membership** — and Step 7's gate includes the reversibility
demonstration: split a work on fixtures and watch the merged review set un-merge with correct
denominators, instantly. **Edition-scoped receipts**: a review names the edition it was written
about (via its listing's link at read time), so "great translation" and "bad printing" are
distinguishable on the same work page — the verified-reader evidence layer, citation-or-silence.

**Born-identified surfaces:** shelves/bundles/derived entries (§3.8) render as first-class pages
whose header *is* the derivation ("built from these 3 editions of this work, by the owner, on
this date") — lineage displayed, not hidden in a table.

**Deliberately not in Act 1** (as the original plan): work-level dedup of the catalog grid and of
search results (Act 2, measured by its golden set); aspect-digest display (Act 3); also-bought
(Act 3). `GetAvailableBooks` stays listing-shaped; only click targets change.

Frontend touches mirror the original plan §7 table: new `WorkPage.tsx` (+ CSS), `App.tsx`
view-state (no router), `BookCard.tsx` click-through, `client.ts` work call, regenerated gen —
plus the add-book form's candidate panel (§3.5) and the review screen (§3.5/Step 6), both
plain components in the same SPA.

---

## 9. Build sequence — shelf-first, every step gated

Sequencing follows the V4 builder's verdict (MAJ-8): the visible, lawful payoff comes early; the
heavy engine is fed by real data and real benchmarks, not preceded by platform ceremony. Decisions
are Step 0 *inputs*, never a milestone's content (B1 lesson). Sizes: S = a few sessions, M =
several, L = many. The earlier estimate of **≈ 8–12 focused days** looks optimistic on review: Steps 1 and 5 are each
multi-day on their own. Treat it as a floor and let the cut order below protect the schedule (Step 5 is the swing factor;
propose-only fallback caps it).

| Step | Work | Verification gate |
|---|---|---|
| **0. Decisions & pre-flight** (S) | Owner answers §12 (or explicitly defers items — deferral is an answer). Sync checkout to `5d0e5eab`; re-run the P3 baseline (vitest 123/123, typecheck, build). Provisioning checklist (§10) confirmed item by item. | Baseline green recorded; every §12 item answered or deferred in writing; any drift from `5d0e5eab` understood before new work starts. |
| **1. Offline catalogue + benchmarks** (M) | §4.2 pipeline through slice selection; manifest written; **B-mask, B-open, B-pairs, B-enzh built**; two baselines measured (exact-ISBN-only; naive trigram title match); §4.3 estimates replaced by measurements. | One-page benchmark report with baseline numbers exists; measured slice footprint projects ≤ ~250 MB loaded; manifest reproduces the slice byte-for-byte on a re-run. |
| **2. Thin platform + schema** (S–M) | New migration series: reference tables + `isbn_index`; listing facets; evidence; assertions; `identity_events`; `listing_links` + local works; tasks table + status columns; `works` display projection; `books.categories`; embedding provenance + `vector(1024)` switch (D3 — **as built: the `books.embedding` switch was deferred out of this step and landed in PR 5 as F2, migration `20261111130700`**); `ai_runs` upgrade (D6); `prompts` registry + `review_aspects` table/view (job deferred, D5); `is_synthetic` flags. Worker: `ai/` module skeleton (embeddings via bge-m3, `runs.ts`, prompt loader), `AI` binding; container declarations removed from `wrangler.jsonc` only if §12 item 12 pulls that forward from P5. | Migrations apply cleanly to a scratch Postgres **and** rehearse against a copy of the live (~11 MB) DB (D4: priced as a live migration); fixtures load (same ISBN at 2 stores, hyphen/case variants, NULL-ISBN, lying ISBN, sold + unsold); P3 suite still 123/123; 384-dim assertion replaced by a 1024-dim one that fails loud. |
| **3. Seed load** (S, owner-run) | Owner loads the slice into Supabase (§10); synthetic listings fixtures generated against slice works, flagged `is_synthetic`; owner's shelf entered as the one real store (owner, optional-but-recommended — it is B-shelf). | Row counts match the manifest exactly; snapshot id recorded on every reference row; spot Path A joins resolve by hand-checked examples; UI discloses synthetic rows. |
| **4. Path A live + data-rule fix + first work page** (S–M) | Canonical ISBN-13 derived key; linking on write in `AddBook` (join only — stored ISBN and upsert key untouched); lying-ISBN agreement guard; single-lookup fallback (identified UA, ≤3 req/s, cached); **Google Books prefill fix per §4.6** (OL-first; Google fields transient, description/cover shown but not submitted by the form). **A minimal work page ships here**: `GetWork` and `WorkPage` over lookup-only links, so the first visible result comes before the heavy Step 5. | Every ISBN'd seed listing resolves by join; planted lying-ISBN fixtures are demoted + flagged, none auto-linked; no P3 parity case changes; a listing added with a Google-only ISBN shows attribution and stores no Google content; a multi-store fixture work renders on the minimal work page. |
| **5. Path B offline** (M–L) | Facet parser (rules first); comparison bands in SQL (one implementation, laptop + serving); EM weight fitting; term-frequency adjustment; veto sets at both levels; thresholds from measured precision; calibration plot; optional in-band LLM second opinion (measured on band pairs only; never overrides a veto; never a weighted witness — v2 §2.9). | §3.4 gates met on B-mask/B-open/B-pairs (recall reported per stratum) — **or** the propose-only decision is recorded with the numbers, per §3.4's pre-written fallback. Two fitting rounds maximum before that decision is forced (§11). |
| **6. Path B online + the review band** (M) | Task table + claim loop; cron sweep reconciler; assisted entry in the add-book form (candidate panel; recovers omitted ISBNs); the review screen (evidence bands shown per proposal — the Reading-Desk principle: the human reads evidence, the model never silently decides in the band); assertions written from both surfaces; re-derivation job. | An ISBN-less listing added through the UI gets ranked candidates in one round trip; a confirmed link survives a full re-derivation; a "not the same" assertion suppresses the same proposal afterwards; sweep re-derives a deliberately orphaned task. |
| **7. Work pages, completed** (M) | Extends Step 4's minimal page: `GetWork` over full derived membership; `WorkPage` + App/BookCard wiring; two-axis trust display; merged verified reviews with exact denominators + edition attribution; born-identified shelf/bundle pages with derivation headers (§8). | Fixture test: multi-store work, merged reviews ordered, aggregates exact; **reversibility demo**: split a fixture work → review set un-merges with correct denominators; staging click-through grid → work page → buy from a non-first offer; frontend build green, zero `localhost` strings. |
| **8. EN/ZH stratum** (M) | OpenCC normalisation before trigram indexing; pinyin author keys; Wikidata alias harvest (from the OL wikidata dump) into `ref_author_aliases`; bge-m3 ANN witness live for ZH; 统一书号 handled as a witness identifier; B-enzh + B-shelf executed and reported. | B-enzh reported separately with its own numbers (no averaging into the EN headline); B-shelf (~150 hand-checked) reported; pre-1987 Chinese items resolve or rest as local works *by decision*, none force-linked; if the ZH stratum only meets propose-only, that is the recorded outcome, not a failure to hide. |
| **9. Jev photo flows** (M) | B-photo gold set built and scoring rules registered (§7.1) **before** any Jev call is scored; Jev pinned ≥1.14; flows (a) copyright-page → edition, (b) self-questioning shortlist, (c) EN/ZH photo rows; candidate caps + batching per §7.3 (candidate counts measured in week 1); Workers AI vision fallback benchmarked on the identical set; photo pipeline per §7.5. | Per-flow keep/replace decision taken by the pre-registered rule (§7.4) on first-attempt scores; every Jev call in `ai_runs` with token counts (total Act 1 Jev spend reported in §9 Step 10's closeout); fallback path demonstrably ships a listing end-to-end with Jev disabled. |
| **10. Residue, refresh, closeout** (S–M) | Path C grouping under constraint checks (§3.2 rule 5); snapshot refresh drill (newer OL dump → re-derive all links); DEPLOY.md Act 1 section (migration order, owner steps, measured numbers: queue ops, neurons and Jev spend from `ai_runs`, final benchmark table); README interim note (full dynamic-UML + GIF treatment lands at P5 per the docs standard). | Refresh drill: **zero assertions lost**, every link re-derived, diff report reviewed; docs-vs-code pass: every command in the new DEPLOY.md section executed or marked owner-dashboard. |

**Annotation (2026-11-16, PR #67 fix round) on Step 4's §4.6 criterion:** "a listing added
with a Google-only ISBN shows attribution and stores no Google content" is read at the
RPC layer, per the dated annotation at §4.6 (decision D3-16, confirmed on review): the
SPA has no add-book form, so the transient-marking contract on `LookupBookByISBN` is the
observable form of the criterion for P3/PR 3.

**Status annotation (2026-11-25):** Steps 0–8 are built (PRs 1–7). Step 8's gate is met for
B-enzh only — B-shelf waits on owner data (§16.2). The staging click-through parts of the gates for
Steps 4, 6 and 7 were verified locally, never on staging: the staging Worker still runs a
container-era deployment (§16.4 item 2). Steps 9–10 remain; §16.3 splits them into work packages.

Cut order if time runs short (v2 §9.2's discipline): Step 9's flow (b), then (c) as a *shipped*
flow (its test row still runs), then Step 10's Path C automation (residue rests as singletons).
**Never cut Step 1** — every later choice needs its numbers.

## 10. Owner-only steps — front-loaded, complete list

Nothing below can be done by the implementer; per the frontload lesson, all of it is visible
*before* the nod, not discovered mid-build:

1. **Answer §12** (Step 0 gate). Deferrals in writing are acceptable answers.
2. **Apply the migrations** in the Supabase dashboard, one file at a time, in order (the bamazon
   console lesson) — Step 2's output, applied at Step 3.
3. **Run the seed load** with Supabase direct-connection credentials, entered by the owner on his
   own machine/dashboard only (never via chat) — Step 3.
4. **Laptop resources for Step 1**: ~13 GB of dump downloads, tens of GB of scratch, one
   unattended multi-hour first pass.
5. **TypeSafe provisioning**: load prepaid credit on his own account; enter the API key as the
   Worker secret `TYPESAFE_API_KEY` in the Cloudflare dashboard — before Step 9.
6. **B-shelf labour**: the ~150-book hand-check and his own shelf entered as a store (Steps 1/3/8).
   This is the only hand-labelling in the plan, and it is his because he is the reviewer (§3.5).
7. **Photo retention posture** (§7.5): store originals with listings (default) or delete after
   extraction — decided before Step 9.
8. **Carried deploy items** (unchanged by Act 1, listed so they are never mistaken for Act 1
   blockers or Act 1 content): credential rotation into Cloudflare secrets; first-deploy
   Durable-Object-class provisioning confirmations; `GOOGLE_BOOKS_API_KEY` if the transient
   fallback should be keyed.
9. **PR #51 disposition and the superseding PR's merge** — his hand, as before (§12 carries the
   recommendation).

**Status annotation (2026-11-25):** item 1 is partly answered (decisions 6, 8, 10, 12 are on the
record; the rest default as recommended); items 2–3 are partly done: the reference slice is live
(2026-11-21), but migrations `130600`–`130800` are not applied and the store-side seed is not
loaded; item 4 is done; items 5–7 are open; item 8 is open in part: credential rotation is still
parked (the PR 6 log parks "Supabase DB password rotation") and `GOOGLE_BOOKS_API_KEY` remains unset (it is read by the Go backend and by the Worker's merchant service — `worker/src/external/google-books.ts` sends it as `X-goog-api-key` — but it is unset in both deployments: the Go backend has not been deployed since PR 5, and the live Worker lists no secrets, checked read-only 2026-11-25),
while first-deploy Durable-Object provisioning is superseded, since no DO class remains and the
`wrangler.jsonc` tombstones retire the container namespaces on the next production deploy; item 9
is done (PR #51 closed unmerged 2026-11-15).
The complete list of open owner inputs, with what each one unblocks, is §16.2. It has **eight**
entries, not only PR 8's four.

## 11. Risks and stop conditions

| Risk | Signal | Pre-committed response |
|---|---|---|
| The engine eats the schedule | §3.4 precision gate unmet after **two** fitting rounds | Ship propose-only (§3.4); stop tuning. Do not start a third round without a new witness and the owner's say-so. |
| Reference noise corrupts the benchmark | Many "false merges" turn out to be OL duplicates | Keep only positives a second source agrees on; report the OL duplicate rate as a finding, not an embarrassment. |
| Masked books ≠ real ISBN-less books | B-shelf results far below B-mask | Reweight the masked sample to the real profile; grow B-shelf; report both numbers. |
| OL is thin on Chinese | < half of B-shelf's Chinese titles found in the reference | Wikidata aliases + hand-curated core; accept local works; the stratum ships propose-only if that is what the numbers say. |
| The 500 MB cap | Step 1 measurements project > ~250 MB loaded | Shrink the ISBN index; confirm halfvec everywhere; enforce the `ai_runs` retention rule; drop listing embeddings before touching the reference slice. |
| Supabase Free pauses the project | A week of low activity | The cron sweep's regular activity is the mitigation; dashboard check is in the Step 10 runbook. |
| Embedding model withdrawn | Deprecation notice (precedent: 24 models, 2026-11-20) | Model id is config; provenance is per-vector; re-embed is a sized batch job (§6). `bge-m3` has open weights as the final exit. |
| Jev changes or vanishes | Vendor's own "experimental" label; prepaid, no free tier | §7.4: the fallback is Steps 4–6 and ships regardless; Jev is gated per flow, never load-bearing. |
| Terms change (OL / Google) | New snapshot or terms update | Dumps-only rule (§4.1); terms re-read at each snapshot refresh; manifest records dates. |
| Candidate counts explode | Step 9 week-1 measurement ≫ shortlist caps | Client-orchestrated calls (§7.3); Jev restricted to flow (a) until counts are understood. |
| Scope drifts back to storefront features | New RPCs unrelated to identity appear in a step | §13 non-goals are enforced at the step gates; a storefront idea goes to the Act 2/3 list, not into Act 1. |
| **Global stop-and-rethink** | B-open's absent-answer false-link rate cannot be brought ≤1% by any threshold that keeps auto-link useful, **or** the OL slice cannot be built inside the 500 MB budget at any useful size | Act 1 reverts to Path A + assisted entry + propose-only as its final shape (still a shipped improvement over the ISBN key), and the direction returns to the owner with the benchmark report as the evidence. |

## 12. Decisions for the owner's nod (recommendations stated; silence is not consent)

Already decided, recorded so they are not re-litigated: direction = books (2026-11-10); T5
singleton-by-default (2026-11-09, survives as the engine's prior, §3.2); PBKDF2 iterations stay
10,000 on Free; Workers Paid stays declined.

1. **Editorial table (§3.3)** — accept as written, including the flagged abridgement default
   (*separate sibling work*, against v2's default) and translations = same work.
2. **Benchmark gates (§3.4)** — accept the proposed numbers, or set his own. The propose-only
   fallback triggers on these numbers, so they are policy, not tuning.
3. **The data rule (§4.1) and the Google prefill fix (§4.6)** — adopt dumps-only persistence;
   OL-first prefill; Google description/cover stop being persisted.
4. **Synthetic-data rule (§4.4)** — `is_synthetic` + UI disclosure; no insight features on
   synthetic rows.
5. **EN/ZH in Act 1** — in, as Step 8 (recommended; it is this project's native niche), or
   English-first with Step 8 deferred.
6. **LLM second opinion inside the band (§3.2/Step 5)** — allowed, measured, veto-bound
   (recommended), or out of bounds under the bamazon-judge rule. The design works without it.
7. **Langfuse dual-write (D6)** — ledger-only (recommended default), or dual-write with
   prompts/outputs egressing to Langfuse Cloud Hobby while `ai_runs` stays authoritative.
8. **Go parity freeze** — freeze the Go backend at the P3 surface; identity is Worker-only and
   `GetWork`'s divergence is documented (recommended), or port `GetWork` to Go as well.
9. **Photo retention (§7.5)** — store-with-listing (recommended default) or delete-after-extract.
10. **PR #51** — close unmerged and let the Route B branch be the vehicle (v2's lean; nothing is
    lost — the branch contains #51's commits), or merge #51 first for the migrations on `main`.
11. **Review-band staffing** — the owner himself in Act 1 (the plan's assumption). If that stops
    being true, the band's thresholds, not its existence, are what change.
12. **Containers and the real deployment (added on review, revised after reading the original
    Act 1 plan)** — keep the existing phase plan: P5 removes the containers, and every Act 1 gate
    runs on the throwaway staging Worker (default, since that is what `P4-ACT1-PLAN.md` §0 already
    says). The alternative is to pull container removal forward into Step 2. That alone would not
    make production deployable: credential rotation and first-deploy provisioning are still the
    owner's, and `/api/ai/*` would answer "not available" until Act 2 ports search.

    **Resolved 2026-11-11 (kickoff): keep the phase plan.** Act 1 does not deploy to
    production; every Act 1 gate runs on the throwaway staging Worker with zero remote
    writes; the container declarations come out in P5, as the original Act 1 plan already
    assigned. (This supersedes the remove-in-Step-2 lean recorded the previous evening —
    the owner's re-read of `P4-ACT1-PLAN.md` §0 governs.)

    **Revised as built (PR 5, #78, merged 2026-11-24):** the container declarations came out in
    PR 5 (§15 PR 5 row; `DEPLOY.md` status note), so `/api/*` answers 501 until Act 2. Act 1 still
    does not deploy to production. Consequence, verified 2026-11-25: the staging Worker
    `smart-bookstore.paulxu155.workers.dev` still serves a container-era version (every Connect POST
    returns 500 "no container application assigned to this Durable Object namespace"), and the
    branch head declares no container or Durable Object. A redeploy of the merged branch should clear
    the "Durable Object provisioning" blocker that PR 3, PR 5 and PR 6 logged (§16.4 item 2).

**Decision status (2026-11-25).** Item 6: measured in PR 4 (`scripts/catalogue/PATHB.md`,
120-pair sample: Jev 0 veto violations, Workers AI 11) and kept **OFF**; §16.4 item 4 asks
whether to revisit it, because the measured band share is 100%. Item 8: applied (all P4 RPCs are
Worker-only, documented in `DEPLOY.md`). Item 9: **open**, and one of PR 8's four owner inputs
(O4). Item 10: **resolved** — PR #51 closed unmerged 2026-11-15. Item 12: revised as built (above).
Items 1–5, 7 and 11: no contrary instruction is recorded, and the build follows the stated defaults.

**Review notes on items 1–11 (Claude, 2026-11-10; the owner's nod still decides).** All eleven
defaults are sound. Conditions attached:

- **1.** Build the abridgement sibling as a variant under the same reference work id (§3.3).
- **2.** The precision gate applies to the large suites only (§3.4).
- **3.** Make the prefill fix in the form, not in `AddBook` (§4.6).
- **5.** EN/ZH stays in. Open Library holds 958,113 works with a Chinese edition, 298,227 of them
  first published 1986 or earlier with no ISBN, and only about 24,000 that join a Chinese and an
  English edition (live search counts, 2026-11-10).
- **6.** Leave the second opinion off until Step 5 shows the band exceeds 10%, and benchmark Jev's
  text questions beside the Workers AI model.
- **9.** Store photos in a private bucket, with location metadata stripped (§7.5).
- **10.** If `main` should go green before the superseding PR, cherry-pick commit `323d7e8`.
- **11.** Only the owner can confirm this one. The real labour is the two hand-checked sets
  (B-shelf and B-photo), not the ongoing band.

**Candidate additions, not yet decided.**

- **OPEN DECISION (re-embed timing, owner).** Migration `20261111130700` (PR 5, F2) NULLs the existing
  384-dim `books.embedding` vectors in the same change (`USING NULL`); the re-embed job
  (`scripts/pathb-online/reembed_books.py`) refills them with bge-m3 vectors afterwards. The
  alternative on record — re-embed in the migration window, before applying — remains the
  owner's call. This is the decision the migration header labels "OPEN DECISION (re-embed timing, owner)"; it is NOT §0 D2 (the decided Queues decision). Live application of the
  migration is parked until the owner decides.
- **Printing-level identity.** Western number lines and the Chinese 版次 / 印次 / 印数 / 定价 lines
  identify a printing, a level below edition that the reference slice does not carry. Every
  photographed copyright page would add it, including a list-price series taken from the object
  itself.
- **A duplicates report for Open Library** as a by-product: probable duplicate and cross-language
  works. A title search for 红楼梦 returned 43 separate works on 2026-11-10.
- **B-enzh published as an open English/Chinese matching benchmark.** None was found in research.

## 13. Act 2 / Act 3 knock-ons (books)

**Act 2 (Proof):** the search golden set is built against **post-identity data** — work-level
dedup is measured against derived membership, so its numbers describe the catalogue Act 1 actually
produced. The semantic-search SQL port is still owed as Act 2's baseline (per T2), now over
bge-m3 vectors with a work-level recipe; `ai/embeddings.ts` is its shared half. The bake-off
substrate is ready: B-* suites judge embedding challengers (e.g. qwen3-embedding-0.6b at the same
1,075 neurons/M) and any Jev expansion; the preserved Go/Python branch remains the differential
oracle, untouched (`legacy/go-oracle`, tag `go-oracle-final`, since 2026-11-28). Langfuse dual-write (Decision 7) is revisited with a phase of `ai_runs` data
in hand. The synthetic-data rule binds Act 2's eval exactly as it binds Act 1's fixtures.

**Act 3 (Discovery & Librarian):** the librarian agent's substrate is the evidence/assertion
graph itself — every grouping it surfaces can be *explained* from receipts, which is the feature
no template has. Taste-vector recommendations aggregate listing vectors per work at query time
(Act 1 deliberately stores no canonical per-work embedding — freshness is a listing property;
flagged now so the schema never pretends otherwise). Aspect digests display from the
`review_aspects` substrate created in Step 2 (extraction job lands here, when real reviews
exist). Also-bought and cross-store availability routing sit on the works projection unchanged.
The Agents SDK Durable Object spike remains Act 3's entry gate (T6). Cloudflare Workflows are
adopted only if a step must genuinely *wait* or be *approved* as a process — Act 1's review band
is rows, so the expectation is: not yet (D7).

## 14. Non-goals (Act 1)

No new storefront features beyond the work page, assisted entry, and the review screen. No price
analysis, and no insight feature of any kind on synthetic rows. No chat/concierge port (the
bamazon rule; also v2 §9.4). No aspect-extraction *job* (Act 3, D5). No external vector database,
no LangSmith, no Nx, no Tauri (challenge-synthesis verdicts stand; entry is as a measured
bake-off spike in Act 2 or not at all). No domain pivot. No queue-as-backlog, anywhere. No
hosted tracer as system of record. No ISBN-keyed identity, in any new code path, ever again —
that is the one-sentence summary of this plan.

**Owner note (2026-11-29): LangSmith, for WP-J1 only.** The owner admits LangSmith as a
disposable mirror of J1's offline Jev experiments (§16.4 item 14). The rest of the rule stands:
the run log (and `ai_runs`, once calls run in the Worker) is the record, nothing in the Worker
sends to LangSmith, and no B-photo item goes to it before 8D's scored run.

## 15. PR series and stopping points (kickoff addendum, 2026-11-11)

The build runs as a series of PRs, each one a safe place to pause. Every PR targets
`feat/worker-native-route-b` as its base; `main` stays untouched until Act 1 completes.
A PR is done when its §9 gate is met and the suite is green — pausing between PRs loses
nothing, and no PR depends on work from a later one.

**Superseded 2026-11-28 (owner): `main` takes the Worker before Act 1 completes.** The owner
chose to make `main` the single-stack Worker branch now, so later work has one base and Cloudflare
hosting follows `main`. The Go backend, the Python AI service and their Docker files left `main`
for `legacy/go-oracle` (tag `go-oracle-final`: `51fe92e`, the last Go-deployed commit, plus `main`'s
28 dependency commits). The main-merge phase did this in order: the records for #104, `main`
merged into this branch, the proto contract moved to `proto/`, the Go/Python/Docker tree and its
CI retired, then these docs (#105, build log `docs/PHASE-MAIN-MERGE-BUILD-LOG.md`). #107 bumped
Pillow to 13.0.0 (Trivy) and added dependabot entries for the Worker and the scripts. Then this
branch merged into `main` as #106 (`d1af5a4`), and Workers Builds' production branch moved to
`main` the same day. Every later PR targets `main`; `feat/worker-native-route-b` is frozen.

**Step 0 status — pre-flight executed 2026-11-11.** Remote head of
`feat/worker-native-route-b` re-verified at `5d0e5eab92c01d9b20e89093a5b7c0bb823c05cb`;
a fresh checkout of that head passes `npm ci` + `npm test` at **123/123** with the
iteration-literal guard clean. The owner-side items in §10 are unchanged and are called
out per-PR below.

| PR | Steps | Contents | Gate / stopping point |
|---|---|---|---|
| **PR 1** `feat/p4-pr1-catalogue-benchmarks` | 1 | Offline catalogue build (OL dumps → DuckDB/Parquet slice + manifest); benchmark builders (B-mask, B-open, B-pairs, B-enzh); ISBN-only and naive-trigram baseline scorers. Scripts and research outputs only — no Worker code, no migrations. | Slice builds reproducibly; baselines measured and recorded. **Pause point: the data verdict — everything after this is sized by real numbers.** |
| **PR 2** `feat/p4-pr2-schema-platform` | 2 | Migration series (reference tables + `isbn_index`, facets, evidence, assertions, `identity_events`, `listing_links`, tasks, works projection, `books.categories`); embedding provenance + `vector(1024)` **for the reference side** (the `books.embedding` F2 switch was deferred out of PR 2 and landed in PR 5, migration `20261111130700`); `ai_runs` upgrade; `prompts` registry; `review_aspects` table/view; `is_synthetic` flags; Worker `ai/` skeleton + `AI` binding. Container declarations stay (decision 12). | Migrations rehearse clean against a copy of the live DB; P3 suite still 123/123; the 1024-dim assertion fails loud where the 384-dim one stood. |
| **PR 3** `feat/p4-pr3-seed-patha` | 3–4 | Seed loader + synthetic flags/UI disclosure (load itself is owner-run, §10); Path A live: canonical ISBN-13 join on write, lying-ISBN guard, identified OL API fallback, Google prefill demoted in the form; minimal work page. | Staging smoke on the throwaway Worker; **pause point: the first surface the owner can actually look at.** |
| **PR 4** `feat/p4-pr4-path-b-offline` | 5 | Facet parser; one SQL comparison implementation used for both fitting and serving; EM weight fitting; both veto sets; thresholds set from measured precision (max two fitting rounds). Offline only — no online behaviour changes. | Fitted report lands; auto-link precision on the large suites meets the §3.4 gates; the review band's expected share is a measured number, not a guess (feeds decision 6's 10% tripwire). |
| **PR 5** `feat/p4-pr5-path-b-online-review` | 6 | Task table + claim loop, cron sweep, assisted entry, evidence-showing review screen, assertions write path, re-derivation; **F2 embedding switch** (`books.embedding` 384→1024 + provenance columns, migration `20261111130700`, authored here — deferred out of PR 2); **containers out** (§12 decision 12: container declarations removed from `wrangler.jsonc`, `/api/*` answers 501 until Act 2). | End-to-end on staging fixtures; **pause point: the identity engine is live, with the owner working the band.** |
| **PR 6** `feat/p4-pr6-work-pages` | 7 | `GetWork` complete over derived membership; two-axis trust; merged verified reviews with exact denominators; gated reversibility demo; born-identified shelf/bundle pages. | Work pages serve merged data with honest denominators; a merge can be reversed in the demo without touching an assertion. |
| **PR 7** `feat/p4-pr7-enzh` | 8 | OpenCC normalisation before trigram indexing; pinyin author keys; Wikidata alias harvest; 统一书号 as witness. B-enzh and B-shelf reported separately, with intervals. | EN/ZH stratum measured on its own sets; no regression on the English suites. |
| **PR 8** `feat/p4-pr8-photo-flows` | 9 | B-photo gold set (~200 copyright-page photos) with pre-registered scoring **before** any scored Jev call; Jev pinned ≥1.14; flows (a) copyright-page → edition, (b) self-questioning shortlist, (c) EN/ZH photo rows; Workers AI vision benchmarked on the identical set; per-flow keep/replace by the pre-registered rule. Owner gate: TypeSafe credit + dashboard-entered secret (§10). | **Pause point: the photo verdict** — each flow kept or replaced on measured accuracy, with the ISBN check-digit self-grading set as the scale path. |
| **PR 9** `feat/p4-pr9-closeout` (small) | 10 | Path C residue under constraint checks; snapshot-refresh drill gated on zero assertions lost; DEPLOY.md updated with measured ops/neurons/Jev spend; README UML + demo GIF per the Route B docs standard. | Act 1 closes with measured operating numbers. Owner action alongside: close PR #51 unmerged (decision 10) — *done 2026-11-15*. |

**PR status (2026-11-25):** PR 1 #62 (+ v3 pass #74) · PR 2 #63 · PR 3 #67 · PR 4 #75 ·
PR 5 #78 · PR 6 #79 · PR 7 #80 — all merged into `feat/worker-native-route-b`. PR 8 and PR 9 are
not started; §16 replaces their rows above with dispatchable work packages (same gates, finer
grain).

Sequencing notes:

- PR 1 needs the OL dumps (~13 GB). **Decided 2026-11-11: the build runs in Pawlie's
  VM** (owner's call — slow is acceptable; §4.2's "laptop" references read as "the VM"
  for Act 1). Stability rules for the VM run: one heavy job at a time, resume-able
  downloads (`curl -C -`), DuckDB memory-capped with on-disk spill, per-file completion
  checkpoints and a progress log under `~/workspace` so a VM replacement resumes the
  pipeline instead of restarting it. The known bottleneck is the one §4.2 already names:
  gzip decompression is single-threaded, so the first pass over the editions dump is
  the long pole; everything after reads Parquet.
- Two PRs carry owner-only gates that should be front-loaded before their build starts,
  per the standing pre-flight rule: PR 3 (seed load credentials — his run) and PR 8
  (TypeSafe prepaid credit + the secret entered in the dashboard, never via chat).
- Merging each PR is the owner's word, as always; Pawlie builds, verifies, and opens.

## 16. Status at 2026-11-25 and the remaining work, as agent work packages

PRs 1–7 are merged, and so is wave 1 of the work packages below (#81–#88), plus the three
follow-up PRs #89–#91, wave 2 (H3 #94, H2 #93) and wave 3 (H4 #97, H5 #96) #98 (decision 40), #100 (its review nits), #99 and #101 (docs) #102 (decision 40's ref-linked half) and #103 (items 11 + 38, residue blocking) and #104 (items 42 + 41, latest-wins; branch head `ee04ff6`).
This section is the working index for the rest of Act 1. It does four things: it records what is
verified true today, it lists every input only the owner can supply, it splits PR 8 and PR 9 into
**work packages (WPs)**, and it keeps the one list of open follow-ups (§16.6). Each WP is sized
for one coding agent, owns a disjoint set of files, and has its own gate, so several agents can
build in parallel without merge conflicts. The gates are the §9/§15 gates, cut finer; nothing
here lowers a gate.

![Dispatch sequence: wave 1 merged, then the agent-ready follow-ups, the owner-gated packages, and closeout](p4-dispatch-sequence.gif)

The board and the animation are generated from one table
(`scripts/docs/make_dispatch_visuals.py`). When a WP changes state, edit that table and this
section together, then re-run the script.

### 16.0 Architecture at a glance (as built, with the planned slots)

![P4 Act 1 architecture: UML component view of SPA, Worker, Postgres, external services and the offline pipeline](p4-architecture.svg)

The figure shows five packages, the real deployment and ownership boundaries. Each box is named by
its repo path, so an agent can go straight from a box to the code. Edges are real dependencies:
they were checked against the Worker's import graph and RPC wiring on 2026-11-25. One
relationship is stated in text instead of drawn: every `db/*` module and `ai/runs.ts` query
through `db/client.ts`, which would otherwise mean a dozen parallel arrows. Dashed boxes are what
the remaining packages build (8E). Red chips mark what is built but not live. Numbered
markers ①–⑥ put each binding constraint on the component it binds:
- ① Workers Free: 10 ms CPU, 50 subrequests, 1 s startup.
- ② The ISBN never keys identity, and the upsert key stays frozen.
- ③ Propose-only.
- ④ One comparison SQL for fit and serve.
- ⑤ Supabase's 500 MB budget.
- ⑥ OpenCC dictionary start-up cost.

Before changing a component, read its marker. Facts the figure makes visible that the logs do
not: `ai/embeddings.ts` has no caller yet, so serving uses no vectors; the In-DB comparison is not
live (`130600`); and the wave-1 Worker modules `ai/jev.ts`, `ai/vision.ts` and
`identity/shortlist.ts` have no caller either. `db/residue.ts` does since H3 (#94): `assertIdentity`
and the sweep's `residue_regroup` step run it. `/api/photos` is mounted but
answers 503 until a photo store is bound (O5). Source: `scripts/docs/make_architecture_svg.py`,
which shares one palette and status date (`scripts/docs/visual_style.py`) with the board and the
GIF.

### 16.1 Verified state (read-only checks, 2026-11-25)

| What | Finding | How checked |
|---|---|---|
| Merged PRs | PR 1 #62 + v3 #74 · PR 2 #63 · PR 3 #67 · PR 4 #75 · PR 5 #78 · PR 6 #79 · PR 7 #80 (head `4cbbc31`); then #81 (§16 + container tombstone, `e09cfac`) and wave 1 #82–#88 (head `5831397`); then #89 (re-embed token total, `ae4bff6`), #91 (dev route removed, `7d9c655`) and #90 (docs pass, `0b0b2c2`); #92 (wave-2 prep, `d7788b4`); wave 2: H3 #94 (`6ebb057`), H2 #93 (`3211f4a`); #95 (docs, `fe43353`); wave 3: H4 #97 (`0fd0ab4`), H5 #96 (`23686ac`); decision 40 #98 (`03617ec`); #100 (decision-40 nits, `44fa40d`); #99 (docs, `ceca86d`); #101 (docs, `bd113c6`); decision 40 ref-linked #102 (`e1a5ed8`); items 11 + 38 #103 (`2ed3a93`); the latest-wins phase, items 42 + 41, #104 (`ee04ff6`); main-merge phase #105 (`70713c2`), #107 (`22af517`), #106 into `main` (`d1af5a4`). Base `main` @ `d1af5a4`; npm 493/493 (35 files), 9A gate 50/50, worker typecheck clean, and CI (`ci.yml`) runs on `main` | `gh pr list`, `git log` |
| Live DB — applied | Base 3 migrations + `130000`–`130500` (reference tables, facets, identity store, works projection, AI platform, `review_aspects_queue` `security_invoker=true`). Reference slice loaded: `ref_works` 4,993 · `ref_editions` 20,000 · `ref_authors` 5,070 · `ref_author_aliases` 21,597 · `isbn_index` 13,940 · `works` 4,993 | Supabase table list + catalogue query. Note: `supabase_migrations` records only the 3 base files, because the P4 files went in through the SQL editor. The schema objects are the evidence, not the history table |
| Live DB — **not** applied | `130600` (the `pathb_bands` / `pathb_title_band` functions + the `pathb-fs-round2` model row) · `130700` (F2: `books.embedding` is still `vector(384)`) · `130800` (no `creations` tables). L1's runbook (#88) applies all three, `130600` first | Same query |
| Live DB — data | `stores`/`books`/`sales`/`reviews` 0 rows (no cloud accounts, no synthetic listings, no shelf store) · `ref_works.embedding` 0 vectors · `ref_authors.pinyin_key` 0 keys | Same query |
| Staging Worker | `smart-bookstore.paulxu155.workers.dev` runs `ceca86d` (version `ab9afe43`): every production deploy from #81 to #99 succeeded, and #81's deleted the `BackendContainer` / `AiServiceContainer` DO namespaces. `GET /` 200; a Connect `CustomerService/GetAvailableBooks` POST answers 401 `unauthenticated`, so requests reach the app and the container-era 500 is gone; `POST /api/photos` answers 503 (no photo store, O5); `/api/dev/hyperdrive-proof` answers 501 since #91 | `curl`, after the `ceca86d` deploy (2026-11-27); Workers Builds check run and build log |
| Worker bundle at `ceca86d` (after #98–#100) | **2,889.16 KiB uncompressed / 704.15 KiB gzip**, Worker startup time **26 ms** (2,886.00 / 703.46 at `23686ac`; 2,885.88 / 703.45 at `3211f4a`; 2,863.82 / 697.89 at `5831397`; 2,850 / 694 at `4cbbc31`). Cloudflare removed the compressed-size cap on 2026-09-04; the limit is now 64 MiB uncompressed on Free. PR 7 deviation 5 (opencc-js weight) is therefore not a deploy blocker. The 1 s global-scope **startup** limit is the one to watch (opencc dictionaries); since H3 builds the OpenCC converter on first call, startup measures 26 ms. | the `ceca86d` Workers Builds log (`Total Upload`, `Worker Startup Time`); earlier figures `wrangler deploy --dry-run`; Cloudflare Workers limits page + changelog 2026-09-04 |
| Seed loader | Insert-if-absent (`ON CONFLICT … DO NOTHING`). Re-running it on the already-loaded live DB will **not** fill PR 7's `ref_authors.pinyin_key`; L1's `backfill_pinyin.py` is the fill | `scripts/seed/load_slice.py` |

The four live-DB rows were queried before wave 1. No wave-1 package writes live and L2 has not
run, so they still stand; they were not re-queried after the merges.

### 16.2 Owner inputs — the complete open list

This ledger covers owner **inputs** (things only the owner can supply or do). Open owner
**decisions** (the review questions raised in each WP PR, 分册, NFKC for the seeds) are in §16.6,
each with the package it blocks. Each input below unblocks named packages. No agent-ready package
(§16.3 READY) waits on any of them.

| ID | Input | Unblocks | Note |
|---|---|---|---|
| **O1** | TypeSafe prepaid top-up | WP-8D | Needed for the scored benchmark run (PR 4's second-opinion sample shows a key with some credit already exists in the VM) |
| **O2** | `TYPESAFE_API_KEY` as a Worker secret (dashboard, never via chat) | WP-8E *live* | **Not** needed for the benchmark, which can run from the VM like PR 4's second opinion. Needed only when the flows run in the Worker |
| **O3** | B-photo set: ~200 copyright-page photos with hand-verified ISBN / publisher / year / edition statement / printing line (§7.1) | WP-8D | Strata per §7.1 and 8A's pre-registration. Capture with `scripts/enzh/capture_template.csv` (#83). A photo counts only if its `captured_at` is 2026-11-26 or later (8A PR-10). Collect in the same pass as O6 (§16.4 item 5) |
| **O4** | Photo-retention decision (§7.5, §12 item 9): store-with-listing (default) or delete-after-extract | WP-8E *live* | #87 built both modes behind `PHOTO_RETENTION` (default `store`), so the code never waits on this |
| **O5** | Photo storage: a private bucket (R2 or Supabase Storage) bound to the Worker | WP-8E *live* | **Not in §10 before.** §7.5 assumes a store for originals, but nothing provisions one. Until it is bound, `POST /api/photos` answers 503. The bucket also needs a lifecycle rule as the backstop for `delete_after_extract` |
| **O6** | B-shelf data: ~150 hand-checked books (§10 item 6) | WP-S1 run | Carried from PR 7: Step 8's gate is met for B-enzh only |
| **O7** | A newer OL monthly dump + a VM window for the refresh drill | WP-9B | The live rows carry `snapshot_id` `ol-2026-11-13` (manifest regenerated 2026-11-13; PR 3 log D3-1); the 9B drill keys on that id. **Available since 2026-12-03:** the 2026-11-30 dumps (works 4.1 GB, editions 12.7 GB, checked by HTTP headers on 2026-12-30, not downloaded). What remains is the owner's go-ahead for the download and where to run it |
| **O8** | **DONE 2026-11-29 (L2).** Run the live-apply kit, `scripts/live-apply/RUNBOOK.md` (#88): migrations `130600` → `130700` → `130800`, backfills, store-side seed, flags, staging gate runs | WP-L2 | Production deploys from `main` on every merge, so the runbook's redeploy step is needed only for the flags. S0 re-run read-only on 2026-11-29: 25/25 rows still read `expect_now`. The Worker has **no secrets yet**, so S6 now starts by setting `PASSWORD_PEPPER`. Two owner answers come first (§16.6): the **re-embed timing** (before `130700`) and the 4,993-row parquet check (before S5; the parquet is not on the owner's Mac, so S4 and S5 run where the data dir is) |
| **O9** | **DONE 2026-11-29** (keys in `secrets.env`; J1 runs reach LangSmith). A LangSmith workspace, with `LANGSMITH_API_KEY` (and `TYPESAFE_API_KEY` for off-VM Jev calls) in the owner's local `secrets.env`, never in chat or the repo | WP-J1 | Owner decision of 2026-11-29: LangSmith is admitted for J1 only, under §14's note. J1 also draws on O1's Jev credit, under a fixed budget set in its pre-registration |

### 16.3 Work packages

**Wave 1 merged on 2026-11-25** into `feat/worker-native-route-b`, in this order: #81 (this section
plus the container tombstone, `e09cfac`), H1 #82 (`a66ac8b`), S1 first half #83 (`170ee42`), 8A
#84, 8C #85, 9A #86, 8B #87, L1 #88. Final head `5831397`, npm 429/429, production deploy green.
Three follow-ups merged on 2026-11-26: #89 (§16.6's old item 1, the re-embed token total), #91
(the dev-route removal) and #90 (the docs pass). Head `0b0b2c2`.
**Wave 2 merged on 2026-11-27:** #92 (its prep, `d7788b4`), then H3 #94 (`6ebb057`) and H2 #93
(`3211f4a`). Head `3211f4a`. From #94 on, `ci.yml` runs on this branch: the Worker job, the
frontend, the AI service and the security scan. The Go backend and Docker jobs stay on
`main`/`develop`, because the Go oracle does not implement the RPCs added since PR 5. (Both jobs
left with the Go code in the main-merge phase; `legacy/go-oracle`'s own `ci.yml` still runs them.)
**Wave 3 merged on 2026-11-27:** #95 (wave-2 docs, `fe43353`), then H4 #97 (`0fd0ab4`) and H5 #96
(`23686ac`). Head `23686ac`. The 9A gate now also runs H3's routing and sweep checks (30/30).
Then decision 40's unlinked half, #98 (`03617ec`, by the reviewer, on the owner's approval). Head `03617ec`;
npm 460/460, 9A gate 30/30. Then #100 (#98's review nits: a build-log line and a receipt-rollback
assertion in an existing test, `44fa40d`) and #99 (the wave-3 docs pass, `ceca86d`). Head `ceca86d`;
npm still 460/460. Then #101 (records, `bd113c6`) and decision 40's ref-linked half, #102
(`e1a5ed8`). Head `e1a5ed8`; npm 464/464, 9A gate 37/37. Then items 11 + 38, #103 (residue
blocking: listing↔listing evidence and the review band's listing candidates, `2ed3a93`). Head
`2ed3a93`; npm 475/475, 9A gate 46/46. Then the latest-wins phase, #104 (items 42 + 41: the newest
listing↔listing row per pair binds, with a re-score pass; the latest assertion per ref/local pair
wins; `ee04ff6`). Head `ee04ff6`; npm 493/493, 9A gate 50/50. Then the main-merge phase: #105
(`70713c2`: `main` merged in, proto moved to `proto/`, Go/Python/Docker retired to
`legacy/go-oracle`), #107 (`22af517`: Pillow 13, dependabot), and #106 (the branch into `main`,
`d1af5a4`). From here the base is `main`; npm 493/493.
Each package's build log is `docs/WP-<id>-BUILD-LOG.md`. What they left open is in §16.6, not
repeated here.

Shared rules for every package are in §16.5. "Owns" lists the only paths the package may create or
change. Two packages never own the same path; a needed change outside a package's paths is
reported back, not made. For a merged package, "Owns" records what it actually changed.

| WP | Lane | State | Scope | Owns | Depends on | Done when (gate) |
|---|---|---|---|---|---|---|
| **8A** | PR 8 | **DONE #84** | Pre-registration of B-photo scoring, committed **before any photo exists**: field-exactness rules, the "partial" definition, Locate/Box IoU threshold, per-flow keep/replace margin (§7.4), strata, minimum n per stratum with the intervals it buys. Scorer + the ISBN check-digit self-grader (§7.1), tested on synthetic answer files | `research/b-photo/PREREGISTRATION.md`, `scripts/photo/score.py`, `scripts/photo/test_score.py`, `scripts/photo/README.md`; by agreement with S1, the named helper `is_example_case_id` in S1's `scripts/enzh/capture_to_cases.py` | S1 #83 (imports its capture contract) · **reuse:** `build_isbn_map.canonicalise`, `enzh_eval.wilson`, `facets.py` normalisers | **Met.** Pre-registration committed alone (`f37a8ff`) and merged; scorer 57 tests; self-grader rejected 117,000/117,000 single-digit corruptions of 1,000 ISBNs, drawn from `slice_editions.parquet` (the source of the live `isbn_index`; agents have no live access). Every number in it is _proposed_ until the owner answers (§16.6) |
| **8B** | PR 8 | **DONE #87** | Capture pipeline (§7.5): client-side HEIC→JPEG, location metadata stripped, rotation baked into the pixels, resize; a Worker upload route under the body cap; a storage interface with an in-memory implementation; a retention switch `PHOTO_RETENTION=store\|delete_after_extract` (default `store`) | `frontend/src/components/photo/**`, `worker/src/photo/**`; the hooks in `worker/src/env.ts` (`PHOTO_RETENTION?`) and `worker/src/index.ts` (route dispatch); the `/api/photos` line in `worker/src/auth/rate-limit.ts` (+ test) | — | **Met:** npm 358/358 at its head; no EXIF/GPS in the output; the route refuses oversize, non-JPEG and orientation ≠ 1; both retention modes tested; no bucket touched. HEIC decodes natively only (no decoder added). The canvas half was checked in Chrome only: the iOS Safari check is an 8E precondition |
| **8C** | PR 8 | **DONE #85** | Jev client (pinned ≥1.14, the image opt-in header, UUID asset keys, each image in the state once, `ai_runs` logging with token counts — §7.3) and a Workers AI vision client (`@cf/meta/llama-3.2-11b-vision-instruct`), both over a mock transport. Shortlist cap + per-candidate-set batching under the 50-subrequest limit. Flow (b): the discriminating-question generator, a pure function over candidate editions | `worker/src/ai/jev.ts`, `worker/src/ai/vision.ts`, `worker/src/identity/shortlist.ts` (+ `*.test.ts`), the fixture `worker/src/identity/__fixtures__/shortlist-editions.json` | — · **reuse:** `ai/runs.ts`, the `AI` binding, `second_opinion.py`'s request shape and pin | **Met:** npm 343/343 at its head; no asset key appears in any question; worst case 8 of 30 budgeted subrequests at the defaults; flow (b) picks the splitting field on 4 slice groups. Choice and Noul only, no Score (§16.6) |
| **8D** | PR 8 | RUNNER BUILT 2027-01-02; the scored run NEEDS O1 O3 + 8A answers | Run the pre-registered benchmark: Jev vs Workers AI vision on the identical B-photo set, first attempt only; apply the §7.4 rule per flow; measure candidate counts (§7.3 "week 1"); confirm 8C's API assumptions against real responses | `research/b-photo/RESULTS.md`, `scripts/photo/run_benchmark.py` | 8A ✓, 8C ✓ · the owner's answers to 8A's questions, landed before the first photo · **reuse:** `score.py`; `second_opinion.jev_ask`; `embed_works.cf_call` (the one Workers AI REST client) | Per-flow keep/replace verdict recorded with intervals; total Jev spend read from the run log |
| **8E** | PR 8 | AFTER 8D | Wire **only the kept flows** into the SPA behind `PHOTO_FLOWS_ENABLED` (default off), merchant confirms every listing. Flow (a) writes the facets the photo yields, including `listing_facets.unified_book_number` and the printing line (reusing 8A's printing-line key): this is the missing UBN writer (PR 7 deviation 3). Fallback path (typed + assisted entry) ships a listing end to end with Jev disabled | `frontend/src/components/AddBookForm.tsx` (photo entry only), `worker/src/services/*photo*`, `photoStoreFromEnv` in `worker/src/photo/store.ts`, the Jev/photo vars in `worker/src/env.ts`, the bucket binding in `wrangler.jsonc`, additive fields in `proto/bookstore.proto` plus the regenerated `worker/src/gen/` and `frontend/src/gen/`; optionally a `basicAuthHeader` export in `frontend/src/api/client.ts` | 8B ✓, 8C ✓, 8D | §9 Step 9 gate, with the iOS Safari orientation check passed before `PhotoCapture` is mounted. Live use additionally needs O2, O4, O5 |
| **9A** | PR 9 | **DONE #86** | Path C: group the residue under explicit group-level constraint checks (§3.2 rule 5: two groups holding a vetoed pair never merge), offline + SQL, on fixtures | `scripts/residue/**`, `worker/src/db/residue.ts` (+ test) | — | **Met:** scratch-PG gate 18/18 over all 12 real migrations; npm 314/314 at its head. H3 (#94) wired `deriveResidueGroups` into `assertIdentity` and the sweep |
| **9B** | PR 9 | **TOOLING BUILT** (`feat/p4-phase-refresh-drill`, 2026-12-31: gate 30/30, and 8/8 on the real slice with a *simulated* newer dump) · run NEEDS O7 | Snapshot-refresh drill: new dump → new snapshot id → re-derive every link on scratch Postgres, then `rescoreResiduePairs({ all: true })` (alias data may have changed; item 42, #104) and `deriveResidueGroups` (its `path-c-residue@2` receipts are the diff source for local works) | `scripts/refresh/**` | 9A ✓ | **Zero assertions lost**, every link re-derived, diff report written (§9 Step 10) |
| **9C** | PR 9 | LAST | DEPLOY.md Act 1 section (migration order, owner steps, measured neurons / Jev spend / sweep activity from `ai_runs`, final benchmark table); README Route B section with the UML + demo GIF (docs standard) | `DEPLOY.md`, `README.md`, `docs/PR8-*`, `docs/PR9-*` | all others | Docs-vs-code pass: every command executed or marked owner-dashboard |
| **L1** | Live kit | **DONE #88** | Scripts the owner runs: `backfill_pinyin.py` (UPDATE `ref_authors.pinyin_key` WHERE NULL, from the PR 7 harvest); `write_ref_vectors.py` (the 4,993 bge-m3 vectors PR 4 already computed → `ref_works.embedding`, no new neurons); one ordered runbook with a read-only verification query after each step | `scripts/live-apply/**` | — · **reuse:** `load_slice.build_rows` (imported), the harvest and embedding parquet in the data dir | **Met** on scratch PG with a labelled pgvector replica: 28 tests; backfill 1,109 rows, then 0 on re-run; vectors 4,993, then 0 (synthetic parquet); `verify_live.sql` V01–V25 walked S0→S6r. pgvector parsing / HNSW and S6's Node seed steps were rehearsed only in part |
| **L2** | Live kit | **DONE 2026-11-29** (run by the agent on the owner's word; S2 pasted by the owner; S5 from vectors rebuilt on the Mac, 618 neurons) | The owner runs L1's `RUNBOOK.md` S0–S8 on live and staging | — (owner) | L1 ✓ · the re-embed timing answer and the parquet check (§16.6) · item 42 (veto permanence), merged as #104, since `130600` switches the item 11 writer on. The token fix it waited on merged as #89 | The runbook's gate: `verify_live.sql` V01–V14 read `expect_done` (V08 after S6r); staging POSTs with credentials return 200; Step 4/6/7 click-throughs pass on staging |
| **J1** | Real-world band | **RUNNER MERGED** (#121, `a06d09d`, 2026-11-29; review fixed `settled_none` scoring and made labels latest-wins, checked live with a wrong-candidates probe: settled_none, scored right): smoke on the live band 2/2 settled and right (Jev 0.97), $0.00009 of the $5 cap, LangSmith mirror confirmed · **wording TUNED** (2026-11-30, `tune.py` on B-mask/B-open: v1 settles 89–90% vs v0's 81–82% on both splits, 1 real holdout error; editions shown in Path B order; confirmed on a fresh work-disjoint set r2: 92% settled, 0 wrong on its holdout; README has the tables) · **PRE-REGISTERED** (`research/band-trial/PREREGISTRATION.md`, wording hash `982a0cde40b5`; the owner approved its minimum n and verdict rule as proposed, 2026-11-30) · scored run NEEDS O6 | §16.4 item 14's trial. **Before any Jev call:** a pre-registration (prompts frozen, metrics, Jev budget, minimum n). **Then:** the owner lists the B-shelf books ISBN-less through the real merchant flow on staging and works the review band as usual, **blind to Jev**. Offline and read-only against live, J1 asks Jev to rank and annotate each band's candidates, veto-bound; flow (b)'s question is left out of the scored run (PREREGISTRATION A1). The owner's band decisions, checked against S1's hand-verified truth, are the labels. Every call goes to a local run log, the record, and is mirrored to LangSmith as an experiment. Prompt iteration happens on B-mask only, never on shelf items | `research/band-trial/**`, `scripts/band-trial/**` | L2 ✓, S1's capture (O6) · **reuse:** `second_opinion.py`'s request shape and veto rule (plus an off-VM `TYPESAFE_API_KEY` path, as H2 added for Workers AI); `enzh_eval.wilson`; 8C's flow (b) picker | 0 veto violations; agreement with the owner's decisions and the owner's pick's rank in Jev's order, with intervals; the reading saved per band; total Jev spend from the run log. The output is a number for decision 6 (§16.4 item 4), not a shipped behaviour |
| **S1** | B-shelf | **FIRST HALF DONE #83** · run NEEDS O6 | Now: the absent-answer accounting that `scripts/enzh/README.md` recorded as owed (null-true-work cases scored B-open-style), plus a capture template (CSV) that serves B-shelf **and** B-photo in one pass. Later: the run | `scripts/catalogue/enzh_eval.py` (`account_variant` and the B-shelf branch's `register_listing_authors`), `scripts/enzh/**` | — / O6 · **reuse:** `enzh_eval`'s own variants and `wilson` | Now: **met** (21 tests; suites without absent cases score identically to the old path). Later: B-shelf reported separately with intervals (§9 Step 8) |
| **H1** | Hygiene | **DONE #82** | Collapse the duplicates found on 2026-11-25: the Python ISBN-13 check digit and canonicalisation (three copies), the Workers AI REST client (two), and the dead `@cloudflare/containers` dependency. The TS `canonicalISBN13` stays: it is the sanctioned serving mirror, held equal by parity tests | `scripts/catalogue/isbn.py` (new: the one ISBN module) and the re-exports in `build_isbn_map.py`; the ISBN helpers in `scripts/seed/load_slice.py` and `generate_synthetic.py`; the client in `scripts/pathb-online/reembed_books.py` and `embed_works.embed_batch`'s optional arguments; `package.json`, `package-lock.json` | — | **Met** by direct old-vs-new comparison: 627,861 ISBN calls, 0 mismatches; `build_rows` identical on the slice; client 5/5 identical (mocked); `test_reembed_books.py` 9/9 (stub); npm 293/293 without the dependency. The seed gate and the data-dependent selftest were not run. The seeds keep their pre-NFKC behaviour through `nfkc=False` (owner decision, §16.6) |
| **H2** | Hygiene | **DONE #93** | Offline follow-ups from wave 1 (§16.6 items 2–5; item 1, the token total, merged as #89): a network-free dry run and an off-VM token path (`CLOUDFLARE_API_TOKEN`, sent only to `api.cloudflare.com`) for `reembed_books.py`; `embed_works.py`'s credential import moved into the call path; three helpers exposed by `load_slice.py` and imported by L1's kit; `isbn_masked` carried through `pathb.Catalogue.case_record`, so B-shelf reports per stratum. Seed NFKC not adopted, so not done | `scripts/pathb-online/reembed_books.py` (+ test), `scripts/catalogue/embed_works.py`, `scripts/seed/load_slice.py`, `scripts/live-apply/**`, `scripts/catalogue/pathb.py` (`case_record` only), `scripts/catalogue/enzh_eval.py` (B-shelf strata only) | — | **Met:** `test_reembed_books.py` 23 (11 → 23, also without the credential stub); `test_pathb.py` + `test_benchmarks.py` 36; `scripts/live-apply/tests` 38 against scratch PG, `scripts/enzh` 21, `scripts/photo` 57. B-enzh output byte-identical before and after on a synthetic data dir; **not run** on the VM data |
| **H3** | Hygiene | **DONE #94** | Worker follow-ups from wave 1 (§16.6 items 6–10, the CI half of 21b, the residue half of 21c): `same` filtered to the three ref/local kinds; `candidate_kind = 'listing'` accepted; a residue listing's `local_work` `same` routed through a listing↔listing assertion and `deriveResidueGroups` in the same transaction; a `residue_regroup` sweep step; one `appendIdentityEvent` (8 call sites in five modules); `CandidateRow` exported and `RankedCandidate` carrying the shortlist fields; the OpenCC converter built on first call; a Worker job in `ci.yml`. Two existing gaps surfaced by CI were fixed in the same PR: two SPA lint errors, and the Go job held to `main`/`develop` | `worker/src/db/pathb.ts`, `worker/src/db/sweep.ts`, `worker/src/db/receipts.ts` (new), the `identity_events` INSERTs in `worker/src/db/{identity,demo,creations,residue}.ts`, the `candidate_kind` check in `worker/src/services/merchant.ts`, `worker/src/identity/opencc.ts` (+ tests), `.github/workflows/ci.yml`; outside its row, the lint fixes in `frontend/src/components/{CreationPage,ReviewBand}.tsx` (no WP owns them) | 9A ✓ · 9A's built defaults kept (item 26 unanswered) | **Met:** npm 453/453 (35 files); worker typecheck clean; PR 5/6/7 gates 17/19/11; 9A residue gate 18/18; H3's scratch real-PG check 13/13; A same L(B), C same L(B), A⊥C never co-groups A and C, in both orders; GitHub CI green. Cold start measured at the `ceca86d` deploy: Worker startup time 26 ms (limit 1 s) |
| **H4** | Hygiene | **DONE #97** | Wave-2 leftovers (§16.6 items 32–36): the stale comments in `shortlist.ts` (and `ShortlistEdition` typed from `RankedCandidate`) and in `pathb.py` `embed_case_texts`; the network-free dry run and the token path in `scripts/pathb-online/README.md`; H2's three B-shelf strata checks committed as `scripts/enzh/test_shelf_strata.py`; H3's 12 routing and sweep checks folded into 9A's gate (third database, the driver gains `assert` / `sweep` ops) and a "Callers" section in `scripts/residue/README.md` | `worker/src/identity/shortlist.ts` (comment and type only), `scripts/catalogue/pathb.py` (`embed_case_texts` comment only), `scripts/pathb-online/README.md`, `scripts/enzh/test_shelf_strata.py`, `scripts/residue/{gate.py,derive_driver.ts,run_gate.sh,README.md}` | H2 ✓, H3 ✓ | **Met:** npm 453/453 at its head; worker typecheck clean; `scripts/enzh` 24 (21 + 3); 9A gate 30/30, on its own head and merged with H5 |
| **H5** | Hygiene | **DONE #96** | §16.6 item 39: sweep step 1a ignores listing↔listing assertions (`right_kind <> 'listing'` in its row source and both newest-assertion subqueries), since `deriveListingInTx` acts on none of them; step 1c regroups them | `worker/src/db/sweep.ts`, `worker/src/db/sweep.test.ts` | H3 ✓ | **Met:** npm 457/457 (4 new; they fail against the old `sweep.ts`); worker typecheck clean; PR 5 gate 17/17; a scratch-PG old-vs-new check of 1a/1c 12/12 (not committed) |

**Next.** Waves 2 and 3 (H2–H5) are merged, and no package is agent-ready without owner input.
Decision 40 is closed: the unlinked half merged as #98 (`03617ec`), the ref-linked half as #102
(`e1a5ed8`, owner's design of 2026-11-28). Items 11 and 38 merged as #103 (`2ed3a93`): the
owner approved item 11 as proposed, chose to ship 38 now rather than at 8E, and approved the
listing-`same` mint (decision 40 extended to unlinked listing endpoints) with the review's two
failure-path fixes. The latest-wins phase merged as #104 (`ee04ff6`, build log
`docs/PHASE-LATEST-WINS-BUILD-LOG.md`): item 42 (the newest bands per pair bind, plus a re-score
pass), which L2 waited on, and item 41 (the latest assertion per ref/local pair wins).
The main-merge phase is done (§15's 2026-11-28 note): `main` carries only the Worker, Go lives on
`legacy/go-oracle`, production deploys from `main`, and §16.6 items 21b and 21d are closed.
**L2 is done** (2026-11-29): every `verify_live.sql` row reads `expect_done`, logins work, Path B
proposes on live, and the Step 4/6/7 checks pass through the API. Owner-gated: **J1**'s scored run on O6 (pre-registered and approved); **S1**'s run on O6; **8D** on O1 + O3 and the
answers to 8A's questions; **9B** on O7. **8E** follows 8D. **9C runs last** and alone.

### 16.4 Overlooked items, investigation leads, and innovations

Ranked by how much they change what happens next. Items 1–3 and 13 are verified facts; the rest
are proposals for the owner's nod. (Item 13 was added after the ranking; it sits last so that
references to items 1–12 stay stable.)

1. **`130600` is unapplied and was on no parked list.** PR 5's log parks `130700` and the re-embed;
   PR 6's parks `130800`. Nothing parked `130600`, but without it Path B cannot serve against live
   (the model row and band functions are missing). L1's runbook (#88) applies it first, at S1;
   it stays open until L2 runs.
2. **The staging blocker was a stale deploy, and it is gone.** The "DO provisioning" 500 recorded
   since PR 3 was a container-era error. Since the `5831397` production deploy, Connect POSTs reach
   the app (401 without credentials, §16.1). The three "verified locally only" gates (Steps 4/6/7)
   now wait only on L2: the migrations, a seeded store and the flags.
3. **The PR 7 data never reached live.** `pinyin_key` is NULL on every live row and the loader
   cannot fill it (16.1). Until L2 runs L1's backfill, the cross-script author veto fix measured
   in PR 7 (1,090/1,090 conflict → alias) does not exist in production.
4. **Decision 6 deserves a second look, with numbers.** PR 4 measured the review-band share at
   **100%**: the owner reviews every ISBN-less listing. In the same measurement, Jev as a
   veto-bound second opinion made **0 veto violations in 60 vetoed pairs** and 0.967 decided
   accuracy on non-vetoed pairs (n = 120). A **pre-sorted band** would let Jev rank and annotate
   proposals without ever linking, cutting the owner's reading time without touching the
   no-auto-link rule. The proposal: measure that on B-mask before deciding.
5. **One shelf pass, two gold sets.** B-shelf (O6) and B-photo (O3) need the same physical books.
   With S1's capture template, the owner photographs the copyright page while hand-checking each
   book. That is one labour session instead of two, and it puts the same items in both suites, so
   text-path and photo-path accuracy can be compared on identical books.
6. **The text band can use flow (b) today, without photos or Jev.** The discriminating-question
   generator (8C, #85) works on any candidate set. In assisted entry it can ask the *merchant* the
   one question that splits the shortlist ("Does the copyright page say 第2版?"). That cuts band
   reading before PR 8's verdict exists. **Wired** (owner's nod 2026-12-01, `feat/p4-flowb-entry`):
   `SuggestIdentityCandidates` takes the merchant's `answers` and returns one `question`; the
   server narrows statelessly (`narrowByAnswers`, unknowns kept) and asks only in the preview, never
   on a saved listing. The Add book form shows the question in EN and zh, with "Not printed / can't
   tell" and "Start over".
7. **The photo flow is the natural UBN and printing-level writer.** PR 7 left the 统一书号 witness
   data-empty on both sides, and §12 lists printing-level identity as a candidate. Flow (a) reads
   both off the copyright page, so 8E's facet write closes the UBN gap and starts the printing
   series at no extra cost.
8. **Path B round 3 has a known starting point.** PATHB.md's post-gate diagnostic found the EM
   collapse (blocking-conditioned pool), fixed it (anchored EM, p_match 0.0233), and showed
   top-end precision plateaus at ≈ 0.93. Its calibration also has a non-monotone bin: scores
   6.22–18.01 match at only 0.319. Investigate those pairs first: they are the top-end ambiguity a
   round-3 feature must separate. Round 3 needs the owner's say-so (§11), and it is the only route
   from propose-only to any auto-link.
9. **Embedding the completion works is cheap.** B-enzh's ANN witness covers 57 of 1,000 true works.
   PR 4 embedded 4,993 works for 618 neurons, so ~1,000 more is ≈ 125 neurons, about 1.3% of one
   day's Free allocation, at no monetary cost. The "cost decision" in the PR 7 log is small enough
   to approve on sight.
10. **Watch the Worker's startup time, not its size.** With the size cap gone (16.1), opencc-js's
    risk moves to the 1 s global-scope startup limit. **Before H3, construction was not lazy:**
    `OpenCC.Converter` ran at module scope (`worker/src/identity/opencc.ts:19`) and reached startup
    via `index.ts → connect-app.ts → services/merchant.ts → db/pathb.ts → identity/opencc.ts`, so the
    dictionaries loaded in global scope until H3. The `7546df5` preview upload and the `5831397`
    production deploy passed Cloudflare's startup check with it eager. H3 (#94) builds the
    converter on first call; cold start is still to be measured on the next staging deploy.
11. **Before any production deploy (Act 2 entry):** ~~demo and creation RPCs have no ownership
    checks~~ **done** (`feat/p4-rpc-ownership`, 2026-12-02: only the creator's store edits a creation,
    `PermissionDenied` otherwise; the reversibility demo is merchants only, `requireMerchant`), and
    `works.author_display` stays NULL for
    online-derived rows until the reference schema carries a work→author link (a
    `ref_work_authors` table from the works dump's `authors[]`). Neither blocks Act 1. Both belong
    on the Act 2 entry list so they are not rediscovered.
12. **Still-open small items** from before wave 1 are now in §16.6, with owners.
13. **Duplicated helpers and a dead dependency (verified 2026-11-25): fixed by H1 (#82).** The
    Python ISBN-13 code now lives once, in `scripts/catalogue/isbn.py`; the offline Workers AI
    client is `embed_works.embed_batch` / `cf_call`; `@cloudflare/containers` is gone. 8A's
    self-grader delegates to `canonicalise` instead of adding a fourth copy. H1 found that the seed
    copies had already drifted (no NFKC): the failure mode this item predicted.
14. **The next three, and one trial that joins them (owner's choice, 2026-11-29).** The three
    most useful open moves are **L2** (O8: logins, Path B serving and the parked staging gates),
    a **Jev-sorted review band** (item 4) and **one shelf pass** (O3 + O6, item 5). They clash
    on more than usefulness:
    - **Benchmark integrity.** 8D scores Jev's first attempt on pre-registered B-photo items.
      Prompt iteration (the usual LangSmith loop) on those items would spoil it, so it happens
      on B-mask only.
    - **Order.** 8A's answers (§16.6 item 22) must land before the first photo, and a shelf
      pass that also takes photos waits on them.
    - **Jev credit.** The band trial and 8D share O1's balance, so the trial gets a fixed
      budget in its pre-registration.
    - **§14's tracer rule.** It is kept in spirit: LangSmith mirrors, the run log is the record.
    - **Owner time.** L2 and the shelf pass both need the owner hands-on.

    **The trial (WP-J1)** makes the real review band score Jev. After L2, the owner lists the
    shelf books ISBN-less through the real merchant flow, so the band is real rather than
    seeded. The owner works it blind to Jev, and those decisions, checked against S1's truth,
    become the labels. Jev ranks and annotates offline and never links, so the no-auto-link
    rule holds. One labour session yields B-shelf, real band labels and, once 8A is answered,
    B-photo. If the numbers hold, they are decision 6's evidence (item 4).

### 16.5 Dispatch protocol — what every agent inherits

Paste this block, plus one WP row from §16.3, into each agent's brief. That is the whole brief.

- **Base and branch:** branch from `main` at its current head; name it `feat/p4-wp-<id>` (for
  example `feat/p4-wp-8d`). Open the PR against `main`. Merging is the owner's word.
- **Stay in your files.** Touch only the paths your WP owns. A needed change elsewhere is written up
  in the PR body under "Needs from other WPs", not made.
- **Reuse before you write.** Before adding a helper, client, component or script, search the
  repo for one that already does the job (`git grep` the concept, not only the name) and import
  it. Extend an existing module rather than starting a parallel one; one implementation per job
  is the rule this plan already follows for the comparison SQL (risk ④). There is one sanctioned
  exception: a deliberate cross-language mirror (Python fitting ↔ TS serving, or SPA ↔ Worker
  constants), held equal by a parity test and named as such in the build log. Any other new copy
  is a review finding. Reuse map for the open WPs:

  | Need | Use | Not |
  |---|---|---|
  | ISBN-13 canonical + check digit (Python) | `scripts/catalogue/isbn.py` `canonicalise` (re-exported by `build_isbn_map`) | a new check-digit function |
  | ISBN-13 (Worker) | `worker/src/identity/isbn13.ts` `canonicalISBN13` | — |
  | Wilson interval | `scripts/catalogue/enzh_eval.py` `wilson` | a new CI helper |
  | Capture contract (B-shelf + B-photo) | `scripts/enzh/capture_to_cases.py` (`COLUMNS`, `parse_box`, `is_example_case_id`) | a second column list |
  | B-photo scoring, printing-line key | `scripts/photo/score.py` | a second scorer or parser |
  | Jev call (offline) | `scripts/catalogue/second_opinion.py` `jev_ask` (pinned `jev-1.14.0`) | a second Jev wrapper |
  | Jev / vision (Worker) | `worker/src/ai/jev.ts`, `worker/src/ai/vision.ts` (one `TypedQuestionClient`) | a new client |
  | Shortlist cap, flow (b) question | `worker/src/identity/shortlist.ts` | — |
  | Workers AI (offline) | `scripts/catalogue/embed_works.py` `embed_batch` / `cf_call` | a third client |
  | Workers AI (Worker) | the `AI` binding | REST from the Worker |
  | AI call ledger | `worker/src/ai/runs.ts` | ad-hoc logging |
  | Photo upload, store, retention | `worker/src/photo/` (`PhotoStore`, `createPhotoRetention`) | a second route |
  | Membership / rollups | `worker/src/db/works.ts` (status filter included) | re-querying `listing_links` |
  | Assertions | `assertIdentity` in `worker/src/db/pathb.ts` (the ONE write path) | a new writer |
  | Residue grouping | `worker/src/db/residue.ts` `deriveResidueGroups` | pairwise merges |
  | Facets (Python / TS) | `scripts/catalogue/facets.py` / `worker/src/db/pathb.ts` facet-lite | new parsers |
  | Postgres gate scaffold | `scripts/pathb-online/gate.py` pattern + the data dir's `pg_bootstrap.sh`; or 9A's / L1's real-migration scaffolds | a new harness |
  | Live-state check | `scripts/live-apply/verify_live.sql` | ad-hoc queries |
  | Plan visuals | `scripts/docs/visual_style.py` + the two generators | hand-edited SVG/GIF |

- **Dependencies, artefacts and tooling: add one only when nothing in the repo or the platform
  does the job.** The PR body then names the candidates weighed and why the chosen one won. Weigh
  popularity and fit together:
  - A widely used package has a stable community and answers to most problems already written
    down. But a limitation you report upstream can take a long time to be fixed.
  - A small package is quicker to adopt and can fit the job exactly. But it can box the project in
    later, or go unmaintained.
  - Prefer, in order: what the platform already provides (Workers AI binding, `pg_trgm`, `pgvector`,
    the browser's own image APIs), what the repo already depends on, then a well-maintained
    widely used package, then a small one. A small one needs a written exit: what replaces it and
    how big that change is.
  - Check for every addition: maintenance activity, licence, bundle and startup cost on the Worker
    (risk ⑥: `opencc-js` already spends that budget), and whether it runs on Workers Free.
  - Pin exact versions, as the repo does for `protoc-gen-es` and Connect.
  - Remove a dependency in the same PR that removes its last importer. `@cloudflare/containers`
    is what happens otherwise.
  - Worked example: #87 weighed four HEIC decoders and added none (comparison in its build log).
    Adding one needs the owner's nod on LGPL/HEVC (§16.6).
  - A WP that adds a dependency edits `package.json` / `package-lock.json` in its own PR and
    regenerates the lockfile with `npm install` rather than hand-merging it.
- **No live writes, ever.** No Supabase writes, no dashboard actions, no secrets, no deploys. Scratch
  Postgres (the PR 5–7 gate pattern) and mocks only. Live steps go into L1's runbook for the owner.
- **Scored Jev calls happen only in 8D,** under the merged pre-registration, after the owner has
  answered its questions, on photos dated 2026-11-26 or later. Any other Jev call is a smoke test
  on generated images (the 2026-11-10 pattern), and none of its numbers are reported as results.
- **Verification floor** (run all of it; copy the tallies into the build log): `npm test`, worker
  typecheck, root build with zero `localhost` strings, `test_pathb.py`, `test_benchmarks.py`,
  `test_reembed_books.py` (needs the VM's `dynamic_credentials`, or a local stub as H1 used), plus
  the PR 5/6/7 Postgres gates when SQL is touched, and the suites of any wave-1 package whose files
  you import. Baseline at `main` @ `d1af5a4`: npm 493/493 (35 files), `test_reembed_books.py` 23/23, `test_pathb.py` + `test_benchmarks.py` 36/36, 9A residue gate 50/50, `scripts/enzh` 24, `scripts/live-apply/tests` 38
  (with scratch PG), `scripts/photo` 57.
  Unchanged since `4cbbc31`: PR 7 gate 11/11, PR 6 19/19, PR 5 17/17, catalogue selftest 27 PASS /
  1 WARN / 0 FAIL.
- **Build log:** `docs/WP-<id>-BUILD-LOG.md`, in the PR 6/7 shape (scope vs plan, what shipped
  mapped to plan items, deviations, tallies, parked owner items). Completion claims are worded
  exactly. Anything not run is "not run", never "passed".
- **Visuals:** a user-visible surface gets a visual (SVG or GIF) whose method is disclosed — a replay
  or recording, never presented as live. Machinery-only WPs say so instead (the PR 7 precedent).
- **Pitfalls become checks.** When a review or an incident finds a mistake that could happen
  again, the PR that fixes it adds a row here, plus a test or scan that fails on the mistake. If
  no test can catch it, the row names the review step that does. Before opening a PR, run the
  checks below that touch your files.

  | Pitfall | Where it bit | Check |
  |---|---|---|
  | A Worker var set only in the dashboard vanishes on the next deploy | #125 | `scripts/wrangler-config.test.ts` (`npm test`) |
  | A second hand-typed PBKDF2 iteration literal | SetTimes incident | `scripts/check-iteration-literals.mjs` (`npm test`) |
  | `None` and `"none"` compared as different labels, or a missing key matching a `None` pick | #121, #126 | `test_settled_none_counts_as_right_against_an_owner_rejection`, `test_report_keeps_raw_and_adjudicated_wrong_apart` |
  | The answer leaks into the state (the listing's own reference edition shown to Jev) | #126 | `test_mask_hides_the_listings_own_edition_everywhere` |
  | A holdout that shares books with the tuning half | #126 | `test_later_sets_split_by_work`; `tune.py report --work-disjoint` |
  | Open Library twins (one book, two works) scored as model errors | #126 | `test_twin_rule`; reasons in `label_noise.json`, read by `report` |
  | An earlier `same` outliving a later rejection | #121 | `test_owner_labels_latest_assertion_wins` |
  | A score over a different set than the one claimed (a reused log, unaccounted ids) | #128 | `test_scored_records_filters_to_frozen_first_answers`, `test_run_summary_accounts_for_every_supplied_id` |
  | Merging a head newer than the one reviewed or tested | #128 | Review step: `gh pr merge --match-head-commit <the reviewed sha>` only |
  | Docstrings or the PR body left describing the code before a fix | #128 | Review step: a behaviour change updates its docstring in the same commit; refresh the PR body before merge |
  | A "read-only" session set by a startup option (`PGOPTIONS` / psycopg `options=`), which the Supabase pooler drops silently, leaving the session writable (the J1 scripts and the L1 runbook; only SELECTs ever ran through them) | 2026-12-01 | `scripts/readonly-guard.test.ts` (`npm test`); `test_connect_read_only_sets_read_only_on_the_connection` |
  | A test passes locally on stale `node_modules` and fails in CI (TypeScript 5.9 local, 7.0 locked) | #128 | Review step: `npm ci` before the verification floor |
  | `gh pr merge --auto` merges at once when no checks are required, before CI finishes | #128 | Review step: merge only after `gh pr checks` is green; never `--auto` |
  | Merging after `gh pr checks --watch` returns, while a late check (Cloudflare's "Workers Builds") is still pending or not yet reported | #132 | Merge with `scripts/merge-when-green.sh <pr> <reviewed sha>`: it refuses unless `CI Success` and `Workers Builds` are reported and every check passed |
  | A derivation written to run once is given a second caller, and repeats itself or overrides a person's assertion | #156 | `identity.test.ts` "a person's decision outranks the ISBN"; `scripts/refresh` gate "a second run changes nothing" |
  | A new table references `ref_works` / `ref_editions` and a refresh deletes or orphans what it names | 9B | `scripts/refresh` gate "every table that references the catalogue is covered" |
- **This plan:** do not edit §1–§15. Report state changes for §16 and the
  `make_dispatch_visuals.py` tables in the PR body; one docs pass applies them after merges, so
  parallel agents never edit the same plan lines.

### 16.6 Open follow-ups — the one list

Every follow-up that the seven wave-1 build logs, their PR bodies and their reviews left open,
plus the small items carried from before wave 1. Each has one owner: a WP (it lands in that
package's PR) or **owner** (only the owner can do or decide it). When an item closes, delete it
here. Other sections point here instead of repeating it.

**Code, data and records**

| # | Follow-up | Owner | From |
|---|---|---|---|
| 12 | 8D's runner contract: JSONL answers with explicit `null` for "not printed"; a truthful `attempt`; the three PR-9 measurement rows per invocation; flow (b) triggered from the pre-model shortlist; system names `jev` / `workers_ai_vision`. Confirm 8C's assumptions A2, A5, A7 and A9 against real responses | 8D | 8A Needs; 8C Needs |
| 13 | iOS Safari (and Firefox) orientation-6 check of `canvas.ts`, repeated from the Chrome check in 8B's log, **before** `PhotoCapture` is mounted. A browser that ignored orientation would store sideways pixels the server cannot detect. This is an 8E gate precondition | 8E | 8B browser check |
| 14 | Decide when mounting: (a) idempotency: each upload mints a fresh key, so a re-pick after a network failure leaves a second copy (≤ 4 MiB orphan); (b) `/api/photos` answers OPTIONS with 405, which is fine same-origin but fails a cross-origin dev preflight | 8E | 8B Needs 5 |
| 15 | Wiring: a real `PhotoStore` behind `photoStoreFromEnv` plus the bucket lifecycle rule; `release(key)` after every extraction; `TYPESAFE_API_KEY` and `JEV_MODEL` in `env.ts`; `attemptsPerCall` passed to `capShortlist`; reuse 8A's printing-line key; flow (a) writes the printing line and 统一书号 it reads; optionally export `basicAuthHeader` from `frontend/src/api/client.ts` | 8E | 8B Needs 2–3; 8C Needs; 8A Needs |
| 16 | The worst-case EXIF strip at 4 MiB took ≈ 6.3 ms in Node; with the PBKDF2 login it may pass the 10 ms Free CPU limit. Measure on workerd with a real store | 8E (first staging run with a bucket) | 8B CPU note |
| 17 | `ref_editions` has no OL `edition_name`, so flow (b)'s edition-statement question splits only when titles carry the statement. Needs a reference-schema migration | owner (migration nod) | 8C deviation 3 |
| 18 | Once a deploy reports the `wrangler.jsonc` `exports` tombstones as stale, remove that block | owner checks the deploy log; the next PR that edits `wrangler.jsonc` (8E) removes it | #81 body |
| 20 | Commit the 2026-11-10 live-test evidence, `research/jev-test-2026-11-10/` (`run.mjs`, `run2.mjs`, `results.json`). It exists only in the owner's clone, in the unpushed local stash commit `ec3f8c2` ("index on feat/supabase-and-cloudflare: 51fe92e"). 8C's API assumptions A1–A3 rest on it, and reviewers cannot fetch it | owner | 8C API assumptions |
| 21c | No live code path uses the Workers AI binding yet: `embedTexts`, the Jev client and the vision client have no caller. H3 (#94) wired the residue; the Jev/vision callers are 8E; an `embedTexts` caller has no package yet | 8E (Jev/vision) · owner (`embedTexts` caller) | README/DEPLOY docs pass |
| 21e | 8C built Choice and Noul only, no Score (A6). 8A's pre-registration must say whether any §7.4 decision needs Score answers; if so, amend it before the first photo and add Score to 8C's clients in 8D | owner, then 8D | #85 review |
| 43 | ~~No listing-edit path exists (only `AddBook`, `RemoveBook`, `UpdateStock`), and each listing is resolved once, so a corrected title or author re-scores nothing by itself. When an edit path lands, it should re-resolve the edited listing and re-score its listing↔listing pairs. Until then, run `rescoreResiduePairs({ all: true })` after a correction~~ **Done** (`feat/p4-listing-edit`, 2026-12-29): `UpdateBook` (owning store only) re-runs Path A, queues a Path B task for an ISBN-less listing, and re-scores the listing's listing↔listing pairs (`rescoreResiduePairs({ listingId })`) whenever an identity field changes; an "Edit listing" form in the merchant UI. The gap it left (a cleared or changed ISBN kept its old link) is closed in `feat/p4-phase-refresh-drill`, with two it exposed: an edit could overwrite a confirmed link or re-link a rejected work | — | latest-wins phase build log |

**Owner decisions, by the package they block**

| # | Decision | Blocks | From |
|---|---|---|---|
| 22 | 8A's pre-registration (any change only before the first photo): (1) the _proposed_ numbers: margin 0.10, stratum margin 0.10, minimum n EN 60 · ZH 60 · adverse 40 · no-ISBN 30 · flows a/b/c 150/60/60, IoU 0.5 hit / 0.3 partial, Box admitted at a lower bound ≥ 0.80 on ≥ 60, subrequest headroom 10; (2) the primary field per flow (flow (a) decides on `edition_key`); (3) publisher exactness as set equality of co-publishers, or any one; (4) raise the no-ISBN minimum from 30 to 40; (5) Box admission pooled across the four box columns, or per column; (6) a date-only `captured_at` as the order proof, or photo hashes committed at capture too | 8D | #84; 8A log |
| 23 | 8C: is a reserve of 20 of the 50 subrequests right for non-model work? Should a failed Jev flow fall back to vision automatically (the built default, which doubles the worst case)? | 8E | #85 |
| 24 | Llama 3.2 vision licence acceptance (`{prompt: "agree"}`, once per account), if the requirement is confirmed: an owner action the client never sends | 8D (vision half) | 8C A10 |
| 25 | HEIC on Chrome/Firefox: approve an LGPL/HEVC decoder, or keep the "convert to JPEG first" message (O4 and O5 are in §16.2) | 8E | #87 |
| 26 | 9A: should a direct human `same` lift a hard work veto (built: no)? Is "latest assertion per pair wins" right, rather than "any `not_same` dominates"? (2026-11-28: the owner applied latest-wins to ref/local pairs too, item 41.) Should emptied residue local works be garbage-collected (built: kept)? H3 kept all three defaults | a new PR, only if a built default changes | #86 |
| 27 | L1: apply `130700` at S2 and re-run `reembed_books.py --apply` after the synthetic listings are seeded (S6r)? Before S5, confirm that `out/ref_work_embeddings.parquet` holds 4,993 rows | L2 | #88 |
| 28 | S1: keep printed ISBNs with a bad check digit as truth (with a note flag), or reject them? Count orphan OL editions (no work) as "no reference work", or reject them? | S1 run | #83 |
| 29 | H1: should the seeds adopt NFKC? It means deleting `nfkc=False` in two places, and changes 0 of the 17,479 slice ISBNs | a new PR, if adopted | #82 |
| 30 | ~~Flow (b) in assisted entry (§16.4 item 6): a UI change~~ **Done** (`feat/p4-flowb-entry`, 2026-12-01) | — | 8C parked items |
| 31 | Decision 6 revisit (§16.4 item 4), Path B round 3 (item 8), embedding ~1k completion works (item 9), a ZH refit under §11, and the VOLUME_RE / 分册 question. J1 (item 14) supplies decision 6's numbers | — | §16.4 |
| 45 | When a merchant changes the ISBN on a listing whose link a person confirmed: keep the confirmation (built), or send the listing back to the review band? | — | refresh-drill phase |
| 44 | J1, before the scored run: the minimum n of bands, and whether the shelf pass also takes the B-photo photos (only after item 22). Settled 2026-11-29: a $5 Jev cap; the metrics are top-1 agreement, the settled share and settled-and-right, with Wilson intervals (`trial.score`). Settled 2026-11-30: minimum 40 labelled bands and the decision-6 verdict rule, approved as proposed (`research/band-trial/PREREGISTRATION.md` A1); the photo question stays open on item 22 | J1 | §16.4 item 14 |

**Carried from before wave 1** (owner unless noted): the P3 parity harness's real-Postgres
concurrency check (DEPLOY.md "Parity with the Go backend → Still open"); the selftest's standing WARN
(`stratum_collisions` 1,448 > cap ~800); #72 R2 (a parse resume silently duplicates rows; #72 is
still open, its 1024-dim half fixed by annotation and `scripts/catalogue/BASELINES.md`); #66
(README GIFs plus backend/ai-service READMEs; WP-9C's Route B README section is not the product
demo GIF #66 asks for); #78 N16 (AddBookForm's discard note says the add "was discarded" though
the earlier listing still exists; 8E, which edits that form) and N17 (stale present-tense F1
paragraph in the #78 body); the #80 PR-body UBN bullet wording nit. This list is what was known
on 2026-11-25, not a guarantee of completeness.
