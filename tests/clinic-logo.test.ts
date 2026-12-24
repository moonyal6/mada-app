import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  EOI,
  JPEG_TABLES,
  PNG_SIGNATURE,
  SOI,
  ascii,
  concat,
  ihdr,
  jpeg,
  png,
  pngChunk,
  pngPixels,
  segment,
  sofSegment,
  sosSegment,
  u32,
  type Bytes,
} from "./logo-images";

// T1–T4 of #268 (Clinic logo in settings), written before the implementation,
// in a separate session, from the approved spec (v2). PR 268-0 ships them with
// no app code, so all four are red on main by design, until 268a merges:
// lib/clinicLogo.ts doesn't exist, so its dynamic import rejects. No database
// and no server.
//
// The module is imported by a computed path, so `tsc` doesn't resolve it and
// typecheck stays green on main.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MODULE = path.join(ROOT, "lib", "clinicLogo.ts");

type Checked = { type: "image/png" | "image/jpeg" } | { error: "invalid_image" | "invalid_dimensions" };
type Mod = {
  checkLogo: (bytes: Uint8Array) => Checked;
  readCapped: (request: Request, max: number) => Promise<Uint8Array<ArrayBuffer> | null>;
};

const load = async () => (await import(/* @vite-ignore */ MODULE)) as Mod;

const CAP = 1_048_576;
const PNG: Checked = { type: "image/png" };
const JPEG: Checked = { type: "image/jpeg" };
const BAD: Checked = { error: "invalid_image" };
const TOO_BIG: Checked = { error: "invalid_dimensions" };

/** Checks every case and compares them together, so a failure names each wrong one. */
function expectAll(check: Mod["checkLogo"], cases: [string, Bytes, Checked][]): void {
  const seen: Record<string, unknown> = {};
  const want: Record<string, unknown> = {};
  for (const [label, bytes, expected] of cases) {
    seen[label] = check(bytes);
    want[label] = expected;
  }
  expect(seen).toEqual(want);
}

/* ─── The files ────────────────────────────────────────────────────────── */

const IEND = pngChunk("IEND");
const PIXELS = pngPixels(2, 2, 7);
const IDAT = pngChunk("IDAT", PIXELS);
const pngOf = (...chunks: Bytes[]) => concat(PNG_SIGNATURE, ...chunks);

/** gAMA, iCCP, PLTE and tEXt chunks, two IDATs and a chunk after them. */
const EXTRA_CHUNKS_PNG = pngOf(
  ihdr(2, 2),
  pngChunk("gAMA", u32(45455)),
  pngChunk("iCCP", concat(ascii("icc"), [0, 0], PIXELS)),
  pngChunk("PLTE", [0, 0, 0, 255, 255, 255]),
  pngChunk("tEXt", concat(ascii("Comment"), [0], ascii("logo"))),
  pngChunk("IDAT", PIXELS.subarray(0, 5)),
  pngChunk("IDAT", PIXELS.subarray(5)),
  pngChunk("tIME", [7, 234, 12, 24, 9, 0, 0]),
  IEND,
);

const DATA = concat([0x2a, 0x15, 0x3f]);

/** A small JPEG around `parts`: SOI, the parts, EOI. */
const jpegOf = (...parts: Bytes[]) => concat(SOI, ...parts, EOI);
const SOF = sofSegment(0xc0, 16, 16);
const SOS = sosSegment();

/**
 * Restart markers, stuffed bytes and repeated FF inside the scan. The bytes
 * after each restart marker read as a length far past the end of the file.
 */
const RESTART_JPEG = jpegOf(
  JPEG_TABLES,
  SOF,
  segment(0xdd, [0, 1]),
  SOS,
  concat([0x12, 0xff, 0x00, 0x34], ...[0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7].map((m) => concat([0xff, m, 0x7f, 0x7f])), [
    0xff, 0xff, 0xd0, 0x7f, 0x7f, 0xff, 0x00,
  ]),
);

/** A progressive file: three scans, and a DHT between them whose payload holds FF D9. */
const PROGRESSIVE_JPEG = jpegOf(
  JPEG_TABLES,
  sofSegment(0xc2, 16, 16),
  SOS,
  DATA,
  segment(0xc4, [0x01, 0xff, 0xd9, 0x00]),
  SOS,
  DATA,
  segment(0xc4, [0x11, 0xff, 0xd9, 0x00]),
  SOS,
  DATA,
);

/** An EXIF APP1 holding a whole thumbnail JPEG, whose own SOF says 5000x5000. */
const EXIF_JPEG = jpegOf(
  segment(0xe1, concat(ascii("Exif"), [0, 0], jpegOf(sofSegment(0xc0, 5000, 5000), SOS, DATA))),
  JPEG_TABLES,
  SOF,
  SOS,
  DATA,
);

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("#268 the clinic logo's file checks and body cap (268-0)", () => {
  it("T1: ordinary and unusual PNG and JPEG files are accepted with the right type", async () => {
    const { checkLogo } = await load();
    expectAll(checkLogo, [
      ["PNG 1x1", png(1, 1), PNG],
      ["PNG 4096x4096", png(4096, 4096), PNG],
      ["PNG with extra chunks and two IDATs", EXTRA_CHUNKS_PNG, PNG],
      ["PNG with trailing bytes", concat(png(3, 3), ascii("after the end")), PNG],
      ["JPEG SOF0", jpeg(16, 16), JPEG],
      ["JPEG SOF1", jpeg(16, 16, 1, { sof: 0xc1 }), JPEG],
      ["JPEG SOF2", jpegOf(JPEG_TABLES, sofSegment(0xc2, 16, 16), SOS, DATA), JPEG],
      ["JPEG 4096x4096", jpeg(4096, 4096), JPEG],
      ["JPEG with fill bytes before a marker", jpegOf(concat([0xff, 0xff, 0xff]), JPEG_TABLES, concat([0xff]), SOF, SOS, DATA), JPEG],
      ["JPEG with trailing bytes", concat(jpeg(16, 16), ascii("after the end")), JPEG],
      ["JPEG with restart markers and stuffed bytes in the scan", RESTART_JPEG, JPEG],
      ["progressive JPEG with three scans", PROGRESSIVE_JPEG, JPEG],
      ["JPEG with an EXIF thumbnail", EXIF_JPEG, JPEG],
      ["JPEG with 1 component", jpeg(16, 16, 1, { components: 1 }), JPEG],
      ["JPEG with 4 components", jpeg(16, 16, 1, { components: 4 }), JPEG],
    ]);
  });

  it("T2: other formats, broken PNG and JPEG structures and every cut-off prefix are invalid_image", async () => {
    const { checkLogo } = await load();
    expectAll(checkLogo, [
      ["empty", new Uint8Array(0), BAD],
      ["text", ascii("just a text file"), BAD],
      ["HTML", ascii("<!doctype html><html><body><script>alert(1)</script></body></html>"), BAD],
      ["SVG", ascii('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>'), BAD],
      ["GIF", concat(ascii("GIF89a"), [1, 0, 1, 0, 0x80, 0, 0, 0, 0, 0, 255, 255, 255, 0x3b]), BAD],
      ["WebP", concat(ascii("RIFF"), [26, 0, 0, 0], ascii("WEBPVP8 "), new Uint8Array(14)), BAD],
      ["HEIC", concat([0, 0, 0, 24], ascii("ftypheic"), [0, 0, 0, 0], ascii("mif1heic")), BAD],

      ["PNG signature only", PNG_SIGNATURE, BAD],
      ["PNG with IHDR not first", pngOf(pngChunk("gAMA", u32(45455)), ihdr(2, 2), IDAT, IEND), BAD],
      ["PNG with a 12-byte IHDR", pngOf(pngChunk("IHDR", [...u32(2), ...u32(2), 8, 2, 0, 0]), IDAT, IEND), BAD],
      ["PNG with a 14-byte IHDR", pngOf(pngChunk("IHDR", [...u32(2), ...u32(2), 8, 2, 0, 0, 0, 0]), IDAT, IEND), BAD],
      ["PNG without IDAT", pngOf(ihdr(2, 2), IEND), BAD],
      ["PNG without IEND", pngOf(ihdr(2, 2), IDAT), BAD],
      ["PNG with a chunk length of 0xffffffff", pngOf(ihdr(2, 2), concat(u32(0xffffffff), IDAT.subarray(4)), IEND), BAD],
      ["PNG of zero width", pngOf(ihdr(0, 2), IDAT, IEND), BAD],

      ["JPEG without SOF", jpegOf(JPEG_TABLES, SOS, DATA), BAD],
      ["JPEG with SOS before SOF", jpegOf(JPEG_TABLES, SOS, DATA, SOF), BAD],
      ["JPEG with SOF3", jpegOf(JPEG_TABLES, sofSegment(0xc3, 16, 16), SOS, DATA), BAD],
      ["JPEG with two SOFs", jpegOf(JPEG_TABLES, SOF, SOF, SOS, DATA), BAD],
      ["12-bit JPEG", jpegOf(JPEG_TABLES, sofSegment(0xc1, 16, 16, 3, 12), SOS, DATA), BAD],
      ["JPEG with a segment length of 0", jpegOf(concat([0xff, 0xe0, 0, 0]), JPEG_TABLES, SOF, SOS, DATA), BAD],
      ["JPEG of zero height", jpegOf(JPEG_TABLES, sofSegment(0xc0, 16, 0), SOS, DATA), BAD],
      ["JPEG with an EOI only inside an APP segment", concat(SOI, JPEG_TABLES, SOF, SOS, DATA, segment(0xe1, EOI)), BAD],
    ]);

    for (const [label, whole, type] of [
      ["the extra-chunks PNG", EXTRA_CHUNKS_PNG, PNG],
      ["the three-scan JPEG", PROGRESSIVE_JPEG, JPEG],
    ] as const) {
      expect(checkLogo(whole), `control: ${label}, whole`).toEqual(type);
      const wrong: string[] = [];
      for (let length = 0; length < whole.length; length++) {
        let got: unknown;
        try {
          got = checkLogo(whole.slice(0, length));
        } catch (e) {
          got = `threw ${String(e)}`;
        }
        const text = JSON.stringify(got);
        if (text !== JSON.stringify(BAD)) wrong.push(`${length} bytes: ${text}`);
      }
      expect(wrong, `prefixes of ${label} that weren't refused`).toEqual([]);
    }
  });

  it("T3: a side over 4096 is invalid_dimensions", async () => {
    const { checkLogo } = await load();
    expectAll(checkLogo, [
      ["PNG 4097x1", png(4097, 1), TOO_BIG],
      ["PNG 1x4097", png(1, 4097), TOO_BIG],
      ["JPEG 4097x1", jpeg(4097, 1), TOO_BIG],
      ["JPEG 1x4097", jpeg(1, 4097), TOO_BIG],
      ["PNG 0xffffffff wide", pngOf(ihdr(0xffffffff, 1), IDAT, IEND), TOO_BIG],
    ]);
  });

  it("T4: readCapped gives the bytes up to the cap and null past it, stops reading, and refuses a declared length over the cap without reading", async () => {
    const { readCapped } = await load();
    const CHUNK = 64 * 1024;

    /** A PUT whose body is a stream that pulls only when it is read. */
    const streamed = (source: UnderlyingDefaultSource<Uint8Array>, headers: Record<string, string> = {}) =>
      new Request("http://localhost/api/clinic/logo", {
        method: "PUT",
        headers,
        body: new ReadableStream<Uint8Array>(source, { highWaterMark: 0 }),
        duplex: "half",
      } as RequestInit & { duplex: "half" });

    /** A stream of `bytes` in 64 KiB chunks. */
    const chunked = (bytes: Bytes) => {
      let at = 0;
      return streamed({
        pull(controller) {
          if (at >= bytes.length) return controller.close();
          controller.enqueue(bytes.slice(at, at + CHUNK));
          at += CHUNK;
        },
      });
    };

    const exact = new Uint8Array(CAP);
    for (let i = 0; i < CAP; i++) exact[i] = i % 251;
    const read = await readCapped(chunked(exact), CAP);
    expect({ length: read?.length, same: read !== null && Buffer.from(read).equals(Buffer.from(exact)) }, "exactly the cap").toEqual({
      length: CAP,
      same: true,
    });
    expect(await readCapped(chunked(new Uint8Array(CAP + 1)), CAP), "the cap and one byte").toBeNull();

    for (const [label, headers] of [
      ["no Content-Length", {}],
      ["Content-Length 10", { "content-length": "10" }],
      ["Content-Length abc", { "content-length": "abc" }],
    ] as [string, Record<string, string>][]) {
      let chunks = 0;
      let cancelled = false;
      // Errors after 64 chunks, so a reader with no cap rejects instead of hanging.
      const request = streamed(
        {
          pull(controller) {
            if (chunks === 64) return controller.error(new Error("the whole stream was read"));
            chunks++;
            controller.enqueue(new Uint8Array(CHUNK));
          },
          cancel() {
            cancelled = true;
          },
        },
        headers,
      );
      expect({ result: await readCapped(request, CAP), cancelled }, label).toEqual({ result: null, cancelled: true });
    }

    let pulls = 0;
    const declared = streamed(
      {
        pull(controller) {
          pulls++;
          controller.enqueue(new Uint8Array(CHUNK));
          controller.close();
        },
      },
      { "content-length": String(CAP + 1) },
    );
    expect({ result: await readCapped(declared, CAP), pulls }, "a declared cap and one byte").toEqual({ result: null, pulls: 0 });

    const empty = await readCapped(new Request("http://localhost/api/clinic/logo", { method: "PUT" }), CAP);
    expect(empty, "no body").toBeInstanceOf(Uint8Array);
    expect(empty?.length, "no body").toBe(0);
  });
});
