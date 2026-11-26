// Edge entry point for the Cloudflare deployment.
//
//   browser ──▶ this Worker ──┬─▶ static assets (the React build)      [Workers Static Assets]
//                             ├─▶ /bookstore.v1.*  ConnectRPC services, served by the
//                             │    Worker itself via Hyperdrive        [Route B, P1]
//                             ├─▶ /api/photos  photo upload (P4 WP-8B, photo/route.ts)
//                             └─▶ /api/* ──▶ 501 (containers removed, P4 PR 5)
//
// Postgres + pgvector lives in Supabase; the Worker reaches it through
// Hyperdrive. Responsibilities stay separate: Supabase = data,
// Cloudflare = hosting and routing.
//
// P4 PR 5 (§12 decision 12): the Go backend and Python ai-service
// container declarations came out of wrangler.jsonc in this PR, and
// the Durable Object container classes went with them. /api/* (the
// old AI routes) answers 501 until Act 2 ports those routes to the
// Worker; the ConnectRPC surface is unaffected. The cron trigger
// (wrangler.jsonc "triggers") drives the §5 sweep reconciler.

import { checkLoginRateLimit } from "./auth/rate-limit";
import { handleConnectRequest } from "./connect-app";
import { createDb } from "./db/client";
import { runSweep } from "./db/sweep";
import { hyperdriveProof } from "./dev/hyperdrive-proof";
import type { Env } from "./env";
import { handlePhotoUploadRequest, PHOTO_UPLOAD_PATH } from "./photo/route";

export type { Env };

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const { pathname } = new URL(request.url);

    // DEV-ONLY (Route B P0): connectivity proof through the Hyperdrive
    // binding. Must be removed or gated before production — see
    // worker/src/dev/hyperdrive-proof.ts.
    if (pathname === "/api/dev/hyperdrive-proof") {
      return hyperdriveProof(env);
    }

    // Route B P2: rate-limit the login-bearing routes (every Connect RPC
    // carries Basic auth; /api/ai/chat too) before any credential work.
    const rateLimited = await checkLoginRateLimit(request, env);
    if (rateLimited !== null) {
      return rateLimited;
    }

    // Route B P1: the ConnectRPC services are served by the Worker itself
    // (connect-app.ts) against Hyperdrive.
    if (pathname.startsWith("/bookstore.v1.")) {
      return handleConnectRequest(request, env, ctx);
    }
    // P4 WP-8B: the photo upload route. /api/* is already run-worker-first
    // (wrangler.jsonc), so it only has to be matched before the 501 below.
    if (pathname === PHOTO_UPLOAD_PATH) {
      return handlePhotoUploadRequest(request, env, ctx);
    }
    if (pathname.startsWith("/api/")) {
      // The containers that served /api/* were removed in PR 5 (see
      // the header). Answer honestly instead of proxying nowhere.
      return Response.json(
        {
          error:
            "This API is not available: the container services were " +
            "removed in P4 PR 5 and these routes return with Act 2.",
        },
        { status: 501 },
      );
    }
    return env.ASSETS.fetch(request);
  },

  // The §5 cron sweep: reconcile + claim + run the task table. One
  // Hyperdrive-backed client per tick, like the request path.
  async scheduled(
    _event: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    const db = createDb(env);
    try {
      const result = await runSweep({
        run: db.run,
        begin: db.begin,
        workerId: "cron-sweep",
        pathbEnabled: env.PATHB_ONLINE_ENABLED === "true",
      });
      console.log("cron sweep:", JSON.stringify(result));
    } finally {
      await db.close().catch(() => undefined);
    }
    void ctx;
  },
} satisfies ExportedHandler<Env>;
