// Worker bindings and settings (see wrangler.jsonc). Kept in one module so
// every part of the Worker agrees on the shape of the environment.

// P4 PR 5: the BACKEND / AI_SERVICE Durable Object namespaces are
// gone with the container declarations (§12 decision 12).

export interface Env {
  ASSETS: Fetcher;

  // Route B: connection-pooled access to Supabase Postgres (wrangler.jsonc).
  HYPERDRIVE: Hyperdrive;

  // Route B P4: Workers AI binding (wrangler.jsonc "ai"). The embedding
  // model id is configuration, not code — see EMBEDDING_MODEL below.
  AI: Ai;

  // Route B P2: login rate limiting binding (wrangler.jsonc "ratelimits").
  // Optional so local tests without the binding still typecheck and run.
  LOGIN_RATE_LIMITER?: RateLimit;

  // Plain settings (wrangler.jsonc "vars")
  DB_HOST: string;
  DB_PORT: string;
  DB_USER: string;
  DB_NAME: string;
  DB_SSLMODE: string;
  DB_INIT_SCHEMA: string;
  LLM_MODEL: string;
  LLM_API_BASE: string;

  // Optional plain setting (wrangler.jsonc "vars"): PBKDF2 iteration target.
  // Resolved and clamped by auth/constants.ts; unset means the default there.
  PBKDF2_ITERATIONS?: string;

  // Optional plain setting (wrangler.jsonc "vars"): Workers AI embedding
  // model id for Route B P4 (plan §6 — model id lives in configuration,
  // never hardcoded). worker/src/ai/embeddings.ts throws when unset.
  EMBEDDING_MODEL?: string;

  // Optional plain setting: Path B online serving feature flag
  // (PR 5). Ships DARK: unset or anything but "true" disables Path B
  // serving (candidates, review band, assertions) — enabling is a
  // deliberate operator action, never a default.
  PATHB_ONLINE_ENABLED?: string;

  // Optional plain setting: PR 6 reversibility-demo gate. Ships DARK:
  // unset or anything but "true" keeps the demo RPCs inert
  // (enabled=false, no writes) and hides the demo surface on the work
  // page. Even when enabled, the demo only moves synthetic fixture
  // listings that carry no assertions (worker/src/db/demo.ts).
  WORK_DEMO_ENABLED?: string;

  // Optional plain setting (P4 WP-8B, plan §7.5, owner input O4): what
  // happens to an uploaded photo. "store" (default; unset means this)
  // keeps it as the listing's evidence; "delete_after_extract" deletes it
  // when the extraction caller calls release(). Any other value fails
  // closed (upload answers 500). Semantics: worker/src/photo/retention.ts.
  PHOTO_RETENTION?: string;

  // Secrets (Cloudflare dashboard → Settings → Variables and Secrets). Never commit these.
  DB_PASSWORD: string;
  OLLAMA_API_KEY: string;
  GOOGLE_BOOKS_API_KEY?: string;
  // Route B P2: password pepper (PBKDF2-DESIGN.md §6), current version.
  // Previous versions stay available as PASSWORD_PEPPER_V<n> during a
  // rotation window; auth/store-checker.ts picks both forms up.
  PASSWORD_PEPPER?: string;
}