import { crc32, deflateSync } from "node:zlib";

// The image bytes of #268 (Clinic logo in settings): a helper for
// tests/clinic-logo.test.ts and the two pg-clinic-logo files, not a test.
//
// `png` is a real PNG (correct CRCs, decodable). `jpeg` is a real grayscale or
// multi-component JPEG with one flat colour. Both write only the header size,
// not the pixels, when a side is over REAL_PIXELS_MAX: the app never decodes.
// The parts are exported so a test can put together a broken or unusual file.

const REAL_PIXELS_MAX = 2048;

export type Bytes = Uint8Array<ArrayBuffer>;

/** The parts joined, in a buffer of their own (no offset into a pool). */
export function concat(...parts: ArrayLike<number>[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** ASCII text as bytes. */
export const ascii = (text: string): Bytes => concat(Buffer.from(text, "latin1"));

const u16 = (n: number) => [(n >>> 8) & 0xff, n & 0xff];
export const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];

/* ─── PNG ──────────────────────────────────────────────────────────────── */

export const PNG_SIGNATURE: Bytes = concat([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Length, type, data and the CRC of type and data. */
export function pngChunk(type: string, data: ArrayLike<number> = []): Bytes {
  const body = concat(ascii(type), data);
  return concat(u32(data.length), body, u32(crc32(body)));
}

/** IHDR for 8-bit RGB. */
export const ihdr = (width: number, height: number): Bytes => pngChunk("IHDR", [...u32(width), ...u32(height), 8, 2, 0, 0, 0]);

/** The compressed pixels of one flat colour taken from `seed`. */
export function pngPixels(width: number, height: number, seed: number): Bytes {
  const real = width <= REAL_PIXELS_MAX && height <= REAL_PIXELS_MAX;
  const row = Buffer.alloc(1 + (real ? width : 1) * 3, seed & 0xff);
  row[0] = 0; // filter: none
  return concat(deflateSync(Buffer.concat(Array<Buffer>(real ? height : 1).fill(row))));
}

export const png = (width: number, height: number, seed = 1): Bytes =>
  concat(PNG_SIGNATURE, ihdr(width, height), pngChunk("IDAT", pngPixels(width, height, seed)), pngChunk("IEND"));

/** `file` (from `png`) padded to exactly `size` bytes with an ancillary chunk before IEND. */
export function padPng(file: Bytes, size: number): Bytes {
  const end = file.length - 12; // IEND is the last 12 bytes
  return concat(file.subarray(0, end), pngChunk("paDd", new Uint8Array(size - file.length - 12)), file.subarray(end));
}

/* ─── JPEG ─────────────────────────────────────────────────────────────── */

export const SOI: Bytes = concat([0xff, 0xd8]);
export const EOI: Bytes = concat([0xff, 0xd9]);

/** A marker segment: FF, the marker, the length (payload + 2) and the payload. */
export const segment = (marker: number, payload: ArrayLike<number>): Bytes => concat([0xff, marker, ...u16(payload.length + 2)], payload);

const ids = (components: number) => Array.from({ length: components }, (_, i) => i + 1);

/** A start of frame. `marker` 0xc0 is SOF0. */
export const sofSegment = (marker: number, width: number, height: number, components = 3, precision = 8): Bytes =>
  segment(marker, [precision, ...u16(height), ...u16(width), components, ...ids(components).flatMap((id) => [id, 0x11, 0])]);

/** A start of scan header. */
export const sosSegment = (components = 3): Bytes => segment(0xda, [components, ...ids(components).flatMap((id) => [id, 0]), 0, 63, 0]);

/** APP0 (JFIF), one quantisation table and two Huffman tables of one 1-bit code each. */
export const JPEG_TABLES: Bytes = concat(
  segment(0xe0, [...ascii("JFIF"), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]),
  segment(0xdb, [0, ...Array<number>(64).fill(1)]),
  segment(0xc4, [0x00, 1, ...Array<number>(15).fill(0), 0]),
  segment(0xc4, [0x10, 1, ...Array<number>(15).fill(0), 0]),
);

/** Scan data for a flat image: every 8x8 block is the two bits "00", padded with ones. */
function jpegScan(width: number, height: number, components: number): Bytes {
  if (width > REAL_PIXELS_MAX || height > REAL_PIXELS_MAX) return concat([0x3f]);
  const bits = 2 * components * Math.ceil(width / 8) * Math.ceil(height / 8);
  const out = new Uint8Array(Math.ceil(bits / 8));
  if (bits % 8 !== 0) out[out.length - 1] = 0xff >>> (bits % 8);
  return out;
}

/** A baseline JPEG (or SOF1 with `sof` 0xc1). `seed` goes in a comment, so two seeds give two files. */
export function jpeg(width: number, height: number, seed = 1, { sof = 0xc0, components = 3 } = {}): Bytes {
  return concat(
    SOI,
    JPEG_TABLES,
    segment(0xfe, ascii(`seed ${seed}`)),
    sofSegment(sof, width, height, components),
    sosSegment(components),
    jpegScan(width, height, components),
    EOI,
  );
}
