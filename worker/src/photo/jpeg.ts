// Defensive server-side JPEG metadata strip (P4 WP-8B, plan §7.5).
//
// The client pipeline (frontend/src/components/photo/) re-encodes every
// photo through a canvas, which already drops EXIF, GPS and XMP. This
// module makes "no location metadata is stored" hold even when a client
// skips that step: it walks the JPEG marker structure byte by byte and
// rebuilds the file from the image-coding segments only. No pixel is
// decoded and no entropy-coded byte is changed, so the image data is
// bit-identical; only metadata segments disappear.
//
// Kept (a whitelist; anything not listed is either stripped or rejected):
//   SOF0–3/5–7/9–11/13–15  frame headers        DHT   Huffman tables
//   DAC  arithmetic tables                      DQT   quantisation tables
//   DRI  restart interval                       DNL   number of lines
//   SOS  scan header + its entropy-coded data   EOI
//   APP14 "Adobe" — only in its fixed 12-byte form (version + two flag
//   words + the colour-transform byte, no free text). Decoders need the
//   transform byte to read CMYK/YCCK files correctly.
// Stripped: every other APPn (APP1 Exif — which carries the GPS IFD —
//   and XMP, APP2 ICC/MPF, APP13 IPTC, APP0 JFIF/JFXX thumbnails, ...)
//   and COM comments. Bytes after EOI are dropped too: phone cameras
//   append MPF secondary images and vendor trailers there, and those
//   carry their own EXIF.
// Rejected (JpegFormatError): a missing SOI, truncation, a segment
// length that runs past the end, markers outside the JPEG baseline/
// progressive/lossless set (JPEG-LS, JPEG-XT extensions, reserved
// codes), a scan before any frame header, or no scan at all.
//
// CPU (risk ① — Workers Free's 10 ms): the walk visits only segment
// headers; inside entropy-coded data it jumps between 0xFF bytes with
// Uint8Array.indexOf (native), so cost scales with the number of 0xFF
// bytes, not the file size. The output is assembled with one copy.

const MARKER_PREFIX = 0xff;
const SOI = 0xd8;
const EOI = 0xd9;
const SOS = 0xda;
const COM = 0xfe;
const APP0 = 0xe0;
const APP1 = 0xe1;
const APP14 = 0xee;
const APP15 = 0xef;

/** Frame headers (SOFn): C4 = DHT, C8 = JPG (reserved), CC = DAC are not frames. */
const SOF_MARKERS: ReadonlySet<number> = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

/** Table/misc segments that are part of the coded image and are kept. */
const KEPT_TABLE_MARKERS: ReadonlySet<number> = new Set([
  0xc4, // DHT
  0xcc, // DAC
  0xdb, // DQT
  0xdc, // DNL
  0xdd, // DRI
]);

/** A metadata segment the strip removed (sizes only; never the contents). */
export interface StrippedSegment {
  /** The marker byte (0xE0–0xEF for APPn, 0xFE for COM). */
  marker: number;
  /** Payload length in bytes (the segment's length field minus 2). */
  length: number;
  /** What the segment's identifier string says it is. */
  kind: string;
}

export interface StripResult {
  /** The rebuilt JPEG: SOI, the kept segments in order, EOI. */
  bytes: Uint8Array;
  /** Every segment removed, in file order. */
  stripped: StrippedSegment[];
  /** Bytes found after EOI and dropped. */
  trailingBytes: number;
  /**
   * The EXIF orientation tag (1–8) read from the first APP1 Exif segment
   * before it was dropped, or null when absent/unreadable. A value other
   * than 1 means the client did NOT bake rotation into the pixels; once
   * the tag is gone the stored image would be sideways (and Jev ignores
   * the tag anyway — §7.5), so the route refuses such uploads.
   */
  exifOrientation: number | null;
}

export class JpegFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JpegFormatError";
  }
}

/** True when the bytes start with the JPEG SOI marker followed by another marker. */
export function hasJpegMagic(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 3 &&
    bytes[0] === MARKER_PREFIX &&
    bytes[1] === SOI &&
    bytes[2] === MARKER_PREFIX
  );
}

const ascii = new TextDecoder("latin1");

function startsWithAscii(payload: Uint8Array, prefix: string): boolean {
  if (payload.length < prefix.length) return false;
  return ascii.decode(payload.subarray(0, prefix.length)) === prefix;
}

/** Names an APPn/COM segment from its identifier string (for logs and tests). */
export function classifyMetadataSegment(
  marker: number,
  payload: Uint8Array,
): string {
  if (marker === COM) return "comment";
  if (marker === APP0) {
    if (startsWithAscii(payload, "JFIF\0")) return "jfif";
    if (startsWithAscii(payload, "JFXX\0")) return "jfxx";
  }
  if (marker === APP1) {
    if (startsWithAscii(payload, "Exif\0")) return "exif";
    if (startsWithAscii(payload, "http://ns.adobe.com/xap/1.0/\0")) return "xmp";
    if (startsWithAscii(payload, "http://ns.adobe.com/xmp/extension/\0")) {
      return "xmp-extension";
    }
  }
  if (marker === 0xe2) {
    if (startsWithAscii(payload, "ICC_PROFILE\0")) return "icc";
    if (startsWithAscii(payload, "MPF\0")) return "mpf";
  }
  if (marker === 0xed && startsWithAscii(payload, "Photoshop 3.0\0")) {
    return "iptc";
  }
  if (marker === APP14 && startsWithAscii(payload, "Adobe")) return "adobe";
  return `app${marker - APP0}`;
}

/** The fixed-form Adobe APP14 segment: "Adobe" + version(2) + flags0(2) + flags1(2) + transform(1). */
function isFixedAdobeSegment(payload: Uint8Array): boolean {
  return payload.length === 12 && startsWithAscii(payload, "Adobe");
}

/**
 * Reads the orientation tag (0x0112) from IFD0 of an APP1 Exif payload
 * ("Exif\0\0" + TIFF). Returns 1–8, or null when the tag is absent or
 * any offset is out of bounds. Never throws: the segment is being
 * dropped anyway, this only decides whether the upload is upright.
 */
export function readExifOrientation(payload: Uint8Array): number | null {
  const tiffStart = 6;
  if (!startsWithAscii(payload, "Exif\0") || payload.length < tiffStart + 8) {
    return null;
  }
  const view = new DataView(
    payload.buffer,
    payload.byteOffset + tiffStart,
    payload.length - tiffStart,
  );
  const order = view.getUint16(0, false);
  let little: boolean;
  if (order === 0x4949) little = true; // "II"
  else if (order === 0x4d4d) little = false; // "MM"
  else return null;
  if (view.getUint16(2, little) !== 42) return null;
  const ifd0 = view.getUint32(4, little);
  if (ifd0 + 2 > view.byteLength) return null;
  const count = view.getUint16(ifd0, little);
  for (let n = 0; n < count; n++) {
    const entry = ifd0 + 2 + n * 12;
    if (entry + 12 > view.byteLength) return null;
    if (view.getUint16(entry, little) !== 0x0112) continue;
    const type = view.getUint16(entry + 2, little);
    if (type !== 3) return null; // SHORT is the only valid type
    const value = view.getUint16(entry + 8, little);
    return value >= 1 && value <= 8 ? value : null;
  }
  return null;
}

/**
 * Rebuilds a JPEG without its metadata segments. Throws JpegFormatError
 * when the bytes are not a structurally valid JPEG.
 */
export function stripJpegMetadata(input: Uint8Array): StripResult {
  const len = input.length;
  if (!hasJpegMagic(input)) {
    throw new JpegFormatError("not a JPEG: missing SOI marker");
  }
  const pieces: Uint8Array[] = [input.subarray(0, 2)];
  const stripped: StrippedSegment[] = [];
  let exifOrientation: number | null = null;
  let sawFrame = false;
  let sawScan = false;
  let i = 2;

  for (;;) {
    if (i >= len) {
      throw new JpegFormatError("truncated JPEG: no EOI marker");
    }
    if (input[i] !== MARKER_PREFIX) {
      throw new JpegFormatError(`expected a marker at byte ${i}`);
    }
    // Any number of 0xFF fill bytes may precede a marker code.
    while (i < len && input[i] === MARKER_PREFIX) i++;
    if (i >= len) {
      throw new JpegFormatError("truncated JPEG: marker code missing");
    }
    const marker = input[i];
    const markerStart = i - 1; // the 0xFF directly before the code
    i++;

    if (marker === EOI) {
      if (!sawScan) {
        throw new JpegFormatError("JPEG has no image scan");
      }
      pieces.push(input.subarray(markerStart, i));
      return {
        bytes: concat(pieces),
        stripped,
        trailingBytes: len - i,
        exifOrientation,
      };
    }
    if (marker === 0x00 || marker === SOI || marker === 0x01 ||
        (marker >= 0xd0 && marker <= 0xd7)) {
      throw new JpegFormatError(
        `unexpected marker 0xFF${hex(marker)} outside a scan`,
      );
    }

    if (i + 2 > len) {
      throw new JpegFormatError("truncated JPEG: segment length missing");
    }
    const segLen = (input[i] << 8) | input[i + 1];
    if (segLen < 2 || i + segLen > len) {
      throw new JpegFormatError(
        `segment 0xFF${hex(marker)} length ${segLen} runs past the end`,
      );
    }
    const segEnd = i + segLen;
    const payload = input.subarray(i + 2, segEnd);

    const isApp = marker >= APP0 && marker <= APP15;
    if (isApp || marker === COM) {
      if (marker === APP14 && isFixedAdobeSegment(payload)) {
        pieces.push(input.subarray(markerStart, segEnd));
      } else {
        const kind = classifyMetadataSegment(marker, payload);
        if (kind === "exif" && exifOrientation === null) {
          exifOrientation = readExifOrientation(payload);
        }
        stripped.push({ marker, length: payload.length, kind });
      }
      i = segEnd;
      continue;
    }

    if (SOF_MARKERS.has(marker)) {
      sawFrame = true;
    } else if (marker === SOS) {
      if (!sawFrame) {
        throw new JpegFormatError("scan (SOS) before any frame header (SOF)");
      }
    } else if (!KEPT_TABLE_MARKERS.has(marker)) {
      throw new JpegFormatError(`unsupported JPEG marker 0xFF${hex(marker)}`);
    }
    pieces.push(input.subarray(markerStart, segEnd));
    i = segEnd;

    if (marker === SOS) {
      // Entropy-coded data runs until a 0xFF that is followed by
      // neither a stuffed 0x00 nor a restart marker (RST0–7).
      const dataStart = i;
      for (;;) {
        const ff = input.indexOf(MARKER_PREFIX, i);
        if (ff < 0) {
          throw new JpegFormatError("truncated JPEG: scan data has no end");
        }
        let next = ff + 1;
        while (next < len && input[next] === MARKER_PREFIX) next++;
        if (next >= len) {
          throw new JpegFormatError("truncated JPEG: scan data has no end");
        }
        const code = input[next];
        if (code === 0x00 || (code >= 0xd0 && code <= 0xd7)) {
          i = next + 1;
          continue;
        }
        pieces.push(input.subarray(dataStart, ff));
        i = ff;
        break;
      }
      sawScan = true;
    }
  }
}

function concat(pieces: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const piece of pieces) total += piece.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const piece of pieces) {
    out.set(piece, offset);
    offset += piece.length;
  }
  return out;
}

function hex(byte: number): string {
  return byte.toString(16).toUpperCase().padStart(2, "0");
}
