# 📚 Smart Bookstore

A bookstore where merchants list books and customers browse, buy and review them, with a book-identity engine that works out which listings are the same work (English and Chinese editions included).

The live app is one **Cloudflare Worker** (TypeScript) that serves the **React** frontend and the **ConnectRPC** API, backed by **Supabase Postgres + pgvector**. An earlier **Go** backend and **Python** AI service are kept in the repo as the reference implementation for Act 2, but they are not deployed.

The current build plan is [`docs/P4-BOOKS-FINAL-PLAN.md`](docs/P4-BOOKS-FINAL-PLAN.md), and [`docs/README.md`](docs/README.md) indexes the build logs. Deployment and live-database steps are in [`DEPLOY.md`](DEPLOY.md).

---

## 🏗️ Architecture

What is deployed (Route B, no containers):

```
   Browser
      │  HTTPS, one hostname
      ▼
   Cloudflare Worker  (worker/src/index.ts, wrangler.jsonc)
      ├── static assets      React build (frontend/dist)
      ├── /bookstore.v1.*    ConnectRPC services, served by the Worker
      ├── /api/photos        photo upload (answers 503 until a photo store is bound)
      ├── /api/dev/hyperdrive-proof  P0 proof route, unauthenticated; removed by #91
      ├── /api/*             501 until Act 2 (the old AI routes)
      └── cron */15 * * * *  task-table sweep (worker/src/db/sweep.ts)
      │
      ├──▶ Hyperdrive ──▶ Supabase Postgres + pgvector (schema: supabase/migrations/)
      ├──▶ Workers AI     binding for @cf/baai/bge-m3 embeddings (1024-d)
      └──▶ Open Library / Google Books   ISBN lookup and prefill
```

- The site and the API share one hostname, so there is no CORS setup. The frontend is built with `VITE_API_URL=same-origin`.
- Logins use HTTP Basic auth, checked by the Worker against PBKDF2 password records with a pepper secret. A rate limiter (60 attempts per minute per IP) guards every login-bearing route.
- Embeddings are bge-m3, 1024 dimensions. The Worker has the Workers AI client (`worker/src/ai/embeddings.ts`), but no request path calls it yet; book and reference vectors are written by owner-run scripts (`scripts/pathb-online/reembed_books.py`, `scripts/live-apply/write_ref_vectors.py`).
- Path B (proposing identity links for a person to confirm) and the work-page reversibility demo are switched off by default with Worker vars. See [`DEPLOY.md`](DEPLOY.md).
- A diagram of the P4 system is in [`docs/p4-architecture.svg`](docs/p4-architecture.svg).

**Not deployed (kept as Act 2's differential oracle):** `backend/` (Go + ConnectRPC) and `ai-service/` (Python + FastAPI + LiteLLM), run together with `docker-compose.yml`. The Worker matches the Go backend's behaviour for the original RPCs (frozen at the P3 surface), and `scripts/parity-harness.mjs` compares the two. The RPCs added in P4 exist only in the Worker. `backend/proto/bookstore.proto` is still the live API contract: the Worker and the frontend both generate their types from it.

### Technology stack

| Layer | Technology |
|-------|-----------|
| **Edge / API** | Cloudflare Workers, TypeScript, ConnectRPC (`@connectrpc/connect`), protobuf-es |
| **Frontend** | React, TypeScript, Vite, ConnectRPC web client |
| **Database** | Supabase Postgres with pgvector and pg_trgm, reached through Hyperdrive (postgres.js) |
| **AI** | Workers AI (bge-m3 embeddings); Jev and vision clients built but not wired yet |
| **Offline data work** | Python, DuckDB, Parquet (Open Library catalogue, benchmarks, gates) |
| **Preserved oracle** | Go, Python/FastAPI/LiteLLM, Docker Compose |

---

## 🗂️ Repository layout

This is the one file tree for the repo; the other READMEs point here.

```
.
├── README.md, DEPLOY.md, LICENSE
├── package.json             Worker build, codegen, tests, deploy scripts
├── wrangler.jsonc           Worker config: Hyperdrive, Workers AI, rate limiter, assets, cron, vars
├── worker/src/              The deployed Worker
│   ├── index.ts             Entry: routing, /api/* 501, cron handler
│   ├── env.ts               Bindings, vars and secrets the Worker reads
│   ├── connect-app.ts       ConnectRPC router and auth interceptor
│   ├── services/            CustomerService and MerchantService handlers
│   ├── db/                  SQL layer: queries, works, identity, Path B, tasks, sweep, residue, creations, demo
│   ├── identity/            ISBN-13 and unified book number parsing, agreement guard, OpenCC, photo shortlist
│   ├── auth/                Basic auth, PBKDF2 password records, rate limiting
│   ├── ai/                  Workers AI embeddings, ai_runs ledger, prompts, Jev and vision clients
│   ├── photo/               POST /api/photos: JPEG checks, EXIF strip, retention, store seam
│   ├── external/            Open Library and Google Books clients, ISBN helpers
│   ├── dev/                 P0 Hyperdrive proof route, still routed; removed by #91
│   └── gen/                 Generated protobuf types (from backend/proto)
├── frontend/                React + TypeScript + Vite app
│   └── src/
│       ├── api/             ConnectRPC transport and API base URL
│       ├── assets/          Static assets (React logo)
│       ├── components/      Catalog, cart, add-book form, review band, work and creation pages, chat
│       │   └── photo/       Photo capture: in-browser resize and JPEG re-encode, upload
│       ├── types/           Shared view models
│       └── gen/             Generated client (gitignored)
├── supabase/migrations/     Postgres schema (3 base + 9 P4 migrations)
├── scripts/
│   ├── catalogue/           Open Library slice, benchmark suites, baselines, Path B offline fit
│   ├── schema/              Gate: rehearses the migrations on scratch Postgres
│   ├── seed/                Reference slice loader, synthetic listings, Path A gate
│   ├── pathb-online/        Gate for Path B online, books re-embed script
│   ├── work-pages/          Gate for work pages and creations
│   ├── enzh/                Gate for the EN/ZH stratum, B-shelf capture template and converter
│   ├── photo/               B-photo scorer
│   ├── residue/             Gate for Path C residue grouping
│   ├── live-apply/          Owner runbook and scripts for applying P4 to the live database
│   ├── docs/                Generators for the diagrams in docs/
│   ├── parity-harness.mjs   Worker vs Go backend comparison
│   ├── seed-cloud-accounts.ts  Creates the three cloud login accounts (npm run seed:cloud)
│   ├── seed-cloud-accounts.test.ts  Unit tests for the seeder (env contract, refusal, upsert shape)
│   ├── check-iteration-literals.mjs  PBKDF2 literal guard (part of npm test)
│   └── setup-complete.sh, seed-data.sh, generate-embeddings.sh   Local oracle stack setup
├── research/b-photo/        B-photo pre-registration
├── docs/                    P4 plan, build logs, diagrams
├── backend/                 NOT DEPLOYED. Go + ConnectRPC oracle (proto/ is still the live contract)
├── ai-service/              NOT DEPLOYED. Python + FastAPI + LiteLLM oracle
├── docker-compose.yml       NOT DEPLOYED. Runs the oracle stack locally
└── .github/workflows/       ci.yml: Go, frontend, Python, Docker builds, Trivy (not the Worker tests);
                             deploy.yml: manual Docker image push for the oracle stack (not the Worker deploy)
```

Data for the offline scripts never enters the repo. It lives under `DATA_DIR` (default `~/workspace/review-scratch/smart-bookstore-p4-data/`):

```
DATA_DIR/
├── dumps/        Raw Open Library dump .txt.gz files, one *.manifest.json and .done marker each
├── parquet/      Full-catalogue Parquet, slice_*.parquet, benchmarks/
├── out/          Manifests, results JSON, embeddings parquet, excluded-key lists
├── stages/       Stage done-markers for scripts/catalogue/run_pipeline.py
├── venv/         Python venv (pinned deps: scripts/catalogue/requirements.txt)
└── progress.log  Timestamped progress lines from every script
```

---

## 🚧 P4 work in progress

Wave-1 pieces that are merged but not yet live or not yet wired. Each has more detail where linked.

| Piece | Where | State |
|-------|-------|-------|
| Photo upload (WP-8B) | `frontend/src/components/photo/` (browser: orientation, resize, JPEG re-encode), `worker/src/photo/` (`POST /api/photos`: JPEG checks, server-side metadata strip, `PHOTO_RETENTION`) | Built and tested. The route answers 503 until a photo store (R2 or Supabase Storage) is bound; `PhotoCapture` is not mounted yet. WP-8E wires both. See [`frontend/README.md`](frontend/README.md). |
| Jev and vision clients (WP-8C) | `worker/src/ai/jev.ts`, `worker/src/ai/vision.ts`, `worker/src/identity/shortlist.ts` | Clients, shortlist cap and question picker built. No request path calls them; the `TYPESAFE_API_KEY` secret is WP-8E's. |
| B-photo benchmark (WP-8A) | [`research/b-photo/PREREGISTRATION.md`](research/b-photo/PREREGISTRATION.md), [`scripts/photo/`](scripts/photo/README.md) | Rules and scorer done. Needs the owner's capture data and the WP-8D runner. |
| B-shelf capture (WP-S1) | [`scripts/enzh/`](scripts/enzh/README.md) | Template and converter done. Waiting on the owner's shelf data. |
| Path C residue grouping (WP-9A) | `worker/src/db/residue.ts`, [`scripts/residue/`](scripts/residue/README.md) | Built and gated on scratch Postgres. Not yet called by the sweep or any RPC. |
| Live apply (WP-L1) | [`scripts/live-apply/RUNBOOK.md`](scripts/live-apply/RUNBOOK.md) | Kit done. The owner runs the steps; nothing in it has touched the live database. |

---

## 🛠️ Development

### Worker

```bash
npm ci
npm run generate     # protobuf types for the frontend and worker/src/gen (needs protoc; fetched if missing)
npm test             # PBKDF2 literal guard + vitest
npm run typecheck    # tsc for the Worker
npm run build        # frontend build with VITE_API_URL=same-origin
```

The vitest suite uses stubbed databases. The SQL itself is proven by the gates under `scripts/*/run_gate.sh`, which run against a scratch Postgres and never a live database.

### Frontend

See [`frontend/README.md`](frontend/README.md).

### Local oracle stack (Go + Python)

The Docker Compose stack still runs the original architecture against a local Postgres. Use it for parity runs, not as a picture of production.

```bash
ollama serve & ollama pull llama3.2   # or set a hosted provider in ai-service/.env (see .env.example)
./scripts/setup-complete.sh           # start, seed books, generate embeddings
```

Then open <http://localhost:3000>. Ports: frontend 3000, Go backend 8082, AI service 127.0.0.1:8000, Postgres 5434. The local database seeds these accounts on first start (the cloud accounts are created separately, see `DEPLOY.md`):

| Username | Password | Role |
|----------|----------|------|
| `customer` | `password` | Customer |
| `merchant1` | `password1` | Merchant |
| `merchant2` | `password2` | Merchant |

Oracle tests: `cd backend && go test ./...` (run the `protoc` step from `.github/workflows/ci.yml` first; `backend/gen/` is gitignored) and `cd ai-service && pip install -r requirements-dev.txt && pytest`.

---

## 📚 API

All RPCs are defined in `backend/proto/bookstore.proto` and served under `/bookstore.v1.*`. Every RPC needs Basic auth except `LookupBookByISBN`.

- **CustomerService**: `GetAvailableBooks`, `GetBookDetails`, `PurchaseBook`, `CheckoutCart`, `AddReview`, `GetBookReviews`, `GetPurchaseHistory`; Worker only: `GetWork`, `CreateCreation`, `GetCreation`, `ListCreations`, `UpdateCreationMembers`, `DemoSplitWork`, `DemoRejoinWork`
- **MerchantService**: `AddBook`, `RemoveBook`, `UpdateStock`, `GetMerchantBooks`, `GetSoldBooks`, `GetLowStockBooks`, `LookupBookByISBN`; Worker only: `SuggestIdentityCandidates`, `ListReviewBand`, `AssertIdentity`

ConnectRPC methods are plain HTTP POSTs:

```bash
curl -X POST https://<worker-host>/bookstore.v1.CustomerService/GetAvailableBooks \
  -H "Content-Type: application/json" -u customer:<password> \
  -d '{"page": 1, "pageSize": 10}'
```

---

## 🔐 Security notes

- Passwords are stored as PBKDF2 records with a pepper held as a Worker secret.
- Database credentials live in the Hyperdrive config, not in the repo or the Worker vars.
- The unauthenticated P0 route `/api/dev/hyperdrive-proof` (matched by path, any method) is removed by #91; until that merges it is still routed in production.
- This is a demo. Before real use, replace Basic auth with tokens and change the seeded account passwords.

---

## 📝 License

MIT. See [LICENSE](LICENSE).
