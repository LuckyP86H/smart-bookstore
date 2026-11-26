import { describe, expect, it } from "vitest";

import {
  hasJpegMagic,
  JpegFormatError,
  readExifOrientation,
  stripJpegMetadata,
} from "./jpeg";
import {
  ADOBE_SEGMENT,
  bytes,
  cameraJpeg,
  cleanJpeg,
  exifPayload,
  indexOfBytes,
  SCAN_AND_EOI,
  segment,
} from "./test-fixtures";

/** Lists the marker codes of every segment before SOS in a JPEG. */
function headerMarkers(jpeg: Uint8Array): number[] {
  const markers: number[] = [];
  let i = 2;
  while (i < jpeg.length) {
    while (jpeg[i] === 0xff) i++;
    const marker = jpeg[i];
    markers.push(marker);
    if (marker === 0xda) break;
    const len = (jpeg[i + 1] << 8) | jpeg[i + 2];
    i += 1 + len;
  }
  return markers;
}

describe("stripJpegMetadata", () => {
  it("removes APP1 Exif (with its GPS IFD), XMP, ICC, JFIF and comments", () => {
    const input = cameraJpeg();
    // Sanity: the fixture really carries the metadata the test is about.
    expect(indexOfBytes(input, "Exif\0")).toBeGreaterThan(0);
    expect(indexOfBytes(input, "GPSLatitude")).toBeGreaterThan(0);

    const result = stripJpegMetadata(input);
    const out = result.bytes;
    const markers = headerMarkers(out);
    expect(markers).not.toContain(0xe1); // no APP1 at all
    expect(markers).not.toContain(0xe0);
    expect(markers).not.toContain(0xe2);
    expect(markers).not.toContain(0xfe);
    expect(markers).toEqual([0xee, 0xdb, 0xc0, 0xc4, 0xda]);
    for (const needle of ["Exif", "GPSLatitude", "PhoneCo", "ICC_PROFILE", "JFIF", "43.65N", "xap/1.0"]) {
      expect(indexOfBytes(out, needle)).toBe(-1);
    }
    expect(result.stripped.map((s) => s.kind)).toEqual([
      "jfif", "exif", "xmp", "icc", "comment",
    ]);
  });

  it("keeps the scan data byte-identical and drops the trailer after EOI", () => {
    const input = cameraJpeg();
    const result = stripJpegMetadata(input);
    const out = result.bytes;
    // The output ends with exactly the input's SOS header + entropy data + EOI.
    expect(out.subarray(out.length - SCAN_AND_EOI.length)).toEqual(SCAN_AND_EOI);
    const inputScan = indexOfBytes(input, SCAN_AND_EOI);
    expect(result.trailingBytes).toBe(input.length - (inputScan + SCAN_AND_EOI.length));
    expect(result.trailingBytes).toBeGreaterThan(0);
  });

  it("keeps the fixed-form Adobe APP14 byte-for-byte", () => {
    const out = stripJpegMetadata(cameraJpeg()).bytes;
    expect(indexOfBytes(out, ADOBE_SEGMENT)).toBe(2);
  });

  it("drops an Adobe APP14 that is not the fixed 12-byte form", () => {
    const long = segment(0xee, bytes("Adobe", [0, 100, 0, 0, 0, 0, 1], "extra text"));
    const input = bytes([0xff, 0xd8], long, cleanJpeg().subarray(2));
    const result = stripJpegMetadata(input);
    expect(result.stripped.map((s) => s.kind)).toEqual(["adobe"]);
    expect(indexOfBytes(result.bytes, "extra text")).toBe(-1);
  });

  it("returns a clean JPEG unchanged", () => {
    const input = cleanJpeg();
    const result = stripJpegMetadata(input);
    expect(result.bytes).toEqual(input);
    expect(result.stripped).toEqual([]);
    expect(result.exifOrientation).toBeNull();
  });

  it("is idempotent", () => {
    const once = stripJpegMetadata(cameraJpeg()).bytes;
    expect(stripJpegMetadata(once).bytes).toEqual(once);
  });

  it("reports the EXIF orientation it dropped", () => {
    expect(stripJpegMetadata(cameraJpeg(1)).exifOrientation).toBe(1);
    expect(stripJpegMetadata(cameraJpeg(6)).exifOrientation).toBe(6);
  });

  it.each([
    ["missing SOI", bytes([0x00, 0x01, 0x02, 0x03])],
    ["truncated before EOI", cleanJpeg().subarray(0, cleanJpeg().length - 6)],
    ["segment length past the end", bytes([0xff, 0xd8, 0xff, 0xdb, 0x7f, 0xff, 0x00])],
    ["scan before frame header", bytes([0xff, 0xd8], SCAN_AND_EOI)],
    ["no scan at all", bytes([0xff, 0xd8, 0xff, 0xd9])],
    ["JPEG-LS frame marker", bytes([0xff, 0xd8], segment(0xf7, Uint8Array.from([1, 2])), SCAN_AND_EOI)],
    ["restart marker outside a scan", bytes([0xff, 0xd8, 0xff, 0xd0], SCAN_AND_EOI)],
  ])("rejects a malformed JPEG: %s", (_label, input) => {
    expect(() => stripJpegMetadata(input)).toThrow(JpegFormatError);
  });

  it("handles a 4 MiB scan without slowing to a byte-by-byte crawl", () => {
    const big = new Uint8Array(4 * 1024 * 1024 - 1024).fill(0x5a);
    for (let i = 0; i < big.length; i += 4096) {
      big[i] = 0xff;
      big[i + 1] = 0x00; // stuffed byte every 4 KiB
    }
    const input = bytes(cleanJpeg().subarray(0, cleanJpeg().length - 2), big, [0xff, 0xd9]);
    const started = performance.now();
    const out = stripJpegMetadata(input).bytes;
    const elapsed = performance.now() - started;
    expect(out.length).toBe(input.length);
    expect(elapsed).toBeLessThan(250); // generous: Node timing, not workerd CPU
  });
});

describe("hasJpegMagic", () => {
  it("accepts FF D8 FF and rejects PNG / text / short input", () => {
    expect(hasJpegMagic(cleanJpeg())).toBe(true);
    expect(hasJpegMagic(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]))).toBe(false);
    expect(hasJpegMagic(new TextEncoder().encode("hello"))).toBe(false);
    expect(hasJpegMagic(Uint8Array.from([0xff, 0xd8]))).toBe(false);
  });
});

describe("readExifOrientation", () => {
  it("reads the tag from a little-endian TIFF", () => {
    for (const value of [1, 3, 6, 8]) {
      expect(readExifOrientation(exifPayload(value))).toBe(value);
    }
  });

  it("returns null for out-of-range values and garbage", () => {
    expect(readExifOrientation(exifPayload(9))).toBeNull();
    expect(readExifOrientation(bytes("Exif\0\0", [0x41, 0x41, 0, 0]))).toBeNull();
    expect(readExifOrientation(bytes("NotExif"))).toBeNull();
  });
});
