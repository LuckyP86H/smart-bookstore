# Deploying to Supabase + Cloudflare

> **Act 1 status (updated PR 5, §12 decision 12 — containers out):**
> the Worker now serves the ConnectRPC surface (`/bookstore.v1.*`)
> natively and the container declarations are REMOVED from
> `wrangler.jsonc`. `/api/*` answers **501 until Act 2**. The Go and
> Python container descriptions below are the pre-Act-1 / local
> architecture and the Act 2 differential oracle — the Dockerfiles
> and sources stay in the repo, but no container is deployed from
> this branch. The Route B sections at the bottom of this file carry
> the current Worker-native deploy facts.

| Piece | Where it runs | Why |
|-------|---------------|-----|
| Postgres + pgvector (catalog, accounts, sales, embeddings) | **Supabase** | Managed Postgres with pgvector; schema lives in `supabase/migrations/` |
| React frontend (static) | **Cloudflare Workers Static Assets** | Served from the edge, no server |
| Go backend (ConnectRPC + `/api/ai/*`) | **Cloudflare Container** (pre-Act-1; removed in PR 5 — see the status note above) | Keeps the Go code as is |
| Python AI service (embeddings + LLM calls) | **Cloudflare Container** (private; pre-Act-1, as above) | Reachable only from the Go backend, never from the internet |
| LLM | **Ollama Cloud** | Chosen by `LLM_MODEL`; any LiteLLM provider works with a one-line change |

One Worker (`worker/src/index.ts`, configured by `wrangler.jsonc`) fronts everything: it serves `/bookstore.v1.*` natively (Route B), answers `/api/*` with 501 until Act 2, and every other path is served from the static build. Because the site and API share one hostname, there is no CORS setup and no hard-coded API URL (`VITE_API_URL=same-origin` at build time).

## One-time setup

1. **Supabase connection.** In the Supabase dashboard open **Connect → Session pooler** and confirm the host and user match `DB_HOST` and `DB_USER` in `wrangler.jsonc` (user looks like `postgres.<project-ref>`). Use the pooler, not the direct host: the direct host is IPv6-only. Edit the two values in `wrangler.jsonc` if they differ.
2. **Database password.** Set or reset it under **Project Settings → Database**. Use a strong one. Do not put it in the repository.
3. **Cloudflare Worker `smart-bookstore` → Settings → Build:**
   - Root directory: `/`
   - Build command: `npm run build`
   - Deploy command: `npx wrangler deploy` (**`npx`**, not `npm`; `npm wrangler deploy` is not a command)
   - Version command: `npx wrangler versions upload`. This is the command for builds of non-production branches. It uploads a preview version of the Worker without making it live. (Pre-Act-1 it also did not build or roll out container images; since PR 5 there are no container declarations to roll out.)
   - Production branch (Settings → Build → Branch control): the branch you want live. To deploy from `feat/supabase-and-cloudflare`, either set it as the production branch temporarily or merge to `main`.

   **Why one Root directory, not one per service:** a Worker has exactly one build, and Root directory is a single path (semicolons are not supported). This repo is one Worker, so `/` is right. The build command builds the frontend and the Worker bundle; since PR 5 (containers out) `npx wrangler deploy` builds no container images — pre-Act-1, Wrangler built the Go and AI images from `backend/Dockerfile` and `ai-service/Dockerfile` at this step.
4. **Cloudflare Worker → Settings → Variables and Secrets.** Add these as type **Secret**:
   - `DB_PASSWORD`: the Supabase database password
   - `OLLAMA_API_KEY`: your Ollama API key
   - `GOOGLE_BOOKS_API_KEY` (optional): enables ISBN lookup quota
5. Push to the production branch. Since PR 5 (containers out) the deploy is Worker-only — no container images are built. (Pre-Act-1, the first deploy built both container images and the containers could need several more minutes after the Worker URL went live.)

Containers required the **Workers Paid** plan; that requirement went away with the container declarations in PR 5 — the Worker deploys on the Free plan (see the Route B P2 section for the standing Free-plan decisions).

**Do the setup above before the first deploy.** A build that runs with the placeholder settings fails immediately (for example, the default `*` deploy command dies with `LICENSE: not found`), and one without the secrets deploys but cannot reach the database. Watch the first deploy: the pieces that can only be proven live are the TLS handshake to the Supabase pooler and the Hyperdrive connection path.

## Check it works

Replace the host with your Worker URL.

```bash
# Frontend (HTML)
curl -sI https://smart-bookstore.<subdomain>.workers.dev/ | head -1

# Backend + database: expect 200 (served natively by the Worker)
curl -s -X POST https://smart-bookstore.<subdomain>.workers.dev/bookstore.v1.CustomerService/GetAvailableBooks \
  -H "Content-Type: application/json" -u customer:password -d '{"page":1,"pageSize":10}'

# Wrong password: expect 401
curl -s -o /dev/null -w "%{http_code}\n" -X POST https://smart-bookstore.<subdomain>.workers.dev/bookstore.v1.CustomerService/GetAvailableBooks \
  -H "Content-Type: application/json" -u customer:wrong -d '{}'

# AI service: expect 501 until Act 2 (containers out since PR 5;
# the private Go → AI hop it used to check no longer exists)
curl -s https://smart-bookstore.<subdomain>.workers.dev/api/ai/health
```

The seeded accounts (`customer`, `merchant1`, `merchant2`) are created on first backend start with bcrypt-hashed passwords. Change those default passwords before sharing the site.

## Loading book data

The database starts empty. After deploy, add books as a merchant in the UI, or run `scripts/seed-data.sh` and `scripts/generate-embeddings.sh` against your Worker URL (they target `localhost` by default; point them at the Worker URL first).

## If something fails

- **Worker logs:** Cloudflare dashboard → Worker → **Logs** (observability is enabled).
- **Database errors in the backend log:** re-check the pooler host and user, the password secret, and `DB_SSLMODE=require`.
- **`/api/ai/health` returns 501:** expected until Act 2 — the AI containers are out (PR 5) and `/api/*` is not served yet. (Pre-Act-1 this check meant the AI container was still starting.)
- **Build fails downloading `protoc`:** `frontend`'s `generate` script fetches `protoc` with `curl` and `unzip`; the build image needs both.

## Changing the LLM provider

Applies to the local / Act 2 container stack (the cloud Worker serves no LLM calls in Act 1): edit `LLM_MODEL` in `wrangler.jsonc` (for example `gpt-4o-mini`) and add that provider's key as a secret (`OPENAI_API_KEY`). The AI container only receives the variables listed in `worker/src/index.ts`, so add the new key name there too.

## Who owns the schema

In Supabase the tables come from `supabase/migrations/`, so the Worker sets `DB_INIT_SCHEMA=false` and the Go backend does not run its own `CREATE TABLE` / index DDL. The local compose database has no migrations, so it keeps the default (`true`) and the backend creates the tables on startup. Seeded accounts are created either way.

## Upgrading an existing local database

Passwords are now stored as bcrypt hashes. A `stores` row created before this change holds a plaintext password, so that account's logins fail with a server error (the backend log says `not a valid bcrypt hash`). Reseed it: run `docker compose down -v` for a fresh database, or delete the old seeded rows from `stores` and restart so they are recreated hashed. The fresh Supabase database is unaffected.

## Why not Hyperdrive? (superseded by Route B)

The original reasoning: Cloudflare Hyperdrive pools Postgres connections for code running in a Worker, through a binding; the database clients were the Go and AI containers, which connected straight to Supabase's session pooler, and that pooler already does the pooling. **Route B reversed this:** the Worker is now the database client, and it connects through Hyperdrive (the P0 proof and every Route B section below run on it). The container-era reasoning is kept only as history.

## Local development is unchanged

`docker compose up` still runs everything locally against a local Postgres. Compose sets `DB_SSLMODE=disable` for that database.

---

## Route B P2 — password hashing in the Worker (draft, 2026-11-05)

> Status: implemented on `feat/worker-native-route-b` (P2). The Worker now
> verifies store passwords itself (Connect interceptor → PBKDF2 checker);
> the Go container's bcrypt check is no longer on the cloud login path.
> Design: `PBKDF2-DESIGN.md` in the Route B working notes.

### What the owner must set before the first Route B deploy

- **Secret `PASSWORD_PEPPER`** on the Worker (Settings → Variables and
  Secrets → Secret). Invent a long random value; it is the pepper for
  password records (HMAC pre-hash, record version `p=1`). It is NOT the
  database password and must never be committed. If it is ever rotated,
  add the new value as `PASSWORD_PEPPER` and keep the old one as
  `PASSWORD_PEPPER_V1` so existing records still verify; new records are
  written with the new version and old ones rehash lazily on login.
- **`PBKDF2_ITERATIONS`** is set in `wrangler.jsonc` vars (see the
  benchmark below for the value and why). It can be lowered in an
  emergency without a code change; stored records keep their own count
  and rehash upward on the next successful login.

### Seed the cloud accounts (owner-run, one time)

The cloud database starts with no `stores` rows. Create the three seed
accounts with PBKDF2 records (the Worker cannot use the Go backend's
bcrypt records — bcrypt rows deliberately fail closed in the Worker):

```bash
DATABASE_URL='postgres://postgres.<project-ref>:<DB-PASSWORD>@aws-1-ca-central-1.pooler.supabase.com:5432/postgres' \
PASSWORD_PEPPER='<the same value as the Worker secret>' \
npm run seed:cloud
```

The script is idempotent: re-running only rewrites the three seed rows'
password records (`ON CONFLICT (username) DO UPDATE`). It refuses to run
if either variable is missing. Usernames/passwords match the local seed
accounts (`merchant1`/`password1`, `merchant2`/`password2`,
`customer`/`password`) — change them after first login, as before.

**Per-database by design (plan §4.5):** the local docker-compose
database keeps bcrypt records (created by the Go backend) and the cloud
database holds PBKDF2 records (created by the seed script). Same
usernames and passwords, different record formats — neither side is
"wrong"; do not try to sync the record formats between databases.

### Login rate limiting

The Workers **rate-limiting binding** is GA and available on the Free
plan (verified live on this account, 2026-11-05 — see the benchmark
notes). `wrangler.jsonc` declares `LOGIN_RATE_LIMITER` (60 attempts per
minute per client IP, namespace 1001); it is provisioned automatically
at deploy — no dashboard step and no WAF rule needed. The Worker applies
it to `/bookstore.v1.*` and `/api/ai/chat`; over-limit requests get
HTTP 429 with `Retry-After: 60`. No code path fails if the binding is
absent (local dev): the check is a no-op without it.

### PBKDF2 benchmark (design §5) — measured 2026-11-05

Method: staging versions of the real Worker code on the throwaway
script `smart-bookstore-hyperdrive-proof` (same account), login batches
of ≥100 unknown-user requests per iteration count (the dummy-record
path — the most expensive login shape), metered CPU from the Workers
GraphQL analytics API (`workersInvocationsAdaptive`, cpuTime quantiles
in microseconds), each window read at least twice after ingestion
settled. Zero `exceededCpu` outcomes at every count. Client-observed
wall times from the test VM are network-dominated (its egress rotates
IP/colo per request) and are not the gate metric.

| Iterations | Login CPU p50 | Login CPU p95 | Login CPU p99 | Pure derivation | Verdict vs p95 ≤ 7 ms |
|---|---|---|---|---|---|
| 100,000 | ≈25–29 ms | ≈50–53 ms | ≈77–86 ms | ≈25 ms (client-wall estimate) | fail |
| 50,000 | 18.9 ms | 38.7 ms | 44.5 ms | 12.7 ms (client wall) | fail |
| 25,000 | 12.4 ms | 29.1 ms | 34.8 ms | 6.2 ms (client wall) | fail |
| 10,000 | 7.17 ms | 19.9 ms | 30.3 ms | ≈2.0 ms (metered) | fail |

Decomposition controls (same staging bundle): a trivial no-auth
endpoint costs p50 1.40 ms / p95 2.82 ms CPU, so the fixed Worker
overhead is small; the login path's cost is dominated by the PBKDF2
derivation itself plus Connect routing. Full numbers, windows, and the
measurement caveats are in the P2 report in the Route B working notes.

**Outcome: design §5.4's third outcome — stop-and-escalate.** No tested
count meets the p95 ≤ 7 ms rule, so no count is certified for the Free
plan by the design's gate. `PBKDF2_ITERATIONS` is set to **10,000**
(the design's minimum defensible count) in `wrangler.jsonc` and in the
code default.

**Owner decision, 2026-11-05: 10,000 is final on Free (option B —
stay on Workers Free).** The owner declined both alternatives the
benchmark framed: Workers Paid ($5/mo), and running 100,000 on Free
while relying on the unenforced CPU limit documented below. A
same-day re-benchmark (same staging method, same account) closed the
remaining question — whether a *lower* count could meet the gate:

| Iterations | Login CPU p50 | Login CPU p95 | Login CPU p99 | Verdict vs p95 ≤ 7 ms |
|---|---|---|---|---|
| 1,000 | 4.78 ms | 20.6 ms | 26.0 ms | fail |
| 5,000 | 4.55 ms | 21.7 ms | 33.5 ms | fail |

The p95 is flat across the low end (1k / 5k / 10k ≈ 20.6 / 21.7 /
19.9 ms): the login path's tail cost is fixed Worker/Connect
overhead, not the derivation (pure derivation scales from ≈2.0 ms at
10,000 to ≈1.0 ms at 5,000 and ≈0.2 ms at 1,000). Lowering the count
therefore buys ~0 ms at p95 and only weakens the hash — so 10,000
stands. The ≤ 7 ms gate remains unmet on Free; that is an accepted,
documented trade-off, with the pepper and the 60/min/IP login rate
limiter as the compensating controls (design §5.4 outcome (b)), and
login-error rates need watching after deploy. If the project ever
moves to Workers Paid, the question disappears: the CPU limit becomes
30 s, and `PBKDF2_ITERATIONS` flips to `100000` with no code change.

Two measured facts frame that decision. First, the feared failure mode
did **not** occur: zero `exceededCpu` outcomes and zero errors at every
count — even 100k logins with CPU p99 ≈ 86 ms were served normally, so
the documented 10 ms Free CPU limit was not observed to be enforced on
this account on 2026-11-05. Second, that leniency is not a guarantee:
if Cloudflare enforces the documented limit, logins costing more than
~10 ms CPU would start failing, which is why the count stays at the
floor. Do not raise it on Free without re-running this benchmark. (The staging batches also confirmed
wrong-password and unknown-user responses are indistinguishable —
identical 401 status and body; the §10.5 statistical wall-time check
could not be resolved from the test VM because its egress rotates
IP/colo per request, so the one-derivation-per-attempt property is
carried by the unit tests instead.)

Also verified live during the benchmark: the 100,001-iteration cap —
`deriveBits` on workerd throws `NotSupportedError` ("iteration counts
above 100000 are not supported"), and the auth code refuses such records
before any derivation (`auth_record_iterations_above_cap`); and the
full login flow (correct/wrong/unknown + lazy rehash of a
1,000-iteration record up to the target) against a fixture checker on
the staging deploy. The owner-seeded live login remains a post-seed
check (run the seed script, then the "Check it works" curls above).

## Route B P3 — write endpoints + purchase/checkout parity (2026-11-05)

> Status: implemented on `feat/worker-native-route-b` (P3). All six write
> RPCs are now served by the Worker; nothing under `/bookstore.v1.*`
> answers Unimplemented any more. Behaviour mirrors the Go backend
> (`backend/db/database.go` + the two service files) statement for
> statement, including its quirks — the Go stack stays the local runtime,
> so anything the Worker "improved" silently would be a parity break.

### What was implemented, per RPC

| RPC | Parity notes |
|---|---|
| `AddBook` | Upsert on `(store_id, isbn)`: re-adding an ISBN updates the row in place (id, `total_sold`, `average_rating`, `created_at` preserved). `store_name` filled by the same follow-up username lookup Go runs, its error ignored exactly as in Go. |
| `RemoveBook` | Refuses books with any sales history (`cannot delete book with sales history`); ownership is a predicate in the DELETE itself, so a foreign or missing id both surface `book not found or unauthorized`. (TS reads the deleted ids via `RETURNING id` where Go reads `RowsAffected` — same count signal.) |
| `UpdateStock` | Signed delta in one guarded UPDATE scoped to the caller's store; missing/foreign book → `book not found or unauthorized`. |
| `PurchaseBook` | Real transaction (below): lock row `FOR UPDATE` → stock check → decrement + `total_sold` → sale insert. Quantity ≤ 0 normalises to 1 in the handler, as in Go. Errors: `book not found`, `insufficient stock: only N available`. |
| `CheckoutCart` | The whole cart in ONE transaction, items in request order; any failure rolls back every item — partial checkouts never happen. Empty cart → `invalid_argument` "cart is empty" before any SQL. Errors name the item: `book <id> not found`, `insufficient stock for book '<title>': only N available`. |
| `AddReview` | Rating validated (1–5) before any SQL (`invalid_argument`). Then the verified-purchase gate: no sale → `you can only review books you have purchased`. The insert is an **upsert** on `(book_id, customer_id)` — a second review updates the first (rating, text, `created_at`), it does not error. The book's `average_rating` refresh afterwards is fire-and-forget, its error discarded, exactly as in Go. No embedding is written on any write path (embeddings stay batch-only until P4, plan §2.3). |

Error mapping, all six: handler-level validation keeps its codes
(`invalid_argument`, plus the interceptor's `unauthenticated` /
`permission_denied`); every database-layer failure surfaces as
`internal` carrying the Go error message verbatim where Go constructs
the message. Where Go instead propagates a raw driver error (e.g. a
constraint failure inside `CreateBook`), the code still matches
(`internal`) but the message text is the postgres.js driver's, not
lib/pq's — driver text is not part of the contract the frontend uses.

### Transactions

`PurchaseBook` / `CheckoutCart` run in real postgres.js transactions
(`sql.begin`) over Hyperdrive — the shape P0 proved through the session
pooler, and the same shape as Go's `tx` blocks, `SELECT … FOR UPDATE`
included, so the oversell guard is the row lock itself. If a serving
context ever fails to wire the transaction runner, the purchase RPCs
fail loudly with `internal` ("database transactions are not available
in this serving context") instead of running non-atomically.

### Verification (2026-11-05)

- **Unit/integration (vitest, 123 tests, all green):** 23 new tests in
  `worker/src/writes.test.ts` drive the real interceptor + services +
  query layer against a stateful in-memory fake whose transactions are
  serialised snapshot/rollback blocks: happy paths for all six RPCs,
  Go's validation order (rating and empty-cart checks fire before any
  SQL), role denials, every error message above, checkout rollback
  (zero sales, stock untouched), the review upsert + average refresh,
  and 10 parallel purchases of a stock-1 book yielding exactly 1 sale
  and 9 clean `insufficient stock: only 0 available` failures.
  Typecheck, root build (both protobuf gens regenerate byte-identical)
  and frontend lint all exit 0; the iteration-literal guard is clean.
- **Staging smoke (throwaway `smart-bookstore-hyperdrive-proof`):** the
  real Worker code over the real Hyperdrive connection, with the
  fixture test-double checker (the cloud `stores` table is still
  unseeded, so the production checker has nothing to verify against).
  The parity harness's 14 non-mutating write cases — denials,
  validation, not-found, including the purchase/checkout paths opening
  real transactions that roll back on the missing book — plus 3 read
  cases: **all pass**. The proof endpoint read `books_count: 0` before
  and after: zero writes reached the remote database. The throwaway
  was restored to the P0 proof bundle afterwards (HTTP 200,
  `select1: 1`).
- **Not live-verified, deliberately:** every mutating happy path
  (create/purchase/checkout/review against real rows) — rehearsing
  writes on the live catalog is out of bounds, and the catalog is
  empty and unseeded besides. Those paths are covered by the unit
  suite above and by the harness's `writes-mutating/` case sequence,
  which runs against scratch databases only.

### Owner follow-ups

1. After seeding the cloud accounts (P2 section above) and loading a
   catalog, run the plan §6 smoke list items 6–8 (add → purchase →
   oversell, checkout-with-impossible-item) against the preview.
2. On a machine with Docker: load the same seed fixture into the
   compose Postgres and a scratch Supabase-side database, then run the
   parity harness in two-target diff mode with no `--only` filter —
   that is the run that exercises `writes-mutating/` against both
   implementations, including the P3 gate's real-Postgres concurrency
   check (the unit suite models it; only a real database proves it).

## Route B P4 PR 3 — seed load, Path A, GetWork (2026-11-12)

> Status: implemented on `feat/p4-pr3-seed-patha`. The reference
> catalogue seed, Path A identity linking, the §4.6 prefill order, and
> the first work page. The seed procedure itself (owner-run against
> Supabase) lives in `scripts/seed/README.md`.

- **Documented divergence — GetWork is Worker-only.** Plan §12
  decision 8 froze Go parity at the P3 surface. `CustomerService/
  GetWork` (plan §8) is implemented only by the Worker; the Go backend
  does not serve it and its generated stub must never be called. The
  same applies to the additive `Book.is_synthetic` field: the Worker
  populates it from `books.is_synthetic`; Go leaves the zero value.
  Both divergences are additive and wire-compatible — nothing at P3
  parity changes.
- **Path A runs inside AddBook** when the serving path wires it
  (production does): after the P3-parity upsert, the listing is linked
  by canonical ISBN-13 through `isbn_index`, subject to the lying-ISBN
  agreement guard; failures are logged, never surfaced — the merchant's
  AddBook result is unchanged either way.
- **Prefill order (§4.6):** local ISBN index → Open Library → Google
  Books. Google-sourced description/cover are returned with
  `description_transient` / `cover_transient` set and must not be
  persisted.

**Update (2026-11-15 push pass + 2026-11-16 PR #67 fix round).** The
section above is the 2026-11-12 as-built record; the branch has since
been rebased onto the merged PR 2 base, gained the F3 compensating
`ai_runs` record (option C), and been through one review round:

- **A sixth P4 migration exists:** `20261111130500_p4_review_aspects_
  queue_security_invoker.sql` recreates `review_aspects_queue` WITH
  (security_invoker = true) (finding F1). The owner's dashboard
  procedure is now SIX migrations in filename order — see
  `scripts/seed/README.md`. The exposure it closes exists from the
  moment PR 2's migrations land, seeded or not.
- **New real-DB gate step (F3):** `scripts/seed/run_gate.sh` runs
  `verify_f3_rollback.ts` against the seeded scratch database — a
  forced `listing_links` failure inside the shipped linker leaves
  exactly one finished `error` ai_run and zero links (the unit suite
  models the same behaviour against a stub). This is a NEW check
  proving the F3 rollback / compensating-run behaviour; it is NOT
  the parity harness's real-Postgres concurrency check for
  `PurchaseBook`/`CheckoutCart` writes anticipated in the P3 section
  above (Owner follow-ups item 2), which remains OPEN.
- **Prefill hardening:** the public `LookupBookByISBN` Open Library
  step now goes through the same throttled (≤3 req/s) + memoised
  (10-minute, negatives included) lookup policy as the Path A
  fallback; it previously called OL unthrottled.
- **Work page / grid:** reviews carry `WorkReview.is_synthetic`
  (demo reviews are badged and the aggregate labels them); reviews
  name their edition (title/publisher/year); `Book.has_work` lets the
  grid link only linked titles to work pages.
- **Staging smoke (2026-11-16, read-only):** the deployed Worker
  serves the app shell (GET / → 200), but every Connect RPC POST
  tried — the four RPCs tried (`GetAvailableBooks`, `GetWork`,
  `GetBookDetails`, `MerchantService/LookupBookByISBN`),
  pre-existing P1–P3 RPCs among them — currently returns
  HTTP 500 "Failed to start container: no container application
  assigned to this Durable Object namespace". That is a staging
  provisioning state (owner/dashboard side), not a PR 3 code
  regression; RPC-level smoke resumes once the container assignment
  is resolved. Detail in `scripts/seed/README.md`.

## Route B P4 PR 6 — work pages completed, creations, reversibility demo (2026-11-24)

> Status: implemented on `feat/p4-pr6-work-pages`, based on
> `feat/worker-native-route-b` (PR #78 merged into that branch,
> merge commit `7b8a2ba25e`). Plan §8 / §9 Step 7 / §15 PR 6.

- **Documented divergence — the PR 6 RPCs are Worker-only**, like
  `GetWork` (§12 decision 8): `CreateCreation`, `GetCreation`,
  `ListCreations`, `UpdateCreationMembers`, `DemoSplitWork` and
  `DemoRejoinWork` are implemented only by the Worker; the Go backend
  does not serve them and its generated stubs must never be called.
  The proto changes are additive-only (new fields on `WorkOffer` /
  `WorkReview` / `GetWorkResponse`, new messages), so nothing at P3
  parity changes.
- **One new migration:** `20261111130800_p4_pr6_work_pages.sql`
  (creations + creation_members; `identity_events` gains
  `creation_id` and the `creation_create` / `creation_edit` event
  types). The owner's dashboard procedure is now TWELVE migrations
  in filename order. Applying it is an owner step, as before; PR 6
  was verified on scratch Postgres only (see
  `scripts/work-pages/gate.py`, 19/19).
- **The reversibility demo is gated by `WORK_DEMO_ENABLED`** (Worker
  var, dashboard-set, default off — the `PATHB_ONLINE_ENABLED`
  pattern). With it unset, the demo RPCs answer `enabled=false` and
  write nothing, and the work page hides the demo surface. Even with
  it on, the demo only moves synthetic fixture listings that carry
  no assertions, and it never writes an assertion.
- `GetWork` now serves full derived membership only
  (`listing_links.status IN ('automatic', 'confirmed')` — a
  'proposed' link is an evidence outcome, not membership), merged
  reviews carry a per-review verified-purchase flag computed from
  the sales ledger, and aggregates report the verified subset with
  its own denominator.

## Route B P4 — live state and apply order after PR 7 (2026-11-25)

> Status: PRs 1–7 merged into `feat/worker-native-route-b` (head
> `4cbbc31`). Verified read-only on 2026-11-25; the full record is plan
> §16.1. This section closes the PR 5 and PR 7 gaps in this file. The
> scripted runbook (plan §16.3, WP-L1) will replace the list below when
> it lands.

**Live database today.** The base 3 migrations and P4 `130000`–`130500`
are applied, and the reference slice is loaded (2026-11-21). Not
applied: `130600` (Path B band functions, the `pathb-fs-round2` model
row, the task priority index), `130700` (F2: `books.embedding` is
still `vector(384)`) and `130800` (creations). `stores`, `books`,
`sales` and `reviews` hold 0 rows; `ref_works.embedding` and
`ref_authors.pinyin_key` are empty. The `supabase_migrations` history
lists only the 3 base files, because the P4 files went in through the
SQL editor. Check the schema objects, not the history table.

**Apply order (owner, SQL editor, one file at a time):**

1. `20261111130600_p4_pr5_pathb_online.sql`. Path B cannot serve
   against live without it. It was missing from every parked list
   before 2026-11-25.
2. Decide the re-embed timing (plan §12, OPEN DECISION), then apply
   `20261111130700_p4_pr5_embedding_switch.sql` and run
   `scripts/pathb-online/reembed_books.py --apply`. With 0 rows in
   `books` today, the `USING NULL` nulls nothing.
3. `20261111130800_p4_pr6_work_pages.sql`.
4. PR 7 data: fill `ref_authors.pinyin_key` from the harvest. Re-running
   `scripts/seed/load_slice.py` will **not** do it (it inserts only
   when absent); WP-L1's backfill script does.
5. Seed the cloud accounts (P2 section) and the synthetic listing
   fixtures (`scripts/seed/README.md`), then link them.

**Worker vars (dashboard, all default off):** `PATHB_ONLINE_ENABLED`
(PR 5 Path B serving), `WORK_DEMO_ENABLED` (PR 6 demo). The cron trigger
`*/15 * * * *` (PR 5 sweep) ships in `wrangler.jsonc`.

**Staging.** `smart-bookstore.paulxu155.workers.dev` still runs a
container-era version: `GET /` is 200, and every Connect POST returns
500 "no container application assigned to this Durable Object
namespace". Until `7546df5`, every Workers Build after PR 5 failed:
branch previews with code 10064/10070, and the production `wrangler
deploy` on `feat/worker-native-route-b` with 10064 (Cloudflare build
`b30fce05`, head `4cbbc31`, 2026-11-25). The live Worker still owns the
`BackendContainer` / `AiServiceContainer` namespaces. `wrangler.jsonc`
now tombstones both (`"exports"` with `"state": "deleted"`). Branch
previews that carry the tombstone pass (`versions upload` succeeded on
`7546df5`, build `11813284`); the remaining step is the production
deploy on merge, which deletes those namespaces — irreversible, and no
rollback to a container-era version afterwards. Once a deploy reports
the tombstones stale, delete the `exports` block.
Then run the staging gates parked since PRs 3, 5 and 6 (Step 4/6/7
click-throughs; the PR 5 log lists the Step 6 items).

**Bundle (PR 7 adds opencc-js).** `npx wrangler deploy --dry-run
--outdir <dir>` at `4cbbc31`: Total Upload 2,850.47 KiB / gzip
694.33 KiB. Since 2026-09-04 Cloudflare checks only the uncompressed
size, which is limited to 64 MiB on every plan, so this fits easily.
The limit to watch is the 1 s global-scope startup time: measure cold
start on the first redeploy.
