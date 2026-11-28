# WP-H1 build log — hygiene: duplicate helpers and a dead dependency

**Status: merged** into `feat/worker-native-route-b` as PR #82, merge `a66ac8b`, 2026-11-25.

Branch `feat/p4-wp-h1`, cut from `8f70953` (`docs/p4-status-dispatch`
= `feat/worker-native-route-b` @ `4cbbc31` + one docs commit). Built
2026-11-25. Pushed as PR #82 (head `6d316f0`); no live
system touched.

## Scope vs plan

Governing text (§16.3 H1 row): *"Collapse the duplicates found on
2026-11-25. The ISBN-13 check digit and canonicalisation exist three
times in Python … the seed scripts import the catalogue one. The Workers
AI REST client exists twice …; keep one. Drop the dead
`@cloudflare/containers` dependency … The TS `canonicalISBN13` stays."*
Gate: *"No behaviour change, and it is proven: catalogue selftest (incl.
`test_isbn_unit`) and the seed gate give identical counts;
`test_reembed_books.py` 9/9; `npm ci` + build + `npm test` green with
the dependency gone."* See also §16.4 item 13.

**Completion claim, worded exactly:** all three duplicate families are
collapsed, and old-vs-new equivalence is proven by direct comparison
(numbers below). The seed gate (`scripts/seed/run_gate.sh`) and the
data-dependent parts of the catalogue selftest were **not run** (see
"Not run"). In their place, the loader's whole row build was compared
old-vs-new on the real slice: every row is identical.

## What shipped, mapped to the plan

| Plan item | Shipped | Commit |
|---|---|---|
| ISBN ×3 → 1 | New `scripts/catalogue/isbn.py` (standard library only): `clean_isbn`, `_isbn13_check_digit`, `is_valid_isbn13`, `is_valid_isbn10`, `isbn10_to_isbn13`, `canonicalise`, `_CLEAN_RE`. `build_isbn_map.py` re-exports all seven names, so `from build_isbn_map import canonicalise` (used by selftest, test_benchmarks, and WP-8A's scorer) is unchanged. `load_slice.py` and `generate_synthetic.py` import `isbn.py` directly, which keeps duckdb out of the seed scripts (checked: importing either seed module loads neither `duckdb` nor `build_isbn_map`). Every name the old seed copies defined is still importable from them (`spot_joins.py` and WP-L1 import from `load_slice`) | `d1c8715` |
| Workers AI REST ×2 → 1 | `embed_works.embed_batch(texts, account_id=None, model=None)` is the one client. The defaults are read at call time, so every existing caller (`pathb.py`, the F7 probe) is unchanged. `reembed_books.py` drops its own urllib client and `API_BASE`. Its `embed_batch(account_id, texts)` now delegates to the shared client and returns the same `(vectors, result.meta)`. The surrogate credential call (`add_surrogate_to_request(req, "custom.cloudflare", allowed_hosts=["api.cloudflare.com"])`) is unchanged and is now made once, in `embed_works`. `test_reembed_books.py` did not need to change | `a65589a` |
| Dead dependency | `npm uninstall @cloudflare/containers`. npm made the lockfile change (−7 lines), not a hand edit. `git grep` found no importer anywhere in code | `bfaafad` |

## Proofs

### 1. ISBN — old (8f70953) vs new, function by function

The harness loads the three files exactly as they were at `8f70953` (via
`git show`) as temporary modules. It calls each old function and its new
counterpart on the same inputs and compares the return value, or the
exception type when a call raises.

Inputs:
- **17,479** ISBN-10/13 strings from `parquet/slice_editions.parquet`
  (20,000 editions).
- **24,183** adversarial strings, made up of:
  - 41 hand-written cases: hyphens, spaces, tabs, NBSP, Unicode hyphens,
    `X`/`x`/full-width `ｘ`/Roman `Ⅹ` check digits, too short/long,
    letters, `O` for `0`, full-width digits and hyphens, Arabic-Indic
    digits, superscript `²`, an `ISBN ` prefix.
  - 20,000 random strings over `0-9 X x - space tab`, length 0–16
    (seeded, reproducible).
  - Every single-digit corruption, re-hyphenation and lower-cased form
    of 300 slice ISBNs.

| Function (old ↔ new) | Compared | Mismatches |
|---|---:|---:|
| build_isbn_map `clean_isbn` / `canonicalise` | 41,662 each | 0 |
| build_isbn_map `is_valid_isbn13` / `is_valid_isbn10` | 83,324 each | 0 |
| build_isbn_map `isbn10_to_isbn13` · `_isbn13_check_digit` | 7,528 · 15,795 | 0 |
| load_slice `clean_isbn` / `canonicalise` | 41,662 each | 0 |
| load_slice `is_valid_isbn13` / `is_valid_isbn10` | 83,324 each | 0 |
| load_slice `isbn10_to_isbn13` · `_isbn13_check_digit` | 7,528 · 15,795 | 0 |
| generate_synthetic `clean_isbn` · `canonicalise10` · `_isbn13_check_digit` | 41,662 · 7,528 · 15,795 | 0 |
| generate_synthetic `hyphenate13` (untouched control) | 16,286 | 0 |
| **Total** | **627,861** | **0** |

Row level, on the real slice (pure Python, no database):
`load_slice.build_rows` old vs new is **identical** (JSON of every row
set). The counts are authors 5,070 · works 4,993 · editions 20,000 ·
aliases 21,597 · isbn_index 13,940 · projection 4,993 · rejected ISBNs
29. They equal §16.1's live counts. `generate_synthetic.pick_from_parquet`
is identical too (`('010863096x', '/books/OL10001810M')`,
`'/books/OL13526621M'`).

Unit tests:
- Catalogue selftest `test_isbn_unit`: PASS (16 cases).
- `test_benchmarks.py` **8/8** (baseline 8/8).
- `test_pathb.py` **28/28**.

### 2. Workers AI client — mocked transport, old vs new

The proof patches `urllib.request.OpenerDirector.open`, which both
`urlopen()` (old reembed) and `build_opener()` (embed_works) go through.
No network is used. The VM-only `dynamic_credentials` module is replaced
by a local stub in scratch space that records its calls; no credential
exists or is added.

For each case below, the captured URL, method, body, Content-Type,
surrogate call (connection and allowed hosts), and the return value are
all identical old vs new:

| Case | Requests | Identical |
|---|---|---|
| `embed_works.embed_batch(texts)` | 1 / 1 | yes |
| `embed_works.verify_token()` | 1 / 1 | yes |
| `embed_works.assert_model_identity()` (timestamp excluded) | 1 / 1 | yes |
| `embed_works.cf_call(…)` in `second_opinion`'s call shape | 1 / 1 | yes |
| `reembed_books.embed_batch("acct-123", texts)` | 1 / 1 | yes |

`second_opinion` imports and uses the same `embed_works` module.
`reembed_books.py` no longer contains urllib or a surrogate call of its
own. `test_reembed_books.py` gives **9/9** (baseline 9/9, run with the
same stub, because the real module exists only on the VM).

### 3. Dependency

| Check | Before | After |
|---|---|---|
| `npm ci` | ok | ok |
| `npm test` | — | **293/293, 25 files** (= §16.5 baseline) |
| worker typecheck | — | exit 0 |
| `npm run build` (VITE_API_URL=same-origin) | exit 0 | exit 0; 0 files in `frontend/dist` contain `localhost` |
| `wrangler deploy --dry-run` Total Upload | 2850.47 KiB / gzip 694.33 KiB | **2850.47 KiB / gzip 694.33 KiB** |

The upload size is unchanged, as expected: nothing imported the package,
so it was never bundled. The gain is a smaller install and audit
surface, not a smaller Worker.

## Kept on purpose

- **`worker/src/identity/isbn13.ts` `canonicalISBN13`** — the sanctioned
  cross-language serving mirror (§16.5), held equal by parity tests. It
  is not a duplicate and was not touched.
- **`generate_synthetic.hyphenate13`** — unique (formats a canonical
  ISBN-13 for the hyphenated archetype listing). Kept.
- **`generate_synthetic.canonicalise10`** — deliberately skips checksum
  validation (its callers check membership in `isbn_index`). It is now a
  one-line wrapper over `isbn10_to_isbn13`, with unchanged semantics.

## Deviations and findings

1. **The seed copies were not verbatim: they lack NFKC.** PR 1 v3
   (`705d5d2`, #72 R1) added NFKC normalisation to `build_isbn_map.clean_isbn`.
   The seed ports predate that fix and never received it — exactly the
   failure mode §16.4 item 13 describes. Making the seeds import the
   catalogue function as-is would have changed behaviour on 6 of the
   24,183 adversarial inputs: full-width digits and hyphens, `ｘ`, `Ⅹ`,
   `²`. To honour "no behaviour change", `isbn.py` takes a keyword-only
   `nfkc` flag (default `True`), and the seed modules pass `nfkc=False`.
   The logic is single-sourced, and the drift is now visible as one
   argument. **Owner decision:** switching the seeds to NFKC means
   deleting `nfkc=False` in two places. On the slice it changes **0 of
   17,479** ISBNs, so seed counts would be identical.
2. **`reembed_books.py` gains the shared client's transport hardening.**
   This changes only non-success paths. The success path (URL, method,
   body, Content-Type, credential call, return value) is proven
   identical. What differs:
   - The request now also sends `User-Agent` and `Accept` headers.
   - Redirects are refused.
   - Requests time out after 120 s.
   - An HTTP error arrives as `RuntimeError("Workers AI call failed: HTTP …")`
     instead of `urllib.error.HTTPError`. Either way the job aborts, since
     nothing catches it.
   - A response whose vector count differs from the text count now
     raises. Before, `zip` silently left the trailing rows unembedded.
3. **Latent, unchanged, reported only:** `reembed_books.main` sums
   `meta.get("input_tokens")`. But Workers AI reports tokens as
   `cost_metric_value_1` (see `embed_works`' usage parsing), so the
   job's `ai_runs.input_tokens` would likely record 0 (neurons are
   unaffected). Not fixed here (no behaviour change). It belongs in the
   PR that next runs the re-embed (L1/L2).
4. **Latent, unchanged, reported only:** the seed `canonicalise` (old
   and new alike) raises `ValueError` on a superscript digit such as
   `030640615²`, because `str.isdigit()` accepts it but `int()` does not.
   The NFKC path maps it to `2`. Adopting finding 1 removes this case.
5. The root `package.json` `description` still mentions "the Go and AI
   containers". This was left alone as wording outside H1's remit.
6. The worktree was created at `eff1c5d` (main), not the dispatched base.
   The branch was reset to `8f70953` before any work began.

## Test tallies (final head)

| Suite | Result |
|---|---|
| ISBN old-vs-new equivalence | 627,861 compared, 0 mismatches |
| `load_slice.build_rows` + `pick_from_parquet` old-vs-new | identical |
| Workers AI client old-vs-new (mocked) | 5/5 cases identical |
| catalogue selftest `test_isbn_unit` | PASS |
| `test_benchmarks.py` | 8/8 |
| `test_pathb.py` | 28/28 |
| `test_reembed_books.py` | 9/9 (local `dynamic_credentials` stub) |
| `npm test` | 293/293 (25 files) |
| worker typecheck | pass |
| root build | pass, 0 `localhost` files |
| wrangler dry-run | builds; 2850.47 KiB / gzip 694.33 KiB (unchanged) |

Environment: Python 3.12.14 (scratch data venv), Node 26.13.1, npm 12.2.2.

## Not run

- **Seed gate `scripts/seed/run_gate.sh`** — not run. It needs Postgres
  with pgvector ≥ 0.8 (absent on this machine) and the VM data dir with
  its `venv/`. The pure-Python `build_rows` comparison above covers
  everything the ISBN change can reach in the loader.
- **Catalogue selftest, data-dependent tests** (line counts, golden rows,
  slice trace, benchmarks sanity, idempotency) — not run. They need the
  raw dumps and the full parquet set, and the script writes
  `out/selftest_results.json` into the data dir, which is read-only
  here. Only `test_isbn_unit` was run, directly.
- **PR 5/6/7 Postgres gates** — not run; no SQL was touched.

## Needs from other WPs

- None blocking. WP-8A can keep `from build_isbn_map import canonicalise`.
  WP-8D's "one shared client" is `embed_works.embed_batch` /
  `embed_works.cf_call`. WP-L1 can import from `load_slice` as planned.
  If L1 runs the re-embed, finding 3 is worth fixing there.
- §16 / `make_dispatch_visuals.py` state change for the docs pass:
  H1 → built, awaiting review.

## Parked owner-gated items

- Finding 1: whether the seed path adopts NFKC.
