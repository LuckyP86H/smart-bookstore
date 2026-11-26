# WP-8C build log: Jev client, vision fallback client, shortlist and flow (b)

**Status: merged** into `feat/worker-native-route-b` as PR #85, merge `e29ba98`, 2026-11-25.

Branch `feat/p4-wp-8c`, cut from `8f70953` (`docs/p4-status-dispatch` =
`feat/worker-native-route-b` @ `4cbbc31` plus one docs commit). Built
2026-11-25. Pushed as PR #85; approved in review round 2 at `949ea70`. Round 2's non-blocking
follow-ups are applied in the commit after it (see "Review follow-ups" below).

## Scope vs plan

The governing text is the §16.3 row for WP-8C: a Jev client (pinned ≥1.14, the image opt-in header,
UUID asset keys, each image in the state once, `ai_runs` logging with token counts, §7.3) and a
Workers AI vision client (`@cf/meta/llama-3.2-11b-vision-instruct`), both over a mock transport;
a shortlist cap with per-candidate-set batching under the 50-subrequest limit; and flow (b), the
discriminating-question generator, as a pure function over candidate editions. Gate: *"no asset
key is a substring of any question; the cap holds at worst-case candidate counts; flow (b) picks
the field that best splits the set, checked on fixture edition groups from the slice."*

**What is done:** the whole row, as machinery with unit tests, and the gate's three checks. No
Jev or Workers AI call was made, there was no network access, no secrets were used, and nothing
live was touched. Nothing is wired into `env.ts` or any service. That wiring is WP-8E's job
(listed below).

## What shipped, mapped to the plan

| Plan item | Shipped |
|---|---|
| §7 / §1 version pin ≥ 1.14 | `worker/src/ai/jev.ts`. The configured model must be an exact `jev-X.Y.Z` ≥ 1.14.0 (default `jev-1.14.0`, the same pin as `second_opinion.py`). `jev-latest`, `jev-preview`, `jev-1.14` and `jev-1.13.x` are refused when the client is built. The response's `model` echo must parse and be ≥ 1.14, otherwise the call throws `JevError("version")`. The ledger still records that call's token counts, because it was billed |
| §1 image opt-in header | `TypeSafe-Danger-Zone-Images: true` is sent on every request that carries an image, and only on those. Text-only requests (assisted entry) omit it |
| §7.3 asset keys | The default key is `crypto.randomUUID()`, and the generator is injectable. `assertAssetKeySafe` runs before any network call or ledger row. It requires the key to be ≥ 32 chars, to appear in no question text (ids, instructions, option keys, option descriptions, Noul criteria), and to appear exactly once in the serialised state |
| §7.3 each image in the state once | The request shape allows one image per call. The client writes it into the state at one field it names, refuses that field if the caller's state already has it, and puts one entry in `assets` |
| §7.3 batched questions per candidate set | One request carries the whole question batch for a candidate set: the Choice chunks plus their companions, with the state and image read once. See `capShortlist` / `buildIdentificationQuestions`. A chunk whose editions all read the same on the copyright page gets no Choice (the options could not be told apart), only its Noul, as a single-edition chunk does |
| §7.3 Choice over candidates, no raw Locate | Only Choice and Noul are offered. Box/Locate is not implemented, because no flow may depend on raw Locate. Score is not implemented either (A6) |
| §7.3 never gate on returned confidence | `confidence` is dropped from the typed answers, so no caller can read it. Choice probabilities and Noul values are kept |
| §7.3 pair "which" with "is it there at all" | `buildIdentificationQuestions` pairs each candidate Choice chunk with a Noul asking whether the page is one of these editions. `discriminatingQuestionsFor` pairs the flow (b) Choice with its companion Noul (`has_<field>`) |
| §7.3 point at printed text | Edition descriptions and options name the printed publisher, year, ISBN, edition statement, printing line and 统一书号. They never use position or colour, and a test asserts that |
| `ai_runs` ledger | Both clients call `startRun` before the provider call and `finishRun` after it (`worker/src/ai/runs.ts`, reused, not copied). That gives one row per ask, with `provider`, the pinned `model`, `kind`, `listing_id`, `parent_run_id`, the request as input (image bytes replaced by a size, API key never present) and `input_tokens` / `output_tokens`. A failure finishes the row as `error` and throws. It is never returned as an answer |
| Timeouts, retries, error mapping | `AbortController` timeout (default 20 s). Retries apply only to retryable failures (timeout, network, 429, 5xx; default 1 retry, so `attemptsPerCall` = 2). Error mapping: 401/403 → `auth`, 402 → `payment`, 429 → `rate_limited`, 413 or a context/token message → `context_limit`, 5xx → `server`, other 4xx → `bad_request`, plus `malformed`, `version`, `invalid_request` and `config`. A pre-send token estimate refuses requests above the 64,000-token limit from §7.3 |
| §7.4 vision fallback, same interface | `worker/src/ai/vision.ts`. It implements the same `TypedQuestionClient` (`ask(AskRequest) → AskResult`) over the existing `AI` binding type. A compile-time test proves `Env["AI"]` fits. Each ask makes one `AI.run`, carrying the whole batch and the image once. Choice answers map to `{choice, probabilities: null}` and Noul answers to 1 or 0. `calibrated` is false, and invalid or missing answers are listed in `unanswered`, never coerced to "no". A parity test runs both clients on one identical `AskRequest` |
| §7.3 cap under 50 subrequests | `worker/src/identity/shortlist.ts` `capShortlist`. The arithmetic is below and also in the file header |
| §7.2 (b) self-questioning shortlist | `pickDiscriminatingQuestion(candidates, {exclude?})` is pure. It returns the field, `expectedRemaining`, options naming printed text (with ASCII option keys), an EN and ZH question, the EN and ZH companion, the unknown-value editions and every field's score. It does not need an image, so the same output serves assisted entry. `discriminatingQuestionsFor` renders it as Jev or vision questions |
| Fixture | `worker/src/identity/__fixtures__/shortlist-editions.json` (6,991 bytes). It holds 4 real groups from `slice_editions.parquet` / `slice_works.parquet`: EN *The Light That Failed* (7 editions), ZH *Hong lou meng* (4 editions, one titled 紅樓夢), *The Bayonet* (one publisher, years differ) and *[Publications]* (4 editions identical on every copyright-page field). Extracted read-only by `scratchpad/wp8c/extract_fixture.py` (duckdb, data venv). That script is kept out of the repo, because it is outside this WP's owned paths |

### Budget arithmetic (§7.3)

```
B = 50 subrequests (Workers Free)   R = 20 reserve (Hyperdrive, photo storage, OL/cover lookup, slack)
A = attempts per call = 1 + retries (2)   F = 2 if the vision fallback may follow a failed Jev flow (default)
K = options per Choice (8)          Q = questions per request (16)
chunks(n) = ceil(n/K)   questions(n) ≤ 2·chunks(n)   requests(n) = ceil(chunks(n) / floor(Q/2))
            (floor(Q/2) chunks are packed per request; for even Q this equals ceil(2·chunks/Q))
worst(n)  = (requests(n) + 1) · A · F        (+1 = the flow (b) follow-up)
invariant: worst(kept) ≤ B − R
```

The hard cap is 20, which mirrors `LIMIT 20` in `pathb.ts` `candidateRows`: blocking never yields
more. With the defaults, 20 candidates give 3 chunks, 6 questions and 1 request, so worst =
(1+1)·2·2 = **8 of 30**. With tight parameters (K = 2, Q = 2) the cap binds and keeps 12 of 20
(worst 28). In that case `capBinds = true`, and §7.3's remedy applies: the browser sequences
further calls. If even one candidate cannot fit, `capShortlist` throws.

### Flow (b) scoring

The prior is uniform over candidates. For field f, let c_v be the number of editions with value v,
z the number with the field unknown, and n the total:
`E(f) = (Σ_v c_v·(c_v + z) + z·n) / n`. An edition with an unknown value survives every answer.
If it is the true edition, nothing is excluded, which is the conservative case. The picker takes
the minimum E, and a field qualifies only if E < n. Ties break in the fixed order edition
statement, printing line, publisher, year, ISBN, 统一书号, pages. Pages come last because the page
count is not printed on the copyright page. Values are normalised with existing helpers:
`normalizeForAgreement` for the publisher, `canonicalISBN13`, `normalizeUbn`, and
`extractEditionStatementLite` from `pathb.ts` for the edition statement (taken from an explicit
statement when one is known, otherwise from the title). Results on the fixtures: EN → publisher
(E = 1 of 7). ZH → publisher (E = 1; year scores 2.5 because one value is unknown). Bayonet → year
(E = 1; publisher scores 5). The identical group → `null`, so no question is asked and the review
band handles it.

## API assumptions (every one; built without network)

No live docs were read: the brief forbids all network access. The TypeSafe skill points to the
live docs as the source of truth, and the shape here comes from offline evidence instead. The
2026-11-10 live-test scripts and raw responses (`research/jev-test-2026-11-10/run.mjs`, `run2.mjs`,
`results.json`) are absent from the tree but present in commit
`ec3f8c2f8d03e67baaf59e46496a2f8735544985`, and were read with `git show`. That commit is a local
stash index commit ("index on feat/supabase-and-cloudflare: 51fe92e", 2026-11-15) in the owner's
clone; it was never pushed, so reviewers cannot fetch it. Until those files are committed to the
repo (outside this WP's owned paths, so left to the owner or the docs pass), A1–A3 rest on
evidence only the owner's clone holds, and WP-8D confirms them against live responses. The other source is the payload in `scripts/catalogue/second_opinion.py` `jev_ask`.
`jev_ask` shells out to a VM helper (`~/workspace/custom-connectors/custom.typesafe/bin/jev_ask.py`)
that is **not in this repo**, so its transport could not be inspected.

| # | Assumption | Evidence / risk |
|---|---|---|
| A1 | Endpoint `POST https://api.typesafe.ai/v1/systemone`, `Authorization: Bearer <key>`, JSON body `{model, state, questions, assets?}` | `run.mjs` / `run2.mjs` (worked live 2026-11-10) |
| A2 | Image asset = `assets[<key>] = {type: "image", format: "png"\|"jpg", data_base64}`, referenced by a state field whose value is the key | `run.mjs` / `run2.mjs`. `jpg` was observed as the format string. `jpeg` was not tried |
| A3 | Response `{model, usage: {input_tokens, output_tokens}, answers: {<id>: {type, choice, confidence, probabilities}\|{type, noul}}}` | `results.json` raw entries |
| A4 | Choice option keys are safe as `[a-z0-9_]+`, and the client refuses others | Observed keys were all of that form. Whether the vendor accepts non-ASCII keys is unknown, so ZH values get an ASCII slug or an FNV hash key, and the printed text goes in the description |
| A5 | Questions per request: default 16 (a parameter) | The test used up to 8. The vendor maximum was not verified |
| A6 | Score is not implemented | Its request and response shape were not observed. The skill says to leave out version-dependent details rather than guess them |
| A7 | HTTP status meanings: 401/403 auth, 402 payment, 413 or a context message means context limit, 429 rate limit | Only 401 is handled in `run.mjs`. The rest is a conventional mapping, so treat it as a guess until WP-8D sees real errors |
| A8 | Token estimate: chars/3 plus about 4,000 per image, against a 64,000 limit | §7.3 (3,800 tokens per 1,200-px image, 64k request limit). This is a coarse guard, not billing |
| A9 | The Workers AI vision response carries `usage.{prompt_tokens, completion_tokens}` | Not in the `workers-types` output type (only `response`, `tool_calls`). Read defensively, and NULL tokens are logged when absent. `neurons` is always NULL |
| A10 | Llama 3.2 vision needs a one-time licence acceptance per account (`{prompt: "agree"}`) | From memory of the Workers AI model page, not re-verified. The client never sends it, because accepting terms is an owner action |
| A11 | Every model call (Jev fetch or `AI.run`) counts against the same 50-subrequest limit | This is the conservative reading. If binding calls count separately, the budget only loosens |
| A12 | Image input on Choice/Noul is vendor-labelled *experimental* (§1) | The plan's posture holds: Jev is a measured component, and WP-8D decides |

## Deviations from the plan text

1. **No Score.** §7.2 says "Choice/Score". Only Choice and Noul are built (A6). Adding Score later
   means one more variant in `TypedQuestion` and `parseJevAnswers`.
2. **Candidate type.** The brief asks for the existing `pathb.ts` types. `CandidateRow`, which has
   publisher, year, pages and language, is not exported, and `RankedCandidate` lacks those facets.
   `ShortlistEdition` is therefore a composition: `Pick<RankedCandidate, editionId | editionTitle |
   isbn13>` plus `Pick<ListingForPathB, publisher | pageCount | unifiedBookNumber>`, `publishYear`
   (the `CandidateRow` name) and the optional `editionStatement` / `printingLine`. It is not a
   parallel copy, but it is also not a single imported type (see Needs).
3. **Edition statement in serving is title-derived.** `ref_editions` has no `edition_name` column,
   although the OL `edition_name` is in the slice. In serving, the edition-statement field
   therefore splits only when titles carry the statement. The fixture keeps `edition_name` as
   `editionStatementRaw` to show what the column would add.
4. **Printing line and 统一书号 are data-empty** in reference data, the same situation as PR 7
   deviation 3. The picker supports both fields, and they cannot win until a source fills them.
   Flow (a)'s facet write (WP-8E) is that source.

## Test tallies (final head)

| Suite | Baseline (`8f70953`) | WP-8C head |
|---|---|---|
| npm test (vitest) | 293/293 (25 files) | **343/343 (28 files)**: +50 (jev.test 24, vision.test 6, shortlist.test 20: 18 at round 1, + the odd-Q test, + the identical-editions test) |
| Worker typecheck (`npm run typecheck`) | clean | **clean** |
| `test_pathb.py` | 28/28 | **28/28** |
| `test_benchmarks.py` | 8/8 | **8/8** |
| `test_reembed_books.py` | 9/9 | **not run**: collection fails in this environment (`ModuleNotFoundError: dynamic_credentials`, a VM-only module). This WP touches no Python |
| Root build + zero-`localhost` check | green | **not run by the build agent**: `npm run build` runs `frontend ci` and fetches `protoc` over the network, which this WP's no-network rule forbids. Run afterwards outside that rule: by the owner at `90b2eed` and by the reviewer at `90b2eed` and `949ea70`, green, bundle unchanged at 2850.47 KiB / gzip 694.33 KiB. No frontend file changed |
| PR 5/6/7 Postgres gates | 17/17 · 19/19 · 11/11 | **not run**: no SQL touched |
| Catalogue selftest | 27 PASS / 1 WARN | **not run**: no catalogue code touched |

## Review follow-ups (round 2, non-blocking)

| Item | Done |
|---|---|
| Odd-Q `requestCount` undercount (round 1 should-fix) | Fixed in `949ea70`, with odd-Q tests |
| Header and log formula still said `ceil(questions/Q)` | Updated in the `shortlist.ts` header and above to `ceil(chunks / floor(Q/2))` |
| A chunk of identical editions still got a Choice | Fixed: `buildIdentificationQuestions` skips the Choice when every description in the chunk is identical, keeping the Noul. Test on the `publications_no_split` group |
| Live-test evidence not retrievable | Full SHA recorded and its nature stated (API assumptions). Committing the files is outside 8C's paths: left for the owner or the docs pass |
| Score not implemented | Unchanged. Whether the §7.4 rule needs Score answers is 8A's pre-registration to decide, before 8D runs: left for 8A / the docs pass |
| §16.3 Owns row does not name the fixture path | Plan §16 is not 8C's file: left for the docs pass |
| Stale counts and root-build wording | Tallies, status line and PR body refreshed |

## Visual

WP-8C is machinery only (clients, a pure planner and a pure question picker), with no
user-visible surface. Under the PR 7 precedent, no visual is staged, and this paragraph is the
disclosure.

## Needs from other WPs

- **WP-8E (wiring):** add `TYPESAFE_API_KEY` (secret, O2) and an optional `JEV_MODEL` var
  (default `jev-1.14.0`) to `env.ts`. Build `createJevClient({apiKey, model, fetch, db})` and
  `createVisionClient({ai: env.AI, db})` per request. Pass `attemptsPerCall` into
  `capShortlist({attemptsPerCall})` so the budget matches the client. Wire flow (b)'s wording into
  the SPA. Flow (a) should write the printing line and 统一书号 it reads, which fills deviation 4.
- **Owner of `worker/src/db/pathb.ts` (no WP owns it today):** export `CandidateRow`, or carry
  `publisher` / `publishYear` / `pageCount` / `language` on `RankedCandidate`, so ranked candidates
  feed `capShortlist` and `pickDiscriminatingQuestion` directly.
- **Reference schema (future migration):** carry OL `edition_name` in `ref_editions` so the
  edition-statement field can split in serving (deviation 3).
- **WP-8D:** run both clients on identical `AskRequest`s. Confirm A2, A5, A7 and A9 against real
  responses, then record them here or in RESULTS.md.

## Parked owner-gated items

1. TypeSafe credit and key (O1/O2). No call was made.
2. Llama 3.2 vision licence acceptance (A10), if confirmed.
3. Flow (b) in assisted entry (§16.4 item 6) needs the owner's nod as a UI change. The picker is ready.

## Owner questions

1. Default reserve: 20 of 50 subrequests for non-model work. Is that right for the photo flow
   (Hyperdrive + storage + optional OL lookup)?
2. Should a failed Jev flow fall back to vision automatically inside the same invocation
   (`fallbackEnabled`, default true, which doubles the worst case), or should the user choose?
