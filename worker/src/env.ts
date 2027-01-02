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
  // The same for book-assistant questions, which are limited lower.
  ASSISTANT_RATE_LIMITER?: RateLimit;

  // Optional plain setting (wrangler.jsonc "vars"): PBKDF2 iteration target.
  // Resolved and clamped by auth/constants.ts; unset means the default there.
  PBKDF2_ITERATIONS?: string;

  // Optional plain setting (wrangler.jsonc "vars"): Workers AI embedding
  // model id for Route B P4 (plan §6 — model id lives in configuration,
  // never hardcoded). worker/src/ai/embeddings.ts throws when unset.
  EMBEDDING_MODEL?: string;

  // Optional plain setting: Workers AI text model of the book assistant
  // (worker/src/assistant/). Unset, the assistant falls back to word search.
  ASSISTANT_MODEL?: string;
  // Optional plain setting: assistant questions per UTC day before the
  // word-match fallback takes over (default 800; "0" disables the cap).
  ASSISTANT_DAILY_LIMIT?: string;

  // Optional plain settings: Jev in the book assistant (assistant/judge.ts).
  // JEV_ENABLED is off unless "true"; JEV_MODEL is an exact jev-X.Y.Z.
  // It also needs the TYPESAFE_API_KEY secret below.
  JEV_ENABLED?: string;
  JEV_MODEL?: string;

  // Optional plain setting: Path B online serving feature flag
  // (PR 5). The code treats unset or anything but "true" as off;
  // wrangler.jsonc currently ships "true" (2026-11-30), so a durable
  // off means changing the config value.
  PATHB_ONLINE_ENABLED?: string;

  // Optional plain setting: PR 6 reversibility-demo gate. The code
  // treats unset or anything but "true" as off; wrangler.jsonc
  // currently ships "true" (2026-11-30). When off, the demo RPCs stay
  // inert (enabled=false, no writes) and hide the demo surface on the work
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
  GOOGLE_BOOKS_API_KEY?: string;
  // TypeSafe (Jev). Prepaid; without it the assistant runs on Workers AI alone.
  TYPESAFE_API_KEY?: string;
  // Route B P2: password pepper (PBKDF2-DESIGN.md §6), current version.
  // Previous versions stay available as PASSWORD_PEPPER_V<n> during a
  // rotation window; auth/store-checker.ts picks both forms up.
  PASSWORD_PEPPER?: string;
}