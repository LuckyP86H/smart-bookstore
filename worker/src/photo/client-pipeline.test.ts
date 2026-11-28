// Tests for the client photo pipeline's pure modules
// (frontend/src/components/photo/pipeline.ts and upload.ts).
//
// Why they live here: the frontend has no test runner, and a *.test.ts
// under frontend/src would be compiled by the frontend's `tsc -b`, which
// cannot resolve "vitest" (the frontend's own package has no vitest). The
// root vitest run reaches the frontend modules through this file; both
// are DOM-free, so they also pass the Worker typecheck. What stays
// untested: canvas.ts (createImageBitmap orientation baking, canvas JPEG
// encoding) and PhotoCapture.tsx — Node has no canvas.

import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_MAX_EDGE,
  detectImageKind,
  MAX_SOURCE_BYTES,
  MAX_UPLOAD_BYTES,
  PhotoPipelineError,
  preparePhoto,
  QUALITY_LADDER,
  targetSize,
  type PhotoAdapters,
} from "../../../frontend/src/components/photo/pipeline";
import {
  PHOTO_UPLOAD_PATH as CLIENT_UPLOAD_PATH,
  PhotoUploadError,
  uploadPhoto,
} from "../../../frontend/src/components/photo/upload";
import { PHOTO_MAX_BYTES, PHOTO_UPLOAD_PATH } from "./route";
import { cleanJpeg } from "./test-fixtures";

const JPEG_HEAD = [0xff, 0xd8, 0xff, 0xe0];
const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const heicHead = (brand: string) =>
  new Uint8Array([0, 0, 0, 0x18, ...new TextEncoder().encode(`ftyp${brand}`), 0, 0, 0, 0]);

describe("client/server constants stay equal (deliberate mirror)", () => {
  it("upload cap and path match the Worker route", () => {
    expect(MAX_UPLOAD_BYTES).toBe(PHOTO_MAX_BYTES);
    expect(CLIENT_UPLOAD_PATH).toBe(PHOTO_UPLOAD_PATH);
  });
});

describe("targetSize (resize math)", () => {
  it("defaults to a 1,200 px longest edge", () => {
    expect(DEFAULT_MAX_EDGE).toBe(1200);
    expect(targetSize(4032, 3024)).toEqual({ width: 1200, height: 900 });
    expect(targetSize(3024, 4032)).toEqual({ width: 900, height: 1200 });
    expect(targetSize(5000, 5000)).toEqual({ width: 1200, height: 1200 });
  });

  it("never upscales", () => {
    expect(targetSize(800, 600)).toEqual({ width: 800, height: 600 });
    expect(targetSize(1200, 10)).toEqual({ width: 1200, height: 10 });
  });

  it("honours a configured edge and rounds to whole pixels", () => {
    expect(targetSize(4032, 3024, 1600)).toEqual({ width: 1600, height: 1200 });
    expect(targetSize(4000, 2251, 1200)).toEqual({ width: 1200, height: 675 });
  });

  it("keeps extreme aspect ratios at least 1 px", () => {
    expect(targetSize(100000, 10)).toEqual({ width: 1200, height: 1 });
  });

  it("rejects nonsense input", () => {
    expect(() => targetSize(100, 100, 0)).toThrow(RangeError);
    expect(() => targetSize(0, 100)).toThrow(RangeError);
    expect(() => targetSize(100, 100, Number.NaN)).toThrow(RangeError);
  });
});

describe("detectImageKind", () => {
  it("sniffs by magic bytes, not by file type", () => {
    expect(detectImageKind(new Uint8Array(JPEG_HEAD))).toBe("jpeg");
    expect(detectImageKind(new Uint8Array(PNG_HEAD))).toBe("png");
    expect(detectImageKind(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 "))).toBe("webp");
    expect(detectImageKind(new TextEncoder().encode("GIF89a"))).toBe("gif");
    expect(detectImageKind(heicHead("heic"))).toBe("heic");
    expect(detectImageKind(heicHead("mif1"))).toBe("heic");
    expect(detectImageKind(heicHead("isom"))).toBe("unknown"); // an MP4, not HEIF
    expect(detectImageKind(new TextEncoder().encode("hello world"))).toBe("unknown");
  });
});

interface FakeSource { width: number; height: number }

/** Adapters that record calls and emit JPEG-headed blobs of a chosen size. */
function fakeAdapters(opts: {
  width?: number;
  height?: number;
  decodeFails?: boolean;
  encodeFails?: boolean;
  sizeForQuality?: (q: number) => number;
  outputHead?: number[];
} = {}) {
  const calls: { w: number; h: number; q: number }[] = [];
  const release = vi.fn();
  const adapters: PhotoAdapters<FakeSource> = {
    async decode() {
      if (opts.decodeFails) throw new Error("cannot decode");
      const width = opts.width ?? 4032;
      const height = opts.height ?? 3024;
      return { source: { width, height }, width, height };
    },
    async encodeJpeg(_source, w, h, q) {
      calls.push({ w, h, q });
      if (opts.encodeFails) throw new Error("2D canvas unavailable");
      const size = opts.sizeForQuality?.(q) ?? 300_000;
      const out = new Uint8Array(size);
      out.set(opts.outputHead ?? JPEG_HEAD);
      return new Blob([out]);
    },
    release,
  };
  return { adapters, calls, release };
}

describe("preparePhoto", () => {
  it("decodes, resizes to 1,200 px and encodes at the first quality step", async () => {
    const { adapters, calls, release } = fakeAdapters();
    const result = await preparePhoto(new Blob([new Uint8Array(JPEG_HEAD)]), adapters);
    expect(calls).toEqual([{ w: 1200, h: 900, q: QUALITY_LADDER[0] }]);
    expect(result).toMatchObject({
      width: 1200, height: 900, sourceWidth: 4032, sourceHeight: 3024, sourceKind: "jpeg",
    });
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("passes a configured edge through", async () => {
    const { adapters, calls } = fakeAdapters({ width: 3024, height: 4032 });
    await preparePhoto(new Blob([new Uint8Array(PNG_HEAD)]), adapters, { maxEdge: 1600 });
    expect(calls[0]).toMatchObject({ w: 1200, h: 1600 });
  });

  it("steps down the quality ladder until the output fits the cap", async () => {
    const { adapters, calls } = fakeAdapters({
      sizeForQuality: (q) => (q > 0.8 ? MAX_UPLOAD_BYTES + 1 : 1000),
    });
    const result = await preparePhoto(new Blob([new Uint8Array(JPEG_HEAD)]), adapters);
    expect(calls.map((c) => c.q)).toEqual([0.85, 0.72]);
    expect(result.quality).toBe(0.72);
  });

  it("fails clearly when even the lowest quality is too large", async () => {
    const { adapters, release } = fakeAdapters({ sizeForQuality: () => MAX_UPLOAD_BYTES + 1 });
    await expect(preparePhoto(new Blob([new Uint8Array(JPEG_HEAD)]), adapters))
      .rejects.toMatchObject({ code: "too_large_output" });
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("refuses a canvas that silently produced PNG instead of JPEG", async () => {
    const { adapters } = fakeAdapters({ outputHead: PNG_HEAD });
    await expect(preparePhoto(new Blob([new Uint8Array(JPEG_HEAD)]), adapters))
      .rejects.toMatchObject({ code: "encode_not_jpeg" });
  });

  it("wraps encode and resize failures in a typed prepare_failed error", async () => {
    const encode = fakeAdapters({ encodeFails: true });
    const error = await preparePhoto(new Blob([new Uint8Array(JPEG_HEAD)]), encode.adapters)
      .catch((e) => e);
    expect(error).toBeInstanceOf(PhotoPipelineError);
    expect(error.code).toBe("prepare_failed");
    expect(error.message).toBe("The photo could not be prepared. Try taking it again.");
    expect(encode.release).toHaveBeenCalledTimes(1);
    // A zero-size decode makes targetSize throw RangeError.
    await expect(
      preparePhoto(new Blob([new Uint8Array(JPEG_HEAD)]), fakeAdapters({ width: 0, height: 0 }).adapters),
    ).rejects.toMatchObject({ code: "prepare_failed" });
  });

  it("HEIC: decodes natively when the browser can (Safari)", async () => {
    const { adapters } = fakeAdapters();
    const result = await preparePhoto(new Blob([heicHead("heic")]), adapters);
    expect(result.sourceKind).toBe("heic");
  });

  it("HEIC: tells the user to convert to JPEG when the browser cannot", async () => {
    const { adapters } = fakeAdapters({ decodeFails: true });
    const error = await preparePhoto(new Blob([heicHead("heic")]), adapters).catch((e) => e);
    expect(error).toBeInstanceOf(PhotoPipelineError);
    expect(error.code).toBe("heic_unsupported");
    expect(error.message).toMatch(/Convert the photo to JPEG first/);
  });

  it("other decode failures and unsupported types get their own messages", async () => {
    await expect(
      preparePhoto(new Blob([new Uint8Array(JPEG_HEAD)]), fakeAdapters({ decodeFails: true }).adapters),
    ).rejects.toMatchObject({ code: "decode_failed" });
    await expect(
      preparePhoto(new Blob([new TextEncoder().encode("GIF89a")]), fakeAdapters().adapters),
    ).rejects.toMatchObject({ code: "unsupported_type" });
  });

  it("refuses a source file over the memory guard before decoding", async () => {
    const { adapters, calls } = fakeAdapters();
    const huge = { size: MAX_SOURCE_BYTES + 1 } as Blob;
    await expect(preparePhoto(huge, adapters)).rejects.toMatchObject({ code: "too_large_source" });
    expect(calls).toEqual([]);
  });
});

describe("uploadPhoto", () => {
  it("POSTs image/jpeg with Basic auth to /api/photos", async () => {
    const fetchFn = vi.fn(async () =>
      Response.json(
        { photoKey: "photos/1/k.jpg", bytes: 10, retention: "store", strippedSegments: 0 },
        { status: 201 },
      ),
    );
    const blob = new Blob([cleanJpeg()]);
    const result = await uploadPhoto(blob, {
      baseUrl: "https://shop.example/",
      username: "merchant1",
      password: "password1",
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    expect(result.photoKey).toBe("photos/1/k.jpg");
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://shop.example/api/photos");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      Authorization: `Basic ${btoa("merchant1:password1")}`,
      "Content-Type": "image/jpeg",
    });
    expect(init.body).toBe(blob);
  });

  it.each([
    [401, /Sign in as a merchant/],
    [413, /too large/],
    [503, /not available/],
    [500, /HTTP 500/],
  ])("maps HTTP %i to a readable error", async (status, pattern) => {
    const fetchFn = async () => new Response("{}", { status });
    const error = await uploadPhoto(new Blob([cleanJpeg()]), {
      baseUrl: "https://shop.example",
      username: "u",
      password: "p",
      fetchFn: fetchFn as unknown as typeof fetch,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(PhotoUploadError);
    expect(error.status).toBe(status);
    expect(error.message).toMatch(pattern);
  });

  it("reports a network failure as status 0", async () => {
    const error = await uploadPhoto(new Blob([cleanJpeg()]), {
      baseUrl: "https://shop.example",
      username: "u",
      password: "p",
      fetchFn: (async () => { throw new TypeError("offline"); }) as unknown as typeof fetch,
    }).catch((e) => e);
    expect(error.status).toBe(0);
  });
});
