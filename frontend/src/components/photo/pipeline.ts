// Client photo pipeline (P4 WP-8B, plan §7.5) — the pure, DOM-free part.
//
//   pick file ─▶ sniff type ─▶ decode (orientation baked) ─▶ resize
//            ─▶ JPEG re-encode (drops EXIF/GPS/XMP) ─▶ size check ─▶ upload
//
// The browser work (createImageBitmap, canvas) sits behind PhotoAdapters
// so this module can be unit-tested in Node; canvas.ts holds the real
// adapters. Nothing here touches window/document.
//
// HEIC: decoded natively where the browser can (Safari 17+). Elsewhere the
// pipeline reports a clear "convert to JPEG first" error instead of
// shipping a decoder — the decision and the candidates weighed are in
// docs/WP-8B-BUILD-LOG.md. iOS file pickers with accept="image/*"
// already hand the page a JPEG, so the main HEIC source is covered.

/** Longest edge after resize. The §1 Jev cost figure was measured at 1,200 px. */
export const DEFAULT_MAX_EDGE = 1200;

/**
 * Upload cap, mirrored from worker/src/photo/route.ts PHOTO_MAX_BYTES
 * (held equal by worker/src/photo/client-pipeline.test.ts).
 */
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

/** Refuse to decode source files larger than this (memory guard). */
export const MAX_SOURCE_BYTES = 50 * 1024 * 1024;

/** JPEG qualities tried in order until the output fits MAX_UPLOAD_BYTES. */
export const QUALITY_LADDER: readonly number[] = [0.85, 0.72, 0.6];

export type ImageKind = "jpeg" | "png" | "webp" | "heic" | "gif" | "unknown";

/** Kinds the pipeline will try to decode. */
const DECODABLE: ReadonlySet<ImageKind> = new Set(["jpeg", "png", "webp", "heic"]);

/** ISO-BMFF brands that mean HEIF/HEIC still images. */
const HEIF_BRANDS: ReadonlySet<string> = new Set([
  "heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs", "mif1", "msf1",
]);

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  if (bytes.length < offset + length) return "";
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

/**
 * Sniffs the image type from the first bytes. File.type is not trusted:
 * several browsers report HEIC files with an empty type.
 */
export function detectImageKind(head: Uint8Array): ImageKind {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return "jpeg";
  }
  if (asciiAt(head, 0, 8) === "\x89PNG\r\n\x1a\n") return "png";
  if (asciiAt(head, 0, 4) === "RIFF" && asciiAt(head, 8, 4) === "WEBP") return "webp";
  if (asciiAt(head, 0, 4) === "GIF8") return "gif";
  if (asciiAt(head, 4, 4) === "ftyp") {
    if (HEIF_BRANDS.has(asciiAt(head, 8, 4))) return "heic";
    // Compatible brands follow the major brand + minor version.
    for (let offset = 16; offset + 4 <= Math.min(head.length, 32); offset += 4) {
      if (HEIF_BRANDS.has(asciiAt(head, offset, 4))) return "heic";
    }
  }
  return "unknown";
}

/**
 * Target size for a resize that only ever shrinks: the longest edge
 * becomes at most `maxEdge`, aspect ratio kept, each side at least 1 px.
 */
export function targetSize(
  width: number,
  height: number,
  maxEdge: number = DEFAULT_MAX_EDGE,
): { width: number; height: number } {
  if (!Number.isFinite(maxEdge) || maxEdge < 1) {
    throw new RangeError(`maxEdge must be a positive number, got ${maxEdge}`);
  }
  if (!(width > 0) || !(height > 0)) {
    throw new RangeError(`image has no size (${width}×${height})`);
  }
  const longest = Math.max(width, height);
  if (longest <= maxEdge) return { width, height };
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export type PhotoPipelineErrorCode =
  | "too_large_source"
  | "unsupported_type"
  | "heic_unsupported"
  | "decode_failed"
  | "encode_not_jpeg"
  | "too_large_output"
  | "prepare_failed";

const MESSAGES: Record<PhotoPipelineErrorCode, string> = {
  too_large_source: "That file is too large to process. Pick a photo under 50 MB.",
  unsupported_type: "That file is not a photo this app can read. Use a JPEG, PNG, WebP or HEIC photo.",
  heic_unsupported:
    "This browser cannot read HEIC photos. Convert the photo to JPEG first " +
    "(on iPhone: Settings → Camera → Formats → Most Compatible), or use Safari.",
  decode_failed: "The photo could not be read. Try taking it again.",
  encode_not_jpeg: "This browser could not convert the photo to JPEG.",
  too_large_output: "The photo is still too large after resizing. Try a smaller size.",
  prepare_failed: "The photo could not be prepared. Try taking it again.",
};

export class PhotoPipelineError extends Error {
  readonly code: PhotoPipelineErrorCode;
  constructor(code: PhotoPipelineErrorCode) {
    super(MESSAGES[code]);
    this.name = "PhotoPipelineError";
    this.code = code;
  }
}

/** Browser operations the pipeline needs (canvas.ts implements them). */
export interface PhotoAdapters<S> {
  /**
   * Decodes the file with its EXIF orientation APPLIED to the pixels
   * (createImageBitmap imageOrientation: "from-image"), so width/height
   * are the upright dimensions. Rejects when the browser cannot decode.
   */
  decode(blob: Blob): Promise<{ source: S; width: number; height: number }>;
  /** Draws `source` scaled to width×height and encodes it as JPEG. */
  encodeJpeg(source: S, width: number, height: number, quality: number): Promise<Blob>;
  /** Frees decoder memory (ImageBitmap.close). */
  release?(source: S): void;
}

export interface PreparePhotoOptions {
  maxEdge?: number;
  maxBytes?: number;
}

export interface PreparedPhoto {
  blob: Blob;
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
  sourceKind: ImageKind;
  quality: number;
}

async function headBytes(blob: Blob, count: number): Promise<Uint8Array> {
  return new Uint8Array(await blob.slice(0, count).arrayBuffer());
}

/** Runs the whole client pipeline on one picked file. */
export async function preparePhoto<S>(
  file: Blob,
  adapters: PhotoAdapters<S>,
  options: PreparePhotoOptions = {},
): Promise<PreparedPhoto> {
  const maxEdge = options.maxEdge ?? DEFAULT_MAX_EDGE;
  const maxBytes = options.maxBytes ?? MAX_UPLOAD_BYTES;
  if (file.size > MAX_SOURCE_BYTES) throw new PhotoPipelineError("too_large_source");

  const kind = detectImageKind(await headBytes(file, 32));
  if (!DECODABLE.has(kind)) throw new PhotoPipelineError("unsupported_type");

  let decoded: { source: S; width: number; height: number };
  try {
    decoded = await adapters.decode(file);
  } catch {
    throw new PhotoPipelineError(kind === "heic" ? "heic_unsupported" : "decode_failed");
  }
  try {
    const size = targetSize(decoded.width, decoded.height, maxEdge);
    for (const quality of QUALITY_LADDER) {
      const blob = await adapters.encodeJpeg(decoded.source, size.width, size.height, quality);
      // canvas.toBlob silently falls back to PNG for unsupported types.
      if (detectImageKind(await headBytes(blob, 4)) !== "jpeg") {
        throw new PhotoPipelineError("encode_not_jpeg");
      }
      if (blob.size <= maxBytes) {
        return {
          blob,
          width: size.width,
          height: size.height,
          sourceWidth: decoded.width,
          sourceHeight: decoded.height,
          sourceKind: kind,
          quality,
        };
      }
    }
    throw new PhotoPipelineError("too_large_output");
  } catch (err) {
    // Keep the error contract typed: a canvas failure ("2D canvas
    // unavailable") or a RangeError from a zero-size decode becomes
    // prepare_failed instead of leaking a raw error.
    if (err instanceof PhotoPipelineError) throw err;
    throw new PhotoPipelineError("prepare_failed");
  } finally {
    adapters.release?.(decoded.source);
  }
}
