import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { EOI, PNG_SIGNATURE, SOI, ascii, concat, ihdr, pngChunk, pngPixels, segment, sofSegment, sosSegment, u32, type Bytes } from "./logo-images";

// T1–T4 of #269 (Show the clinic's identity on patient handouts), written
// before the implementation, in a separate session, from the approved spec
// (v2). PR 269-0 ships them with no app code, so all four are red on main by
// design, until 269a merges: lib/clinicLogo.ts has no stripLogoMetadata. No
// database and no server.
//
// The module is imported by a computed path, so `tsc` doesn't resolve it and
// typecheck stays green on main.
//
// Every byte that must not be served carries the text "SNTL", which nothing
// kept does, so a leak of even part of a segment is seen.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MODULE = path.join(ROOT, "lib", "clinicLogo.ts");

type Checked = { type: "image/png" | "image/jpeg" } | { error: "invalid_image" | "invalid_dimensions" };
type Mod = {
  checkLogo: (bytes: Uint8Array) => Checked;
  stripLogoMetadata: (bytes: Uint8Array) => Uint8Array<ArrayBuffer> | null;
};

async function load(): Promise<Mod> {
  const mod = (await import(/* @vite-ignore */ MODULE)) as Mod;
  expect(typeof mod.stripLogoMetadata, "stripLogoMetadata in lib/clinicLogo.ts").toBe("function");
  return mod;
}

const SENTINEL = "SNTL";

const hex = (bytes: Uint8Array | null) => (bytes === null ? null : Buffer.from(bytes).toString("hex"));
const leaks = (bytes: Uint8Array) => Buffer.from(bytes).includes(SENTINEL);

/* ─── TIFF and EXIF ────────────────────────────────────────────────────── */

type Order = "II" | "MM";

const n16 = (order: Order, n: number) => (order === "MM" ? [(n >>> 8) & 0xff, n & 0xff] : [n & 0xff, (n >>> 8) & 0xff]);
const n32 = (order: Order, n: number) => (order === "MM" ? [...u32(n)] : [...u32(n)].reverse());

/** One IFD entry: tag, type, count and the four value bytes. */
type Entry = [tag: number, type: number, count: number, value: number[]];

const SHORT = 3;
const LONG = 4;
const ASCII = 2;
const ORIENTATION = 0x0112;

/** A SHORT value: two bytes in the block's order, then two zeros. */
const short = (order: Order, n: number) => [...n16(order, n), 0, 0];
const orientation = (order: Order, n: number): Entry => [ORIENTATION, SHORT, 1, short(order, n)];

const ifd = (order: Order, entries: Entry[], next = 0): number[] => [
  ...n16(order, entries.length),
  ...entries.flatMap(([tag, type, count, value]) => [...n16(order, tag), ...n16(order, type), ...n32(order, count), ...value]),
  ...n32(order, next),
];

/** The eight header bytes: the byte order, 42 and where IFD0 starts. */
const header = (order: Order, ifd0 = 8, mark: string = order): number[] => [...ascii(mark), ...n16(order, 42), ...n32(order, ifd0)];

const GPS_TEXT = "SNTL-gps-24.7136N-46.6753E";
const MAKE_TEXT = "SNTL-make";

/**
 * A camera-like TIFF block: IFD0 holds a make, the orientation (when given) and
 * a pointer to a GPS IFD, and the two texts lie after the IFDs.
 */
function cameraTiff(order: Order, value: number | null): Bytes {
  const count = value === null ? 2 : 3;
  const gpsAt = 8 + 2 + count * 12 + 4;
  const textAt = gpsAt + 2 + 12 + 4;
  const make: Entry = [0x010f, ASCII, MAKE_TEXT.length, n32(order, textAt + GPS_TEXT.length)];
  const gps: Entry = [0x8825, LONG, 1, n32(order, gpsAt)];
  const entries = value === null ? [make, gps] : [make, orientation(order, value), gps];
  return concat(
    header(order),
    ifd(order, entries),
    ifd(order, [[0x001b, ASCII, GPS_TEXT.length, n32(order, textAt)]]),
    ascii(GPS_TEXT),
    ascii(MAKE_TEXT),
  );
}

/** D5's block: big-endian, IFD0 with the orientation alone. */
const minimalTiff = (value: number): Bytes =>
  concat([0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0x00, 0x03, 0, 0, 0, 1, 0x00, value, 0, 0, 0, 0, 0, 0]);

const exifApp1 = (tiff: ArrayLike<number>): Bytes => segment(0xe1, concat(ascii("Exif\0\0"), tiff));

/* ─── JPEG ─────────────────────────────────────────────────────────────── */

/** A JFIF APP0 of 14 payload bytes with a thumbnail of `w` by `h`, then `extra` (the thumbnail's pixels). */
const jfif = (w = 0, h = 0, extra: ArrayLike<number> = []) =>
  segment(0xe0, concat(ascii("JFIF\0"), [1, 1, 0, 0, 1, 0, 1, w, h], extra));

const DQT = segment(0xdb, [0, ...Array<number>(64).fill(1)]);
const DHT_DC = segment(0xc4, [0x00, 1, ...Array<number>(15).fill(0), 0]);
const DHT_AC = segment(0xc4, [0x10, 1, ...Array<number>(15).fill(0), 0]);
const SOF0 = sofSegment(0xc0, 40, 20);
const SOF2 = sofSegment(0xc2, 40, 20);
const SOS = sosSegment(3);
/** Scan bytes; only the structure is read. */
const SCAN = concat([0x12, 0x34, 0x00, 0x56]);

/** A small JPEG with `metadata` between the quantisation table and the Huffman tables. */
const jpegWith = (...metadata: Bytes[]): Bytes => concat(SOI, jfif(), DQT, ...metadata, DHT_DC, DHT_AC, SOF0, SOS, SCAN, EOI);

/* ─── PNG ──────────────────────────────────────────────────────────────── */

const IHDR = ihdr(40, 20);
const PHYS = pngChunk("pHYs", [...u32(2835), ...u32(2835), 1]);
const IDAT = pngChunk("IDAT", pngPixels(40, 20, 7));
const IEND = pngChunk("IEND");

/** A small PNG with `metadata` between pHYs and IDAT. */
const pngWith = (...metadata: Bytes[]): Bytes => concat(PNG_SIGNATURE, IHDR, PHYS, ...metadata, IDAT, IEND);

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("#269 the logo is served without its metadata (269-0)", () => {
  it("T1: a JPEG loses EXIF, XMP, MPF, APP13, COM, JFXX, a thumbnail, a short JFIF and a second image, and keeps every other byte", async () => {
    // Mistake caught: leaking metadata, or damaging the picture.
    const { stripLogoMetadata, checkLogo } = await load();

    const icc = segment(0xe2, concat(ascii("ICC_PROFILE\0"), [1, 1], ascii("profile bytes")));
    const adobe = segment(0xee, concat(ascii("Adobe"), [0, 100, 0, 0, 0, 0, 1]));
    const restartInterval = segment(0xdd, [0, 1]);
    // FF 00 and restart markers are scan data.
    const firstScan = concat([0x11, 0xff, 0x00, 0x22, 0xff, 0xd0, 0x33, 0xff, 0x00, 0xff, 0xd1, 0x44]);
    const secondScan = concat([0x55, 0xff, 0x00, 0xff, 0xd7, 0x66]);
    const com = (text: string) => segment(0xfe, ascii(text));
    const second = concat(SOI, exifApp1(cameraTiff("MM", null)), DQT, SOF0, SOS, ascii("SNTL-second-image"), EOI);

    const input = concat(
      SOI,
      jfif(2, 2, ascii("SNTL-thumb12")),
      segment(0xe0, concat(ascii("JFIF\0"), ascii("SNTL-jf!"))), // 13 payload bytes
      segment(0xe0, concat(ascii("JFXX\0"), [0x13], ascii("SNTL-jfxx"))),
      exifApp1(cameraTiff("II", null)),
      segment(0xe1, ascii("http://ns.adobe.com/xap/1.0/\0SNTL-xmp")),
      segment(0xe2, ascii("MPF\0SNTL-mpf")),
      icc,
      segment(0xed, ascii("Photoshop 3.0\0SNTL-app13")),
      adobe,
      com("SNTL-comment"),
      DQT,
      DHT_DC,
      restartInterval,
      SOF2,
      SOS,
      firstScan,
      segment(0xe1, ascii("http://ns.adobe.com/xap/1.0/\0SNTL-between-scans")),
      com("SNTL-comment-between-scans"),
      DHT_AC,
      SOS,
      secondScan,
      EOI,
      second,
    );
    const want = concat(SOI, jfif(), icc, adobe, DQT, DHT_DC, restartInterval, SOF2, SOS, firstScan, DHT_AC, SOS, secondScan, EOI);
    expect(checkLogo(input), "the input is a file the app accepts").toEqual({ type: "image/jpeg" });

    const out = stripLogoMetadata(input);
    expect(out, "a file the app accepts is walked").not.toBeNull();
    expect(leaks(out!), "a sentinel is left").toBe(false);
    expect(hex(out), "the bytes served").toBe(hex(want));
    expect(checkLogo(out!)).toEqual({ type: "image/jpeg" });
  });

  it("T2: orientations 2 to 8 of II and MM EXIF are all that survive, as D5's block in the original place; value 1 gives none", async () => {
    // Mistake caught: a sideways logo, or GPS carried along with the orientation.
    const { stripLogoMetadata } = await load();

    const seen: Record<string, string | null> = {};
    const want: Record<string, string | null> = {};
    for (const order of ["II", "MM"] as const) {
      for (let value = 1; value <= 8; value++) {
        const tiff = cameraTiff(order, value);
        const label = `${order} orientation ${value}`;
        seen[`JPEG ${label}`] = hex(stripLogoMetadata(jpegWith(exifApp1(tiff))));
        want[`JPEG ${label}`] = hex(value === 1 ? jpegWith() : jpegWith(exifApp1(minimalTiff(value))));
        seen[`PNG ${label}`] = hex(stripLogoMetadata(pngWith(pngChunk("eXIf", tiff))));
        want[`PNG ${label}`] = hex(value === 1 ? pngWith() : pngWith(pngChunk("eXIf", minimalTiff(value))));
      }
    }
    expect(seen).toEqual(want);
  });

  it("T3: malformed EXIF emits nothing and never throws, and every cut-off prefix gives null or a file without sentinels", async () => {
    // Mistake caught: a crash, or failing open by returning the input.
    const { stripLogoMetadata } = await load();

    const gps = ascii(GPS_TEXT);
    const good = (order: Order, entry: Entry) => concat(header(order), ifd(order, [entry]), gps);
    const malformed: [string, Bytes][] = [
      ["an empty block", concat([])],
      ["only the byte order", ascii("MM")],
      ["byte order XX", concat(header("MM", 8, "XX"), ifd("MM", [orientation("MM", 6)]), gps)],
      ["byte order IM", concat(header("II", 8, "IM"), ifd("II", [orientation("II", 6)]), gps)],
      ["IFD0 offset past the end", concat(header("MM", 4000), ifd("MM", [orientation("MM", 6)]), gps)],
      ["IFD0 offset 0xFFFFFFFF", concat(header("II", 0xffffffff), ifd("II", [orientation("II", 6)]), gps)],
      ["entry count past the end", concat(header("MM"), [0xff, 0xff], [0x01, 0x0f, 0, 2, 0, 0, 0, 4], ascii("SNTL"))],
      ["cut off before the entry count", concat(header("MM"))],
      ["cut off inside the entry", concat(header("MM"), ifd("MM", [orientation("MM", 6)]).slice(0, 9))],
      ["type LONG", good("MM", [ORIENTATION, LONG, 1, n32("MM", 6)])],
      ["type ASCII", good("II", [ORIENTATION, ASCII, 1, [6, 0, 0, 0]])],
      ["value count 2", good("MM", [ORIENTATION, SHORT, 2, [0, 6, 0, 6]])],
      ["value count 0", good("II", [ORIENTATION, SHORT, 0, short("II", 6)])],
      ["value 0", good("MM", orientation("MM", 0))],
      ["value 9", good("II", orientation("II", 9))],
      ["value 262 (low byte 6)", good("MM", orientation("MM", 262))],
      [
        "orientation in IFD1 only",
        concat(header("MM"), ifd("MM", [[0x010f, ASCII, 4, [...ascii("abc"), 0]]], 26), ifd("MM", [orientation("MM", 6)]), gps),
      ],
    ];

    const seen: Record<string, string | null> = {};
    const want: Record<string, string | null> = {};
    for (const [label, tiff] of malformed) {
      for (const [kind, input, stripped] of [
        ["JPEG", jpegWith(exifApp1(tiff)), jpegWith()],
        ["PNG", pngWith(pngChunk("eXIf", tiff)), pngWith()],
      ] as const) {
        try {
          seen[`${kind}, ${label}`] = hex(stripLogoMetadata(input));
        } catch (e) {
          seen[`${kind}, ${label}`] = `threw ${(e as Error).message}`;
        }
        want[`${kind}, ${label}`] = hex(stripped);
      }
    }
    expect(seen).toEqual(want);

    const jpegFile = concat(
      SOI,
      jfif(2, 2, ascii("SNTL-thumb12")),
      exifApp1(cameraTiff("II", 6)),
      segment(0xfe, ascii("SNTL-comment")),
      DQT,
      DHT_DC,
      DHT_AC,
      SOF0,
      SOS,
      SCAN,
      EOI,
      ascii("SNTL-trailing"),
    );
    const pngFile = concat(
      pngWith(pngChunk("eXIf", cameraTiff("MM", 6)), pngChunk("tEXt", ascii("Comment\0SNTL-text"))),
      ascii("SNTL-trailing"),
    );
    const wrong: string[] = [];
    for (const [kind, file] of [
      ["JPEG", jpegFile],
      ["PNG", pngFile],
    ] as const) {
      // The control: the whole file is walked.
      if (!stripLogoMetadata(file)) wrong.push(`${kind}, whole: null`);
      for (let length = 0; length <= file.length; length++) {
        try {
          const out = stripLogoMetadata(file.slice(0, length));
          if (out !== null && leaks(out)) wrong.push(`${kind}, first ${length} bytes: a sentinel is left`);
        } catch (e) {
          wrong.push(`${kind}, first ${length} bytes: threw ${(e as Error).message}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it("T4: a PNG loses eXIf, text, time, unknown and APNG chunks and trailing bytes, keeps the listed chunks byte for byte, and a plain one is unchanged", async () => {
    // Mistake caught: too little or too much dropped.
    const { stripLogoMetadata, checkLogo } = await load();

    const plte = pngChunk("PLTE", [1, 2, 3]);
    const trns = pngChunk("tRNS", [0, 1, 0, 2, 0, 3]);
    const gama = pngChunk("gAMA", u32(45455));
    const chrm = pngChunk("cHRM", Array<number>(32).fill(4));
    const srgb = pngChunk("sRGB", [0]);
    const iccp = pngChunk("iCCP", ascii("profile\0\0bytes"));
    const sbit = pngChunk("sBIT", [8, 8, 8]);
    const bkgd = pngChunk("bKGD", [0, 1, 0, 2, 0, 3]);
    const cicp = pngChunk("cICP", [1, 13, 0, 1]);
    const moreData = pngChunk("IDAT", [1, 2, 3, 4]);
    const text = (type: string) => pngChunk(type, ascii(`Comment\0SNTL-${type}`));

    const input = concat(
      PNG_SIGNATURE,
      IHDR,
      cicp,
      iccp,
      srgb,
      sbit,
      gama,
      chrm,
      pngChunk("eXIf", cameraTiff("MM", null)),
      text("tEXt"),
      pngChunk("acTL", ascii("SNTL-act")),
      plte,
      trns,
      bkgd,
      PHYS,
      text("zTXt"),
      pngChunk("fcTL", ascii("SNTL-fctl")),
      IDAT,
      moreData,
      pngChunk("fdAT", ascii("SNTL-fdat")),
      text("iTXt"),
      pngChunk("tIME", ascii("SNTLtim")),
      text("prVt"),
      IEND,
      ascii("SNTL-trailing"),
    );
    const want = concat(PNG_SIGNATURE, IHDR, cicp, iccp, srgb, sbit, gama, chrm, plte, trns, bkgd, PHYS, IDAT, moreData, IEND);
    expect(checkLogo(input), "the input is a file the app accepts").toEqual({ type: "image/png" });

    const out = stripLogoMetadata(input);
    expect(out, "a file the app accepts is walked").not.toBeNull();
    expect(leaks(out!), "a sentinel is left").toBe(false);
    expect(hex(out), "the bytes served").toBe(hex(want));
    expect(checkLogo(out!)).toEqual({ type: "image/png" });

    const plain = concat(PNG_SIGNATURE, IHDR, IDAT, IEND);
    expect(hex(stripLogoMetadata(plain)), "a plain PNG").toBe(hex(plain));
  });
});
