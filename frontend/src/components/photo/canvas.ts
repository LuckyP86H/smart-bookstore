// Browser adapters for the photo pipeline (P4 WP-8B). This is the only
// photo module that touches DOM APIs, and it is not unit-tested (Node has
// no canvas); pipeline.ts holds the testable logic.
//
// Orientation: createImageBitmap(..., { imageOrientation: "from-image" })
// applies the EXIF orientation while decoding, so the bitmap's pixels are
// upright and the canvas draws them that way — rotation is baked in, which
// §7.5 needs because Jev ignores orientation tags. The <img> fallback (for
// browsers without createImageBitmap on this type) also applies EXIF
// orientation: CSS image-orientation defaults to from-image in current
// browsers.
//
// Metadata: canvas JPEG encoding writes fresh pixels with no EXIF, GPS or
// XMP segments. The Worker strips again defensively (photo/jpeg.ts).

import type { PhotoAdapters } from "./pipeline";

export interface DecodedSource {
  image: CanvasImageSource;
  close(): void;
}

async function decodeWithImageElement(blob: Blob): Promise<DecodedSource & { width: number; height: number }> {
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.src = url;
  try {
    await img.decode();
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
  return {
    image: img,
    width: img.naturalWidth,
    height: img.naturalHeight,
    close: () => URL.revokeObjectURL(url),
  };
}

function canvasToJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("canvas.toBlob returned null"))),
      "image/jpeg",
      quality,
    );
  });
}

export const browserPhotoAdapters: PhotoAdapters<DecodedSource> = {
  async decode(blob) {
    if (typeof createImageBitmap === "function") {
      try {
        const bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
        return {
          source: { image: bitmap, close: () => bitmap.close() },
          width: bitmap.width,
          height: bitmap.height,
        };
      } catch {
        // Fall through to <img>, which some browsers decode more formats with.
      }
    }
    const decoded = await decodeWithImageElement(blob);
    return { source: decoded, width: decoded.width, height: decoded.height };
  },

  async encodeJpeg(source, width, height, quality) {
    if (typeof OffscreenCanvas !== "undefined") {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext("2d");
      if (ctx === null) throw new Error("2D canvas unavailable");
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(source.image, 0, 0, width, height);
      return canvas.convertToBlob({ type: "image/jpeg", quality });
    }
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (ctx === null) throw new Error("2D canvas unavailable");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(source.image, 0, 0, width, height);
    return canvasToJpeg(canvas, quality);
  },

  release(source) {
    source.close();
  },
};
