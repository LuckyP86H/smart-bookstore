# Main-merge phase build log: one stack on `main`, Go to a legacy branch

**Status: merged as #105 (`70713c2`, 2026-11-28); then #107 and #106 put it on `main` (`d1af5a4`), and production deploys from `main`.** Branch `feat/p4-phase-main-merge`, cut from `feat/worker-native-route-b`
@ `ee04ff6` (after #104). Built 2026-11-28. Nothing was written to a live database, nothing was
deployed, no Cloudflare setting was changed, and no secret was used.

## Scope vs plan

The owner decided on 2026-11-28 to make `main` the single-stack Worker branch before Act 1
completes, and to keep Go on a long-lived branch. That supersedes §15's "`main` stays untouched
until Act 1 completes" (the note is in §15). This phase is the first of the three steps that move
`main`:

1. **Before this PR, done directly (no PR):** branch `legacy/go-oracle` and annotated tag
   `go-oracle-final` were pushed.
   - The legacy branch is `51fe92e`, the last Go-deployed commit and the old `local/go-stack` pin,
     plus `main`'s 28 dependency commits up to `eff1c5d`, including the litellm 1.109.1 fix that
     the AI image needs.
   - One conflict, `.github/dependabot.yml`, took `main`'s text. Both sides had added the same
     Python ignore rule.
   - A second commit points that branch's own `ci.yml` at `legacy/go-oracle` and adds a frozen
     banner to its README. GitHub reads each branch's own workflow file, so editing `main`'s
     `ci.yml` could never have run Go jobs there.
2. **This PR** (into `feat/worker-native-route-b`), five chunks:

| Chunk | Commit | What |
|---|---|---|
| 0. Records | `50aa243` | #104 recorded (`ee04ff6`, npm 493/493, 9A gate 50/50). §16.6 rows 41 and 42 deleted; L2 no longer waits on item 42. The board shows the latest-wins phase done |
| 1. Merge `main` | `ff72b6c` | `main`'s 28 commits come in: dependabot bumps for `frontend/` and `ai-service/` plus the litellm fix. The one conflict, `dependabot.yml`, takes `main`'s text. Afterwards `main` has no commit this branch lacks |
| 2. Proto | `e348ec2` | `backend/proto/bookstore.proto` → `proto/bookstore.proto`; both generate scripts and the live references follow. The Go-only `go_package` option is dropped; the Worker's generated file changes only in its embedded descriptor |
| 3. Retire | `68e8502` | 48 files deleted: `backend/`, `ai-service/`, `docker-compose.yml`, `.dockerignore`, `deploy.yml`, the frontend Dockerfile and nginx config, and two compose-only scripts. CI and dependabot trimmed. The container-era vars and secret fields are removed |
| 4. Docs | this commit | README, DEPLOY, plan §15 note, §16 brief base, §16.6 items 21b and 21d closed, this log, and the docs index |

3. **After this PR, two steps:**
   - The PR from `feat/worker-native-route-b` into `main`. It is conflict-free, because chunk 1
     already contains `main`.
   - The move of the Workers Builds production branch to `main` (done through the API on
     2026-11-28; see "After merge" below).

## What was kept, and why

- **`scripts/` Python.** The catalogue pipeline, gates, live-apply kit and benchmarks are offline
  data tooling, not the serving stack. "One stack" means one serving stack.
- **`scripts/parity-harness.mjs`.** It is how the Go oracle is used in Act 2. Its diff mode now
  says the Go side comes from the legacy branch.
- **`scripts/seed-data.sh`.** It seeds through `AddBook` on any Connect endpoint, the Worker
  included, and DEPLOY.md uses it that way.
- **Migrations and dated build logs.** They keep their `ai-service` and `backend/` mentions as
  history.
- **"Port of `backend/...`" comments in `worker/src/`.** The README says these name files on
  `legacy/go-oracle`.

## Checks

| Check | Result |
|---|---|
| `npm test` | 493/493 (35 files) after every chunk |
| `npm run typecheck` | clean |
| Frontend after chunk 1's bumps | `npm ci`, `npm run generate`, lint and build clean (`@connectrpc/*` 2.3.0 in the SPA, 2.2.0 in the Worker; each package has its own lockfile) |
| `wrangler deploy --dry-run` after chunk 3 | binds only `HYPERDRIVE`, `AI`, `LOGIN_RATE_LIMITER`, `ASSETS`, `PBKDF2_ITERATIONS` and `EMBEDDING_MODEL`; 2,906.35 KiB / 707.54 KiB gzip |
| References | no file outside `docs/`, `research/`, migrations and the history comments still names `backend/`, `ai-service/` or Docker Compose |
| Legacy branch CI | runs on its own push (Go, frontend, AI service, Docker, Trivy) |

## Found while building (not fixed here)

- **The Worker's root `package.json` has no dependabot entry.** Only `/frontend` npm and GitHub
  Actions are watched, so the Worker's own dependencies (`wrangler`, `@connectrpc/connect`,
  `postgres`, `vitest`) never get bump PRs. Adding one is a one-block change, but it opens a wave
  of PRs, so it waits for the owner's nod.
- **Secrets left in the dashboard.** `DB_PASSWORD` and `OLLAMA_API_KEY` were never read by the
  Worker. The owner can delete them (DEPLOY.md, step 3).

## After merge (done 2026-11-28)

- #107 (`22af517`): Pillow 10.2.0 → 13.0.0 cleared the 104 Trivy alerts #106 showed, and
  dependabot gained the Worker (repo root) and scripts entries.
- #106 merged `feat/worker-native-route-b` into `main` (`d1af5a4`) on the owner's word. Lean
  READMEs went straight to `main` (`8a193b4`, a one-off with the owner's approval).
- Workers Builds: the production trigger builds `main`. The preview trigger excludes `main` and
  `legacy/go-oracle` (exact names; `legacy/*` was rejected). One production build from `main`
  was run to confirm.
- The `ci.yml` trigger for `feat/worker-native-route-b` was removed in the records PR.
- The dashboard secrets `DB_PASSWORD` and `OLLAMA_API_KEY` turned out never to exist, so there
  was nothing to delete. The Worker has no secrets at all yet; `PASSWORD_PEPPER` comes with L2.
