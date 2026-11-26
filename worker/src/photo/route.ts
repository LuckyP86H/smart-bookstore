// Photo upload route (P4 WP-8B, plan §7.5): POST /api/photos.
//
// Path choice: /api/* is already in wrangler.jsonc's run_worker_first, so
// the Worker sees this path without a config change. index.ts dispatches
// it BEFORE the /api/* 501 branch (which stays the answer for every other
// /api/ path until Act 2). The path is not under /bookstore.v1.*: that
// namespace is the Connect router's, and a raw image body is not a
// Connect message.
//
// Order of checks (cheap and config checks first, credentials before the
// body is read):
//   405  method is not POST
//   503  no photo store is bound (true today: the bucket is owner input
//        O5). Answered BEFORE any credential work, so until a store exists
//        this route does no PBKDF2 work and is not a password oracle —
//        see "Needs" in docs/WP-8B-BUILD-LOG.md: the login rate limiter
//        must cover this path before a store is bound.
//   500  PHOTO_RETENTION is set to an unknown value (fails closed)
//   401  no/invalid Basic credentials        403  customer account
//   415  Content-Type is not image/jpeg
//   413  declared or actual body over PHOTO_MAX_BYTES
//   400  empty body
//   415  body does not start with the JPEG SOI magic bytes
//   422  structurally invalid JPEG, or EXIF orientation ≠ 1 (rotation was
//        not baked into the pixels by the client)
//   201  stored: { photoKey, bytes, retention, strippedSegments }
//
// Size cap: 4 MiB. The client resizes to a 1,200 px longest edge (the size
// the §1 Jev cost figure was measured at) and re-encodes as JPEG, which
// lands at roughly 0.1–0.5 MB. 4 MiB is just under the RAW size of a
// 1,200 × 1,200 RGB frame (4.32 MB), which a JPEG at any sane quality
// stays below; it also leaves room for a configured edge of ~2,000 px at
// normal quality. It is 25× under the Workers 100 MB request-body limit,
// and the strip copies the body once, so peak memory stays a few × 4 MiB
// against the 128 MB isolate limit.

import { parseBasicAuth, type CredentialChecker } from "../auth/basic";
import {
  createStoreCredentialChecker,
  passwordPolicyFromEnv,
} from "../auth/store-checker";
import { createDb } from "../db/client";
import type { Env } from "../env";
import { hasJpegMagic, JpegFormatError, stripJpegMetadata } from "./jpeg";
import {
  PhotoRetentionConfigError,
  resolvePhotoRetention,
  type PhotoRetentionMode,
} from "./retention";
import { newPhotoKey, photoStoreFromEnv, type PhotoStore } from "./store";

/** Mirrored in frontend/src/components/photo/upload.ts (parity-tested). */
export const PHOTO_UPLOAD_PATH = "/api/photos";

/** Mirrored in frontend/src/components/photo/pipeline.ts (parity-tested). */
export const PHOTO_MAX_BYTES = 4 * 1024 * 1024;

export interface PhotoUploadDeps {
  store: PhotoStore | null;
  checker: CredentialChecker;
  /** Defaults to crypto.randomUUID-based keys; tests may pin it. */
  newKey?: (storeId: bigint) => string;
  /** Structured event sink; defaults to console.warn. Never gets bytes. */
  log?: (event: Record<string, unknown>) => void;
  now?: () => Date;
}

export interface PhotoUploadResponse {
  photoKey: string;
  bytes: number;
  retention: PhotoRetentionMode;
  strippedSegments: number;
}

function fail(status: number, code: string, message: string): Response {
  return Response.json({ error: message, code }, { status });
}

/** The seam the tests use; handlePhotoUploadRequest supplies production deps. */
export async function servePhotoUpload(
  request: Request,
  env: Env,
  deps: PhotoUploadDeps,
): Promise<Response> {
  const log =
    deps.log ?? ((event: Record<string, unknown>) => console.warn(JSON.stringify(event)));

  if (request.method !== "POST") {
    return new Response(
      JSON.stringify({ error: "Use POST to upload a photo.", code: "method_not_allowed" }),
      {
        status: 405,
        headers: { Allow: "POST", "Content-Type": "application/json" },
      },
    );
  }
  const store = deps.store;
  if (store === null) {
    return fail(
      503,
      "storage_unavailable",
      "Photo storage is not configured on this deployment.",
    );
  }

  let retention: PhotoRetentionMode;
  try {
    retention = resolvePhotoRetention(env.PHOTO_RETENTION);
  } catch (err) {
    if (err instanceof PhotoRetentionConfigError) {
      log({ event: "photo_retention_misconfigured", message: err.message });
      return fail(500, "misconfigured", "Photo uploads are misconfigured.");
    }
    throw err;
  }

  const credentials = parseBasicAuth(request.headers.get("authorization"));
  if (credentials === null) {
    return fail(401, "unauthenticated", "Sign in as a merchant to upload photos.");
  }
  let identity;
  try {
    identity = await deps.checker.authenticate(
      credentials.username,
      credentials.password,
    );
  } catch (err) {
    log({
      event: "photo_auth_error",
      message: err instanceof Error ? err.message : String(err),
    });
    return fail(500, "internal", "Could not check credentials.");
  }
  if (identity === null) {
    return fail(401, "unauthenticated", "Sign in as a merchant to upload photos.");
  }
  if (identity.isCustomer) {
    return fail(403, "forbidden", "Only merchant accounts can upload photos.");
  }

  const mediaType = (request.headers.get("content-type") ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (mediaType !== "image/jpeg") {
    return fail(
      415,
      "unsupported_media_type",
      "Only image/jpeg uploads are accepted; the app converts photos to JPEG before upload.",
    );
  }

  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > PHOTO_MAX_BYTES) {
    return tooLarge();
  }
  const body = await readBodyCapped(request, PHOTO_MAX_BYTES);
  if (body === "too_large") {
    return tooLarge();
  }
  if (body.length === 0) {
    return fail(400, "empty_body", "The upload was empty.");
  }
  if (!hasJpegMagic(body)) {
    return fail(415, "not_jpeg", "The upload is not a JPEG image.");
  }

  let result;
  try {
    result = stripJpegMetadata(body);
  } catch (err) {
    if (err instanceof JpegFormatError) {
      return fail(422, "invalid_jpeg", `The JPEG could not be read: ${err.message}.`);
    }
    throw err;
  }
  if (result.exifOrientation !== null && result.exifOrientation !== 1) {
    return fail(
      422,
      "orientation_not_baked",
      "The photo's rotation is stored as a tag, not in the pixels; re-take or re-export it through the app.",
    );
  }
  const metadataKinds = result.stripped.map((segment) => segment.kind);
  if (metadataKinds.some((kind) => kind === "exif" || kind.startsWith("xmp"))) {
    // The client pipeline should already have dropped these; seeing them
    // means a client skipped the canvas re-encode. Kinds only, no content.
    log({ event: "photo_client_metadata_stripped", kinds: metadataKinds });
  }

  const key = (deps.newKey ?? newPhotoKey)(identity.storeId);
  await store.put(key, result.bytes, {
    storeId: identity.storeId.toString(),
    contentType: "image/jpeg",
    bytes: result.bytes.length,
    uploadedAt: (deps.now?.() ?? new Date()).toISOString(),
    retention,
  });
  const response: PhotoUploadResponse = {
    photoKey: key,
    bytes: result.bytes.length,
    retention,
    strippedSegments: result.stripped.length,
  };
  return Response.json(response, { status: 201 });
}

function tooLarge(): Response {
  return fail(
    413,
    "too_large",
    `Photos must be at most ${PHOTO_MAX_BYTES / (1024 * 1024)} MiB after resizing.`,
  );
}

/** Reads the body, giving up as soon as it exceeds `max` bytes. */
async function readBodyCapped(
  request: Request,
  max: number,
): Promise<Uint8Array | "too_large"> {
  if (request.body === null) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return "too_large";
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Worker entry point (index.ts): production store + PBKDF2 checker. */
export async function handlePhotoUploadRequest(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
): Promise<Response> {
  const store = photoStoreFromEnv(env);
  if (store === null) {
    // No database client is opened when there is nowhere to store.
    return servePhotoUpload(request, env, {
      store: null,
      checker: { authenticate: async () => null },
    });
  }
  const db = createDb(env);
  try {
    return await servePhotoUpload(request, env, {
      store,
      checker: createStoreCredentialChecker({
        run: db.run,
        policy: passwordPolicyFromEnv(env),
        waitUntil:
          ctx !== undefined ? (promise) => ctx.waitUntil(promise) : undefined,
      }),
    });
  } finally {
    await db.close().catch(() => undefined);
  }
}
