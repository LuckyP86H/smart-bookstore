# 📚 Smart Bookstore

A bookstore where merchants list books and customers browse, buy and review them. A book-identity engine works out which listings are the same work, Chinese and English editions included.

It runs as one **Cloudflare Worker** (TypeScript). The Worker serves the **React** frontend and a **ConnectRPC** API, and stores data in **Supabase Postgres + pgvector** through Hyperdrive.

```
Browser ──▶ Cloudflare Worker ──▶ Hyperdrive ──▶ Supabase Postgres + pgvector
             ├ React build (static assets)
             ├ /bookstore.v1.*  ConnectRPC API
             ├ /api/photos      photo upload
             └ cron             task sweep
            Workers AI (embeddings) · Open Library / Google Books (ISBN lookup)
```

## Where to look

| For | Read |
|---|---|
| What is being built, and what is left | [`docs/P4-BOOKS-FINAL-PLAN.md`](docs/P4-BOOKS-FINAL-PLAN.md) (§16 is the live status) |
| Deploying, secrets, feature switches | [`DEPLOY.md`](DEPLOY.md) |
| The API contract | [`proto/bookstore.proto`](proto/bookstore.proto) |
| How each PR was built and checked | [`docs/`](docs/README.md) |
| An offline script or gate | that folder's README under `scripts/` |

The earlier Go backend and Python AI service are not on `main`. They live on the `legacy/go-oracle` branch (tag `go-oracle-final`), kept as the reference to compare the Worker against. Source comments such as "Port of `backend/…`" point there.

## Development

```bash
npm ci
npm run generate     # protobuf types for the Worker and the frontend (fetches protoc if missing)
npm test             # vitest, with stubbed databases
npm run typecheck    # the Worker
npm run build        # the frontend, as the Worker serves it
```

For the frontend dev server, see [`frontend/README.md`](frontend/README.md). The SQL is proven by the gates in `scripts/*/run_gate.sh`. They run against a scratch Postgres, never a live database. The offline Python scripts keep their data outside the repo, under `DATA_DIR`.

## Using the API

Every ConnectRPC method is a plain HTTP POST. All of them need Basic auth except `LookupBookByISBN`.

```bash
curl -X POST https://<worker-host>/bookstore.v1.CustomerService/GetAvailableBooks \
  -H "Content-Type: application/json" -u customer:<password> \
  -d '{"page": 1, "pageSize": 10}'
```

This is a demo. Before real use, replace Basic auth with tokens and change the seeded passwords.

## License

MIT. See [LICENSE](LICENSE).
