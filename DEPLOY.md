# Deploying to Supabase + Cloudflare

The deployment is one Cloudflare Worker plus a Supabase Postgres database. There are no containers. The architecture overview is in the [root README](README.md).

| Piece | Where it runs |
|-------|---------------|
| Postgres + pgvector + pg_trgm (catalog, accounts, sales, identity store, embeddings) | **Supabase**; schema in `supabase/migrations/` |
| React frontend (static build) | **Cloudflare Workers Static Assets** |
| ConnectRPC API (`/bookstore.v1.*`) and photo upload (`/api/photos`) | **The Worker** (`worker/src/index.ts`) |
| Database connection | **Hyperdrive** binding `HYPERDRIVE` |
| Embeddings | **Workers AI** binding `AI`, model from the `EMBEDDING_MODEL` var (`@cf/baai/bge-m3`) |
| Book assistant (`/api/ai/chat`) | **The Worker** (`worker/src/assistant/`), text model from the `ASSISTANT_MODEL` var (`@cf/google/gemma-4-26b-a4b-it`) |
| Which books fit a question (optional) | **Jev** at `api.typesafe.ai` (`worker/src/assistant/judge.ts`), prepaid |
| Task sweep | **Cron trigger** `*/15 * * * *` → `scheduled()` in `worker/src/index.ts` |

Every other `/api/*` path answers **501**. The Go backend and Python AI service are not deployed. They live on the `legacy/go-oracle` branch (tag `go-oracle-final`) as Act 2's differential oracle.

## One-time setup

1. **Hyperdrive.** `wrangler.jsonc` binds the Hyperdrive config `smart-bookstore` (id in the file). Its origin is the Supabase **session pooler** (Supabase → Connect → Session pooler; the direct host is IPv6-only), and the database password lives inside the Hyperdrive config, never in this repo. To change the password, update the Hyperdrive config.
2. **Workers Builds** (Cloudflare → Worker `smart-bookstore` → Settings → Build):
   - Root directory: `/`
   - Build command: `npm run build`
   - Deploy command: `npx wrangler deploy` (`npx`, not `npm`)
   - Version command: `npx wrangler versions upload` (non-production branches get a preview version that is not made live)
   - Production branch: `main` (Settings → Build → Branch control), since 2026-11-28.
   - Two build triggers exist. **Production** builds `main` and runs the deploy command. **Non-production** builds every other branch except `main` and `legacy/go-oracle`, and runs the version command. (Excludes take exact branch names; Cloudflare rejected `legacy/*`.)


3. **Secrets** (Settings → Variables and Secrets, type **Secret**):
   - `PASSWORD_PEPPER` (required): a long random value used as the pepper for password records. It is not the database password. Never commit it.
   - `GOOGLE_BOOKS_API_KEY` (optional): raises the Google Books quota for ISBN lookup.
   - `PASSWORD_PEPPER_V<n>`: only during a pepper rotation (see [Password records](#password-records)).
   - None is set yet (checked 2026-11-28). The runbook's S6 sets `PASSWORD_PEPPER`. Keep local copies in `~/Library/Application Support/bookstore/secrets.env` (mode 600), never in the repo.
4. **Seed the cloud accounts** (one time, from your machine). The cloud database has no `stores` rows until you run:

   ```bash
   DATABASE_URL='postgres://postgres.<project-ref>:<DB-PASSWORD>@<session-pooler-host>:5432/postgres' \
   PASSWORD_PEPPER='<same value as the Worker secret>' \
   npm run seed:cloud
   ```

   This creates `customer` / `merchant1` / `merchant2` with the same passwords as the local seed accounts, as PBKDF2 records. It is idempotent and refuses to run if either variable is missing. Change the passwords after first login. The Go oracle's local Docker database (on `legacy/go-oracle`) keeps bcrypt records made by the Go backend; that difference is by design, so don't try to sync them.

Without `PASSWORD_PEPPER` the Worker deploys but no login can succeed.

## Configured in `wrangler.jsonc`

These need no dashboard step; they deploy with the Worker.

- **Rate limiting:** `LOGIN_RATE_LIMITER`, 60 attempts per minute per client IP, on `/bookstore.v1.*` and `/api/photos`; `ASSISTANT_RATE_LIMITER`, 10 questions per minute per client IP, on `/api/ai/chat` (`worker/src/auth/rate-limit.ts`). They count apart, so chatting does not use up a shared address's shop requests. Over the limit the Worker answers 429 with `Retry-After: 60`. Available on the Workers Free plan.
- **Workers AI:** the `AI` binding. `EMBEDDING_MODEL` names the model; `worker/src/ai/embeddings.ts` throws if it is unset. `ASSISTANT_MODEL` names the book assistant's text model; unset, or with the day's free allowance used up, the assistant says it can't answer and shows word matches.
- **Daily limit:** after `ASSISTANT_DAILY_LIMIT` questions in a UTC day (800, all shoppers and previews together) the assistant answers by word match until the next day. `"0"` removes the limit.
- **Jev (TypeSafe), optional:** for each book found, Jev judges whether it fits the shopper's question. It runs when `JEV_ENABLED` is `"true"` (`wrangler.jsonc`) and the secret `TYPESAFE_API_KEY` is set in the dashboard (Settings → Variables and Secrets). To turn it off, delete the secret, or set `JEV_ENABLED` to `"false"` and deploy. Out of credit, slow or failing, it is skipped for that question and then left alone for 1 to 10 minutes by every Worker instance (read from `ai_runs`); the assistant answers without it. An answer from any version but `JEV_MODEL` is refused, because the cut-off was chosen on that version: to change it, re-run the questions first. The shopper's question is sent to TypeSafe and is not kept in `ai_runs`. Price: $0.042 per million input tokens, 220 to 270 tokens a book. The daily limit holds it to about $0.20 a day; the prepaid balance is the hard stop, so leave any automatic top-up off. Keep Jev off while the owner does the J1 shelf pass (`research/band-trial/PREREGISTRATION.md`): no Jev call may touch a shelf listing until it is done.
- **What TypeSafe keeps** (its terms, read 2027-01-02): the [Data Processing Agreement](https://typesafe.ai/legal/data-processing) describes temporary storage plus logging for security and abuse, and gives no number of days. Questions are not used for training without consent. Zero retention has to be [requested](https://support.typesafe.ai/forms/support-request) and is offered to enterprise customers. Telling shoppers is our job; the chat's first message does.
- **Cron:** `*/15 * * * *` runs the task-table sweep (`worker/src/db/sweep.ts`). There is no Cloudflare Queue.
- **`PBKDF2_ITERATIONS`:** `10000`. See [Password records](#password-records).
- **Static assets:** `frontend/dist`, single-page-app fallback; the Worker runs first only for `/bookstore.v1.*` and `/api/*`.

## Feature switches (Worker vars in `wrangler.jsonc`)

All are off or at their default when unset. `PATHB_ONLINE_ENABLED` and `WORK_DEMO_ENABLED` are `"true"` in `wrangler.jsonc`, so every deploy and preview carries them; change them there, by PR. A value set only in the dashboard does not last: a deploy keeps the vars of the newest uploaded version, and each preview upload is made from `wrangler.jsonc` alone, so the next merge after a preview drops it (seen 2026-11-30). A dashboard edit still works as a quick switch until the next deploy. `PHOTO_RETENTION` is unset, so `store`.

| Var | Effect |
|-----|--------|
| `PATHB_ONLINE_ENABLED` | `"true"` turns on Path B serving: candidate suggestions, the review band, assertions, and Path B tasks in the sweep. Path B only proposes links; the fitted model has no auto-link threshold. |
| `WORK_DEMO_ENABLED` | `"true"` turns on the work-page split/rejoin demo. It only moves synthetic listings that carry no assertions. |
| `PHOTO_RETENTION` | `store` (default) or `delete_after_extract`. Any other value makes `/api/photos` answer 500. |

`/api/photos` answers 503 until a photo store (R2 or Supabase Storage) is bound. None is provisioned yet; see `worker/src/photo/store.ts`.

## Database migrations and live data

The schema is 12 migrations in `supabase/migrations/`: 3 base files and 9 P4 files (`20261111130000` to `20261111130800`). They are applied by the owner in the Supabase SQL editor, one file at a time, in filename order. The Worker never creates tables.

Live state as recorded on 2026-11-25: the 3 base migrations and P4 `130000`–`130500` are applied and the reference slice is loaded. `130600`, `130700` and `130800` are not applied, the cloud accounts are not seeded, and `stores`, `books`, `sales` and `reviews` are empty. The `supabase_migrations` history table lists only the 3 base files, because the P4 files went in through the SQL editor, so check schema objects rather than that table. A read-only re-run of `verify_live.sql` on 2026-11-29 found the same state (25/25 rows).

**The ordered steps from here are in [`scripts/live-apply/RUNBOOK.md`](scripts/live-apply/RUNBOOK.md)**, with a read-only check (`verify_live.sql`) after each step.

## Container namespace removal (done)

PR 5 took the Go and Python container declarations out of `wrangler.jsonc`, but the deployed Worker still owned their Durable Object namespaces (`BackendContainer`, `AiServiceContainer`), so every build after PR 5 failed (codes 10064/10070). `wrangler.jsonc` added an `exports` block marking both as `"state": "deleted"`. The production deploy of merge `e09cfac` (#81) on 2026-11-25 applied it and succeeded: the namespaces and their storage are deleted. This cannot be undone, and no rollback to a container-era version is possible.

Keep the `exports` block until a deploy reports the tombstones as stale, then delete it.

## Check it works

Replace the host with your Worker URL.

```bash
# Frontend: expect 200
curl -sI https://smart-bookstore.<subdomain>.workers.dev/ | head -1

# API + database: expect 200 (needs the seeded cloud accounts)
curl -s -X POST https://smart-bookstore.<subdomain>.workers.dev/bookstore.v1.CustomerService/GetAvailableBooks \
  -H "Content-Type: application/json" -u customer:password -d '{"page":1,"pageSize":10}'

# Wrong password: expect 401
curl -s -o /dev/null -w "%{http_code}\n" -X POST https://smart-bookstore.<subdomain>.workers.dev/bookstore.v1.CustomerService/GetAvailableBooks \
  -H "Content-Type: application/json" -u customer:wrong -d '{}'

# Book assistant: expect a JSON reply with "mode":"assistant"
curl -s -X POST https://smart-bookstore.<subdomain>.workers.dev/api/ai/chat \
  -H "Content-Type: application/json" -u customer:password -d '{"message":"a girl who falls down a rabbit hole"}'

# Other old AI routes: expect 501
curl -s -o /dev/null -w "%{http_code}\n" https://smart-bookstore.<subdomain>.workers.dev/api/ai/health
```

## Loading book data

The reference catalogue is loaded by `scripts/seed/load_slice.py` (already done on live). Merchant listings come from the UI, from `scripts/seed/generate_synthetic.py --staging` (see the runbook), or from `BACKEND_URL=https://<worker-host> scripts/seed-data.sh`, which calls `AddBook` as a merchant. The cron sweep embeds new and edited listings, 20 a run (`worker/src/db/embed.ts`); `scripts/pathb-online/reembed_books.py --apply` does them all at once. `scripts/generate-embeddings.sh` needs the Python AI service, so it only works on the local stack.

## If something fails

- **The assistant says it can't answer right now:** look for `assistant_model_failed` in the Worker's logs, or `ai_runs` rows of kind `assistant_chat` with status `error`.
- **Is Jev being used?** The assistant's JSON reply has `"judged_by":"jev"`, and each use is an `ai_runs` row of kind `assistant_fits`. If it stays `null`, look for `assistant_jev_failed` in the logs: code `payment` means the credit is gone, `auth` a wrong or missing key.
- **Logs:** Cloudflare dashboard → Worker → Logs (observability is on). The cron sweep logs one `cron sweep:` line per run.
- **Database errors:** check the Hyperdrive config's origin host, user and password.
- **Every login fails with 401:** check that `PASSWORD_PEPPER` is set and matches the value used for `npm run seed:cloud`.
- **Build fails downloading `protoc`:** the `generate` scripts fetch `protoc` with `curl` and `unzip`; the build image needs both.
- **Bundle size / startup:** at `ceca86d` the upload is 2,889.16 KiB (704.15 KiB gzip), well under the 64 MiB limit. The limit to watch is the 1 s startup time: since WP-H3 the OpenCC converter is built on first call rather than at startup, and the `ceca86d` deploy reported a Worker startup time of 26 ms (Workers Builds log). Re-check it after each redeploy (runbook S7).

## Password records

The Worker verifies passwords itself (`worker/src/auth/`): PBKDF2 with an HMAC pepper pre-hash, record version `p=1`.

- **Pepper rotation:** set the new value as `PASSWORD_PEPPER` and keep the old one as `PASSWORD_PEPPER_V1`, so existing records still verify. Old records are rehashed on their next successful login.
- **Iterations:** `PBKDF2_ITERATIONS` is the target count. Stored records keep their own count and are rehashed upward on login. workerd refuses counts above 100,000, and the auth code rejects such records before deriving anything. `scripts/check-iteration-literals.mjs` (part of `npm test`) keeps that cap in one file.
- **Why 10,000 (owner decision, 2026-11-05):** the design asked for login CPU p95 ≤ 7 ms on Workers Free. Staging benchmarks of the real Worker code found no count that meets it:

  | Iterations | Login CPU p50 | p95 | p99 |
  |---|---|---|---|
  | 100,000 | ≈25–29 ms | ≈50–53 ms | ≈77–86 ms |
  | 50,000 | 18.9 ms | 38.7 ms | 44.5 ms |
  | 25,000 | 12.4 ms | 29.1 ms | 34.8 ms |
  | 10,000 | 7.17 ms | 19.9 ms | 30.3 ms |
  | 5,000 | 4.55 ms | 21.7 ms | 33.5 ms |
  | 1,000 | 4.78 ms | 20.6 ms | 26.0 ms |

  Below 10,000 the p95 stays flat (fixed Worker and Connect overhead), so a lower count only weakens the hash. The owner chose to stay on Free at 10,000, with the pepper and the rate limiter as compensating controls. No run hit `exceededCpu`, but Cloudflare may enforce the documented 10 ms Free CPU limit at any time, so don't raise the count on Free without re-running the benchmark. On Workers Paid, set it to `100000`; no code change is needed. Wrong-password and unknown-user responses are identical (same 401 status and body).

## Parity with the Go backend

The Worker serves the original RPCs with the Go backend's behaviour, quirks included, because the Go stack is the Act 2 oracle. Notes that matter when comparing them:

- `PurchaseBook` and `CheckoutCart` run in real transactions over Hyperdrive with `SELECT … FOR UPDATE`, as in Go. A checkout is all or nothing. If the transaction runner is missing, these RPCs fail with `internal` instead of running non-atomically.
- `AddBook` upserts on `(store_id, isbn)`. `AddReview` upserts on `(book_id, customer_id)` and requires a purchase. `RemoveBook` refuses books with sales.
- Database failures surface as `internal`. Where Go builds the message, the text matches; where Go passes a raw driver error through, the text is postgres.js's rather than lib/pq's.
- Worker-only additions (Go parity is frozen at the P3 surface): `GetWork`, the creation RPCs, the demo RPCs, the three Path B RPCs, the additive proto fields (`Book.is_synthetic`, `Book.has_work`, `WorkReview.is_synthetic` and the PR 6 fields), Path A linking inside `AddBook`, and `LookupBookByISBN`'s lookup order (local ISBN index → Open Library → Google Books, with Google-sourced description and cover marked transient so they are never stored).

**Still open:** the two-target parity run (`scripts/parity-harness.mjs` with the Go stack from `legacy/go-oracle` as `--a` and a Worker on a scratch database as `--b`, same seed in both, no `--only` filter). It is the only run that exercises the mutating write cases and the real-Postgres concurrency check against both implementations.
