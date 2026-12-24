/**
 * The checks on a clinic logo (#268). Only a file's structure is read: pixels
 * aren't decoded and CRCs aren't checked. No imports, so the settings card can
 * take the cap from here.
 */

export const LOGO_MAX_BYTES = 1_048_576;
export const LOGO_MAX_SIDE = 4096;

type Size = { w: number; h: number };

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const u16 = (b: Uint8Array, at: number) => (b[at] << 8) | b[at + 1];
const u32 = (b: Uint8Array, at: number) => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;

/** IHDR first, at least one IDAT, then IEND. Bytes after IEND are ignored. */
function walkPng(b: Uint8Array): Size | null {
  let at = PNG_SIGNATURE.length;
  let size: Size | null = null;
  let data = false;
  // A chunk is a length, a type, that many bytes and a CRC: 12 bytes and the data.
  while (b.length - at >= 12) {
    const length = u32(b, at);
    if (length > b.length - at - 12) return null;
    const type = String.fromCharCode(b[at + 4], b[at + 5], b[at + 6], b[at + 7]);
    if (!size) {
      if (type !== "IHDR" || length !== 13) return null;
      size = { w: u32(b, at + 8), h: u32(b, at + 12) };
    } else if (type === "IDAT") {
      data = true;
    } else if (type === "IEND") {
      return data ? size : null;
    }
    at += 12 + length;
  }
  return null;
}

/**
 * One 8-bit SOF0, SOF1 or SOF2 before the first SOS, then an EOI. Segments are
 * skipped by their length, so a thumbnail inside an APP segment is never read.
 */
function walkJpeg(b: Uint8Array): Size | null {
  let at = 2;
  let size: Size | null = null;
  let scanned = false;
  while (at < b.length && b[at] === 0xff) {
    while (at < b.length && b[at] === 0xff) at++; // fill bytes
    if (at >= b.length) return null;
    const marker = b[at++];
    if (marker === 0xd9) return scanned ? size : null;
    // No marker without a length belongs between segments.
    if (marker <= 0x01 || (marker >= 0xd0 && marker <= 0xd8)) return null;
    if (b.length - at < 2) return null;
    const length = u16(b, at);
    if (length < 2 || length > b.length - at) return null;
    // C0 to CF are frame headers, except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (marker > 0xc2 || size || length < 8 || b[at + 2] !== 8) return null;
      size = { h: u16(b, at + 3), w: u16(b, at + 5) };
    }
    if (marker === 0xda && !size) return null;
    at += length;
    if (marker !== 0xda) continue;
    scanned = true;
    // Scan data has no length. FF 00, the restart markers and repeated FF are
    // part of it; any other marker ends it.
    while (at < b.length) {
      if (b[at] !== 0xff) {
        at++;
        continue;
      }
      if (at + 1 >= b.length) return null;
      const next = b[at + 1];
      if (next === 0xff) at++;
      else if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) at += 2;
      else break;
    }
  }
  return null;
}

/** The type to store for these bytes, or why they are refused. Never throws. */
export function checkLogo(
  bytes: Uint8Array,
): { type: "image/png" | "image/jpeg" } | { error: "invalid_image" | "invalid_dimensions" } {
  const png = PNG_SIGNATURE.every((value, i) => bytes[i] === value);
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
  const size = png ? walkPng(bytes) : jpeg ? walkJpeg(bytes) : null;
  if (!size || size.w === 0 || size.h === 0) return { error: "invalid_image" };
  if (size.w > LOGO_MAX_SIDE || size.h > LOGO_MAX_SIDE) return { error: "invalid_dimensions" };
  return { type: png ? "image/png" : "image/jpeg" };
}

/**
 * The request's body, or null when it is over `max` bytes. A declared length
 * over the cap is refused unread; otherwise the bytes are counted and the
 * reader is cancelled once they pass it.
 */
export async function readCapped(request: Request, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get("content-length")) > max) return null;
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      // Not awaited: a slow cancel must not hold the refusal back.
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}
