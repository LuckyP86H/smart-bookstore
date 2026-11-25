import { describe, expect, it, vi } from "vitest";

import { createTestDoubleCredentialChecker } from "../auth/test-double";
import type { Env } from "../env";
import worker from "../index";
import { stripJpegMetadata } from "./jpeg";
import { createPhotoRetention, resolvePhotoRetention } from "./retention";
import {
  PHOTO_MAX_BYTES,
  PHOTO_UPLOAD_PATH,
  servePhotoUpload,
  type PhotoUploadResponse,
} from "./route";
import { MemoryPhotoStore } from "./store";
import { cameraJpeg, cleanJpeg, indexOfBytes } from "./test-fixtures";

const MERCHANT = `Basic ${btoa("merchant1:password1")}`;
const CUSTOMER = `Basic ${btoa("customer:password")}`;

function upload(
  body: BodyInit | null,
  headers: Record<string, string> = {},
  method = "POST",
): Request {
  return new Request(`https://worker.test${PHOTO_UPLOAD_PATH}`, {
    method,
    headers: { authorization: MERCHANT, "content-type": "image/jpeg", ...headers },
    body,
  });
}

function setup(envOverrides: Partial<Env> = {}) {
  const store = new MemoryPhotoStore();
  const log = vi.fn();
  let n = 0;
  const deps = {
    store,
    checker: createTestDoubleCredentialChecker(),
    newKey: (storeId: bigint) => `photos/${storeId}/key-${++n}.jpg`,
    log,
    now: () => new Date("2026-11-25T12:00:00Z"),
  };
  const env = { ...envOverrides } as Env;
  return { store, deps, env, log };
}

async function errorCode(response: Response): Promise<string> {
  return ((await response.json()) as { code: string }).code;
}

describe("POST /api/photos", () => {
  it("stores a stripped JPEG for a merchant and answers 201", async () => {
    const { store, deps, env, log } = setup();
    const response = await servePhotoUpload(upload(cameraJpeg()), env, deps);
    expect(response.status).toBe(201);
    const body = (await response.json()) as PhotoUploadResponse;
    expect(body).toEqual({
      photoKey: "photos/1/key-1.jpg",
      bytes: stripJpegMetadata(cameraJpeg()).bytes.length,
      retention: "store",
      strippedSegments: 5,
    });
    const stored = await store.get(body.photoKey);
    expect(stored).not.toBeNull();
    expect(indexOfBytes(stored!.body, "Exif")).toBe(-1);
    expect(indexOfBytes(stored!.body, "GPSLatitude")).toBe(-1);
    expect(stored!.meta).toEqual({
      storeId: "1",
      contentType: "image/jpeg",
      bytes: body.bytes,
      uploadedAt: "2026-11-25T12:00:00.000Z",
      retention: "store",
    });
    // A client that skipped the canvas re-encode is logged (kinds only).
    expect(log).toHaveBeenCalledWith({
      event: "photo_client_metadata_stripped",
      kinds: ["jfif", "exif", "xmp", "icc", "comment"],
    });
  });

  it("accepts a clean (canvas-encoded) JPEG without logging", async () => {
    const { deps, env, log } = setup();
    const response = await servePhotoUpload(upload(cleanJpeg()), env, deps);
    expect(response.status).toBe(201);
    expect(log).not.toHaveBeenCalled();
  });

  it("rejects unauthenticated requests with 401 and stores nothing", async () => {
    const { store, deps, env } = setup();
    for (const authorization of ["", "Basic !!!", `Basic ${btoa("merchant1:wrong")}`]) {
      const response = await servePhotoUpload(upload(cleanJpeg(), { authorization }), env, deps);
      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toBeNull();
    }
    expect(store.keys()).toEqual([]);
  });

  it("rejects customer accounts with 403", async () => {
    const { store, deps, env } = setup();
    const response = await servePhotoUpload(upload(cleanJpeg(), { authorization: CUSTOMER }), env, deps);
    expect(response.status).toBe(403);
    expect(store.keys()).toEqual([]);
  });

  it("answers 500 when the credential check itself fails", async () => {
    const { deps, env } = setup();
    deps.checker = { authenticate: async () => { throw new Error("db down"); } };
    const response = await servePhotoUpload(upload(cleanJpeg()), env, deps);
    expect(response.status).toBe(500);
  });

  it.each(["image/png", "application/octet-stream", "image/heic", ""])(
    "rejects Content-Type %j with 415",
    async (contentType) => {
      const { store, deps, env } = setup();
      const response = await servePhotoUpload(
        upload(cleanJpeg(), { "content-type": contentType }),
        env,
        deps,
      );
      expect(response.status).toBe(415);
      expect(await errorCode(response)).toBe("unsupported_media_type");
      expect(store.keys()).toEqual([]);
    },
  );

  it("rejects a body whose magic bytes are not JPEG with 415", async () => {
    const { deps, env } = setup();
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
    for (const body of [png, new TextEncoder().encode("<html>not an image</html>")]) {
      const response = await servePhotoUpload(upload(body), env, deps);
      expect(response.status).toBe(415);
      expect(await errorCode(response)).toBe("not_jpeg");
    }
  });

  it("rejects an empty body with 400", async () => {
    const { deps, env } = setup();
    const response = await servePhotoUpload(upload(new Uint8Array(0)), env, deps);
    expect(response.status).toBe(400);
  });

  it("rejects a structurally broken JPEG with 422", async () => {
    const { deps, env } = setup();
    const truncated = cleanJpeg().subarray(0, 40);
    const response = await servePhotoUpload(upload(truncated), env, deps);
    expect(response.status).toBe(422);
    expect(await errorCode(response)).toBe("invalid_jpeg");
  });

  it("rejects a photo whose rotation is only an EXIF tag with 422", async () => {
    const { store, deps, env } = setup();
    const response = await servePhotoUpload(upload(cameraJpeg(6)), env, deps);
    expect(response.status).toBe(422);
    expect(await errorCode(response)).toBe("orientation_not_baked");
    expect(store.keys()).toEqual([]);
  });

  it("rejects an oversize body with 413 — declared length", async () => {
    const { store, deps, env } = setup();
    const response = await servePhotoUpload(
      upload(cleanJpeg(), { "content-length": String(PHOTO_MAX_BYTES + 1) }),
      env,
      deps,
    );
    expect(response.status).toBe(413);
    expect(store.keys()).toEqual([]);
  });

  it("rejects an oversize body with 413 — streamed without a length", async () => {
    const { store, deps, env } = setup();
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent > PHOTO_MAX_BYTES + chunk.length) {
          controller.close();
          return;
        }
        sent += chunk.length;
        controller.enqueue(chunk);
      },
    });
    const request = new Request(`https://worker.test${PHOTO_UPLOAD_PATH}`, {
      method: "POST",
      headers: { authorization: MERCHANT, "content-type": "image/jpeg" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    const response = await servePhotoUpload(request, env, deps);
    expect(response.status).toBe(413);
    // It stopped reading shortly after the cap instead of draining the stream.
    expect(sent).toBeLessThanOrEqual(PHOTO_MAX_BYTES + 2 * chunk.length);
    expect(store.keys()).toEqual([]);
  });

  it("rejects non-POST methods with 405", async () => {
    const { deps, env } = setup();
    const response = await servePhotoUpload(upload(null, {}, "GET"), env, deps);
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("POST");
  });

  it("answers 503 before any credential check when no store is bound", async () => {
    const { deps, env } = setup();
    const authenticate = vi.fn(deps.checker.authenticate);
    const response = await servePhotoUpload(upload(cleanJpeg()), env, {
      ...deps,
      store: null,
      checker: { authenticate },
    });
    expect(response.status).toBe(503);
    expect(authenticate).not.toHaveBeenCalled();
  });
});

describe("PHOTO_RETENTION", () => {
  it("defaults to store; unset and blank mean store", () => {
    expect(resolvePhotoRetention(undefined)).toBe("store");
    expect(resolvePhotoRetention("  ")).toBe("store");
    expect(resolvePhotoRetention("delete_after_extract")).toBe("delete_after_extract");
  });

  it("store mode: the photo survives release()", async () => {
    const { store, deps, env } = setup({ PHOTO_RETENTION: "store" });
    const response = await servePhotoUpload(upload(cleanJpeg()), env, deps);
    const { photoKey, retention } = (await response.json()) as PhotoUploadResponse;
    expect(retention).toBe("store");
    const policy = createPhotoRetention(resolvePhotoRetention(env.PHOTO_RETENTION), store);
    expect(await policy.release(photoKey)).toEqual({ released: false, reason: "retained" });
    expect(await store.get(photoKey)).not.toBeNull();
  });

  it("delete_after_extract mode: stored for extraction, gone after release()", async () => {
    const { store, deps, env } = setup({ PHOTO_RETENTION: "delete_after_extract" });
    const response = await servePhotoUpload(upload(cleanJpeg()), env, deps);
    expect(response.status).toBe(201);
    const { photoKey, retention } = (await response.json()) as PhotoUploadResponse;
    expect(retention).toBe("delete_after_extract");
    // The extraction step can still read the bytes...
    const stored = await store.get(photoKey);
    expect(stored?.meta.retention).toBe("delete_after_extract");
    // ...and release() deletes them, idempotently.
    const policy = createPhotoRetention(resolvePhotoRetention(env.PHOTO_RETENTION), store);
    expect(await policy.release(photoKey)).toEqual({ released: true });
    expect(await store.get(photoKey)).toBeNull();
    expect(await policy.release(photoKey)).toEqual({ released: false, reason: "not_found" });
  });

  it("an unknown value fails closed: 500, nothing stored, body not read", async () => {
    const { store, deps, env, log } = setup({ PHOTO_RETENTION: "delete-after-extract" });
    const request = upload(cleanJpeg());
    const response = await servePhotoUpload(request, env, deps);
    expect(response.status).toBe(500);
    expect(await errorCode(response)).toBe("misconfigured");
    expect(request.bodyUsed).toBe(false);
    expect(store.keys()).toEqual([]);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ event: "photo_retention_misconfigured" }),
    );
    expect(() => resolvePhotoRetention("keep")).toThrow(/PHOTO_RETENTION/);
  });
});

describe("index.ts routing", () => {
  const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined } as unknown as ExecutionContext;

  it("dispatches /api/photos to the photo route (503 today: no store bound), not the 501 branch", async () => {
    const response = await worker.fetch(upload(cleanJpeg()), {} as Env, ctx);
    expect(response.status).toBe(503);
    expect(await errorCode(response)).toBe("storage_unavailable");
  });

  it("leaves every other /api/ path on the 501 answer", async () => {
    const response = await worker.fetch(
      new Request("https://worker.test/api/photos/other", { method: "POST" }),
      {} as Env,
      ctx,
    );
    expect(response.status).toBe(501);
  });
});
