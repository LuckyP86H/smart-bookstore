// Crafted JPEG byte streams for the WP-8B tests. Structurally valid
// (every segment length correct, stuffing and restart markers in the scan)
// but not meant to decode to a sensible picture: the strip never decodes
// pixels, so structure is what the tests need.

const enc = new TextEncoder();

export function bytes(...parts: (number[] | Uint8Array | string)[]): Uint8Array {
  const arrays = parts.map((p) =>
    typeof p === "string" ? enc.encode(p) : p instanceof Uint8Array ? p : Uint8Array.from(p),
  );
  const total = arrays.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

/** One marker segment: FF <marker> <len hi> <len lo> <payload>. */
export function segment(marker: number, payload: Uint8Array): Uint8Array {
  const len = payload.length + 2;
  return bytes([0xff, marker, len >> 8, len & 0xff], payload);
}

function u16le(v: number): number[] {
  return [v & 0xff, (v >> 8) & 0xff];
}
function u32le(v: number): number[] {
  return [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff];
}

/**
 * An APP1 Exif payload ("Exif\0\0" + little-endian TIFF) whose IFD0 holds
 * Make, Orientation and a GPSInfo pointer to a GPS IFD with latitude ref,
 * latitude and longitude.
 */
export function exifPayload(orientation: number): Uint8Array {
  // TIFF header (8) + IFD0 at 8: count(2) + 3 entries(36) + next(4) = 42 → GPS IFD at 50.
  const gpsIfd = 50;
  // GPS IFD: count(2) + 3 entries(36) + next(4) = 42 → data at 92.
  const latData = 92; // 3 RATIONALs = 24 bytes
  const lonData = latData + 24;
  const make = lonData + 24; // "PhoneCo\0"
  const tiff = bytes(
    [0x49, 0x49, 42, 0], u32le(8),
    // IFD0
    u16le(3),
    u16le(0x010f), u16le(2), u32le(8), u32le(make), // Make (ASCII, offset)
    u16le(0x0112), u16le(3), u32le(1), u16le(orientation), u16le(0), // Orientation
    u16le(0x8825), u16le(4), u32le(1), u32le(gpsIfd), // GPSInfo pointer
    u32le(0),
    // GPS IFD
    u16le(3),
    u16le(0x0001), u16le(2), u32le(2), [0x4e, 0, 0, 0], // GPSLatitudeRef "N"
    u16le(0x0002), u16le(5), u32le(3), u32le(latData), // GPSLatitude
    u16le(0x0004), u16le(5), u32le(3), u32le(lonData), // GPSLongitude
    u32le(0),
    // latitude 43/1, 39/1, 1234/100 ; longitude 79/1, 23/1, 5678/100
    u32le(43), u32le(1), u32le(39), u32le(1), u32le(1234), u32le(100),
    u32le(79), u32le(1), u32le(23), u32le(1), u32le(5678), u32le(100),
    "PhoneCo\0",
  );
  return bytes("Exif\0\0", tiff);
}

export const XMP_PAYLOAD = bytes(
  "http://ns.adobe.com/xap/1.0/\0",
  '<x:xmpmeta><rdf:Description exif:GPSLatitude="43,39.2N"/></x:xmpmeta>',
);

const DQT = segment(0xdb, bytes([0x00], new Uint8Array(64).fill(1)));
const SOF0 = segment(
  0xc0,
  Uint8Array.from([8, 0, 16, 0, 16, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]),
);
const DHT = segment(
  0xc4,
  bytes([0x00], [1, ...new Array<number>(15).fill(0)], [0x00]),
);
const SOS_HEADER = segment(0xda, Uint8Array.from([3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0]));
/** Entropy-coded data with a stuffed 0xFF00 and a restart marker (RST0). */
const SCAN_DATA = Uint8Array.from([
  0x12, 0x34, 0xff, 0x00, 0x56, 0xab, 0xff, 0xd0, 0x9a, 0xff, 0x00, 0x01, 0x7f,
]);
const EOI = Uint8Array.from([0xff, 0xd9]);
export const ADOBE_SEGMENT = segment(0xee, bytes("Adobe", [0, 100, 0, 0, 0, 0, 1]));

/** The image-coding part every fixture shares, SOS through EOI. */
export const SCAN_AND_EOI = bytes(SOS_HEADER, SCAN_DATA, EOI);

/** A clean JPEG: what a canvas re-encode produces (no APPn at all). */
export function cleanJpeg(): Uint8Array {
  return bytes([0xff, 0xd8], DQT, SOF0, DHT, SCAN_AND_EOI);
}

/**
 * A camera-style JPEG: JFIF, Exif (with GPS), XMP (with GPS), ICC, a
 * comment, an Adobe APP14, then the coded image, then an MPF-style trailer
 * after EOI carrying another Exif block.
 */
export function cameraJpeg(orientation = 1): Uint8Array {
  return bytes(
    [0xff, 0xd8],
    segment(0xe0, bytes("JFIF\0", [1, 1, 0, 0, 72, 0, 72, 0, 0])),
    segment(0xe1, exifPayload(orientation)),
    segment(0xe1, XMP_PAYLOAD),
    segment(0xe2, bytes("ICC_PROFILE\0", [1, 1], "fake-profile")),
    segment(0xfe, bytes("shot at 43.65N 79.38W")),
    ADOBE_SEGMENT,
    [0xff, 0xff], // fill bytes before the next marker are legal
    DQT,
    SOF0,
    DHT,
    SCAN_AND_EOI,
    // trailer: a second embedded image with its own Exif
    [0xff, 0xd8],
    segment(0xe1, exifPayload(1)),
  );
}

export function indexOfBytes(haystack: Uint8Array, needle: Uint8Array | string): number {
  const n = typeof needle === "string" ? enc.encode(needle) : needle;
  outer: for (let i = 0; i + n.length <= haystack.length; i++) {
    for (let j = 0; j < n.length; j++) {
      if (haystack[i + j] !== n[j]) continue outer;
    }
    return i;
  }
  return -1;
}
