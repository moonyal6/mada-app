/**
 * The checks on a clinic logo (#268), and the copy of it that is served without
 * its metadata (#269). Only a file's structure is read: pixels aren't decoded
 * and CRCs aren't checked. No imports, so the settings card can take the cap
 * from here.
 */

export const LOGO_MAX_BYTES = 1_048_576;
export const LOGO_MAX_SIDE = 4096;

type Size = { w: number; h: number };

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const u16 = (b: Uint8Array, at: number) => (b[at] << 8) | b[at + 1];
const u32 = (b: Uint8Array, at: number) => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;

/**
 * IHDR first, at least one IDAT, then IEND. Bytes after IEND are ignored.
 * `on` is given each whole chunk, from its length to its CRC.
 */
function walkPng(b: Uint8Array, on?: (type: string, from: number, to: number) => void): Size | null {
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
    }
    on?.(type, at, at + 12 + length);
    if (type === "IEND") return data ? size : null;
    at += 12 + length;
  }
  return null;
}

/**
 * One 8-bit SOF0, SOF1 or SOF2 before the first SOS, then an EOI. Segments are
 * skipped by their length, so a thumbnail inside an APP segment is never read.
 * `on` is given each segment (from its length on), each run of scan data (a
 * null marker) and the EOI.
 */
function walkJpeg(b: Uint8Array, on?: (marker: number | null, from: number, to: number) => void): Size | null {
  let at = 2;
  let size: Size | null = null;
  let scanned = false;
  while (at < b.length && b[at] === 0xff) {
    while (at < b.length && b[at] === 0xff) at++; // fill bytes
    if (at >= b.length) return null;
    const marker = b[at++];
    if (marker === 0xd9) {
      on?.(marker, at, at);
      return scanned ? size : null;
    }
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
    on?.(marker, at, at + length);
    at += length;
    if (marker !== 0xda) continue;
    scanned = true;
    const data = at;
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
    on?.(null, data, at);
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

/** The PNG chunks that are served; eXIf is rebuilt and every other one dropped. */
const PNG_KEEP = new Set("IHDR PLTE IDAT IEND tRNS gAMA cHRM sRGB iCCP sBIT bKGD pHYs cICP".split(" "));

const startsWith = (b: Uint8Array, text: string) => [...text].every((c, i) => b[i] === c.charCodeAt(0));

/** The orientation (1 to 8) in IFD0 of a TIFF block, or 0 when there is none to trust. */
function orientation(t: Uint8Array): number {
  if (t.length < 8) return 0;
  const le = startsWith(t, "II");
  if (!le && !startsWith(t, "MM")) return 0;
  const r16 = (at: number) => (le ? t[at] | (t[at + 1] << 8) : u16(t, at));
  const r32 = (at: number) => (le ? (r16(at) | (r16(at + 2) << 16)) >>> 0 : u32(t, at));
  if (r16(2) !== 42) return 0;
  const ifd = r32(4);
  if (ifd < 8 || ifd > t.length - 2) return 0;
  const end = ifd + 2 + r16(ifd) * 12;
  if (end > t.length) return 0;
  for (let entry = ifd + 2; entry < end; entry += 12) {
    if (r16(entry) !== 0x0112) continue;
    const value = r16(entry + 8);
    // One SHORT.
    return r16(entry + 2) === 3 && r32(entry + 4) === 1 && value >= 1 && value <= 8 ? value : 0;
  }
  return 0;
}

function crc32(b: ArrayLike<number>): number {
  let c = 0xffffffff;
  for (let at = 0; at < b.length; at++) {
    c ^= b[at];
    for (let i = 0; i < 8; i++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

const be32 = (n: number) => [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];

/** A big-endian TIFF block whose IFD0 holds the orientation alone. */
const orientationTiff = (value: number) => [
  0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0x00, 0x03, 0, 0, 0, 1, 0x00, value, 0, 0, 0, 0, 0, 0,
];

/**
 * The file without its metadata, or null when its structure can't be walked.
 * Pixels aren't re-encoded. Of EXIF only a turning orientation survives, from
 * the first block that states a valid one. Never throws.
 */
export function stripLogoMetadata(bytes: Uint8Array): Uint8Array<ArrayBuffer> | null {
  const parts: ArrayLike<number>[] = [];
  let decided = false;
  // `wrap` puts the rebuilt block back where the original was.
  const exif = (tiff: Uint8Array, wrap: (block: number[]) => number[]) => {
    const value = orientation(tiff);
    if (decided || !value) return;
    decided = true;
    if (value > 1) parts.push(wrap(orientationTiff(value)));
  };

  let size: Size | null = null;
  if (PNG_SIGNATURE.every((value, i) => bytes[i] === value)) {
    parts.push(PNG_SIGNATURE);
    size = walkPng(bytes, (type, from, to) => {
      if (type === "eXIf") {
        exif(bytes.subarray(from + 8, to - 4), (block) => {
          const chunk = [..."eXIf"].map((c) => c.charCodeAt(0)).concat(block);
          return [...be32(block.length), ...chunk, ...be32(crc32(chunk))];
        });
      } else if (PNG_KEEP.has(type)) {
        parts.push(bytes.subarray(from, to));
      }
    });
  } else if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    parts.push([0xff, 0xd8]);
    size = walkJpeg(bytes, (marker, from, to) => {
      if (marker === null) {
        parts.push(bytes.subarray(from, to));
        return;
      }
      if (marker === 0xd9) {
        parts.push([0xff, 0xd9]);
        return;
      }
      const payload = bytes.subarray(from + 2, to);
      const app = marker >= 0xe0 && marker <= 0xef;
      if (marker === 0xe1 && startsWith(payload, "Exif\0\0")) {
        exif(payload.subarray(6), (block) => [0xff, 0xe1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0, 0, ...block]);
      } else if (marker === 0xe0 && startsWith(payload, "JFIF\0") && payload.length >= 14) {
        // Cut to the header, with a 0 by 0 thumbnail.
        parts.push([0xff, 0xe0, 0x00, 0x10], payload.subarray(0, 12), [0, 0]);
      } else if (
        (marker === 0xe2 && startsWith(payload, "ICC_PROFILE\0")) ||
        (marker === 0xee && startsWith(payload, "Adobe")) ||
        (!app && marker !== 0xfe)
      ) {
        parts.push([0xff, marker], bytes.subarray(from, to));
      }
    });
  }
  if (!size) return null;

  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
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
