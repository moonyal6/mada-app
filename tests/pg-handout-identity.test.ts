import { rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { chromium, type Browser, type BrowserContext, type Page, type Route } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PNG_SIGNATURE, SOI, ascii, concat, ihdr, jpeg, png, pngChunk, segment, u32, type Bytes } from "./logo-images";
import { SERVER_START_MS, createTestDb, makeDataDir, migrate, signIn, startServer, type Server, type TestDb } from "./pg/harness.mjs";

// T5–T14 of #269 (Show the clinic's identity on patient handouts), through
// `next start` and a real browser, written before the implementation, in a
// separate session, from the approved spec (v2). PR 269-0 ships them with no
// app code, so all ten are red on main by design, until 269a merges: there is
// no /api/handout/[token]/logo route, and neither the patient page nor the
// printed card shows the clinic.
//
// One database, one `next start` and one browser serve the whole file. The
// fixture: c1 (seeded) with a therapist and the seed's patient p1, and a
// second clinic, clinic_zz9, with its own therapist and patient; each clinic
// has one session with one exercise, on the handout step. Each test sets the
// clinic's name, phone, address and logo it needs.
//
// The browser (pg-signed-out-client's D10): playwright's bundled Chromium
// headless shell, else the installed Google Chrome, else the file fails. It is
// never skipped.

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const TIMEOUT = 120_000;

const C1 = "c1";
const C2 = "clinic_zz9";
const TOKEN: Record<string, string> = { [C1]: "tok_hi_one", [C2]: "tok_hi_two" };
const SESSION: Record<string, string> = { [C1]: "sHI1", [C2]: "sHI2" };

const NAME = { [C1]: "عيادة الندى للتأهيل", [C2]: "مركز السرو للعلاج" } as Record<string, string>;
const PHONE = { [C1]: "+966511111119", [C2]: "+966522222228" } as Record<string, string>;
const ADDRESS = { [C1]: "SNTL-address-one شارع سري", [C2]: "SNTL-address-two شارع سري" } as Record<string, string>;

// The spec's Arabic strings, byte for byte.
const TITLE = "نشرة البرنامج المنزلي";
const MADA = "مدى";
const BAD_LINK = "الرابط غير صحيح";
const PRINT = /طباعة/;

const CSP = "sandbox; default-src 'none'";
const NOT_FOUND = '{"error":"not_found"}';
const MODULE = path.join(fileURLToPath(new URL("..", import.meta.url)), "lib", "clinicLogo.ts");

let db: TestDb;
let server: Server;
let browser: Browser;
let dataDir: string;
const cookie: Record<string, { cookie: string; token: string }> = {};

/* ─── The files ────────────────────────────────────────────────────────── */

/** A PNG of this size whose pixels are all there, so a browser decodes it at any width. */
function realPng(width: number, height: number): Bytes {
  const rows = Buffer.alloc((1 + width * 3) * height, 0x66);
  for (let y = 0; y < height; y++) rows[y * (1 + width * 3)] = 0; // filter: none
  return concat(PNG_SIGNATURE, ihdr(width, height), pngChunk("IDAT", concat(deflateSync(rows))), pngChunk("IEND"));
}

/** Passes checkLogo, and no decoder reads it: a bit depth of 3 doesn't exist. */
const UNDECODABLE: Bytes = concat(
  PNG_SIGNATURE,
  pngChunk("IHDR", [...u32(40), ...u32(20), 3, 2, 0, 0, 0]),
  pngChunk("IDAT", ascii("not pixels")),
  pngChunk("IEND"),
);

const GPS = "SNTL-gps-24.7136N-46.6753E";

/** A big-endian EXIF APP1: the orientation (when given) and a pointer to a GPS IFD that holds GPS. */
function exif(orientation?: number): Bytes {
  const count = orientation === undefined ? 1 : 2;
  const gpsAt = 8 + 2 + count * 12 + 4;
  return segment(
    0xe1,
    concat(
      ascii("Exif\0\0"),
      ascii("MM"),
      [0, 42, ...u32(8), 0, count],
      orientation === undefined ? [] : [0x01, 0x12, 0, 3, ...u32(1), 0, orientation, 0, 0],
      [0x88, 0x25, 0, 4, ...u32(1), ...u32(gpsAt)],
      u32(0),
      [0, 1, 0x00, 0x1b, 0, 2, ...u32(GPS.length), ...u32(gpsAt + 18)],
      u32(0),
      ascii(GPS),
    ),
  );
}

/** `file` without its first copy of `part`. */
function without(file: Bytes, part: Bytes): Bytes {
  const at = Buffer.from(file).indexOf(Buffer.from(part));
  if (at < 0) throw new Error("the part isn't in the file");
  return concat(file.subarray(0, at), file.subarray(at + part.length));
}

/** A real JPEG with EXIF and GPS. */
const photo = (width: number, height: number, orientation?: number): Bytes =>
  concat(SOI, exif(orientation), jpeg(width, height, 5).subarray(2));

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/* ─── SQL ──────────────────────────────────────────────────────────────── */

type Logo = { type: "image/png" | "image/jpeg"; image: Bytes };
const asPng = (image: Bytes): Logo => ({ type: "image/png", image });
const asJpeg = (image: Bytes): Logo => ({ type: "image/jpeg", image });

/** As admin: the clinic's name, its phone and address (none when `profile` is false) and its logo (none when null). */
async function setClinic(
  id: string,
  { name = NAME[id], profile = true, logo = null }: { name?: string; profile?: boolean; logo?: Logo | null } = {},
): Promise<void> {
  await db.query(`UPDATE clinics SET name = $2 WHERE id = $1`, [id, name]);
  await db.query(`DELETE FROM clinic_profiles WHERE clinic_id = $1`, [id]);
  if (profile) {
    await db.query(`INSERT INTO clinic_profiles(clinic_id, phone, address) VALUES ($1, $2, $3)`, [id, PHONE[id], ADDRESS[id]]);
  }
  await db.query(`DELETE FROM clinic_logos WHERE clinic_id = $1`, [id]);
  if (logo) {
    await db.query(`INSERT INTO clinic_logos(clinic_id, content_type, image) VALUES ($1, $2, $3)`, [
      id,
      logo.type,
      Buffer.from(logo.image),
    ]);
  }
}

/** Every stored logo, as text. */
const logoRows = async () => (await db.query(`SELECT t::text AS r FROM clinic_logos t ORDER BY 1`)).map((r) => r.r as string);

/* ─── HTTP ─────────────────────────────────────────────────────────────── */

const logoPath = (token: string) => `/api/handout/${token}/logo`;

async function http(urlPath: string, { method = "GET", headers = {} as Record<string, string>, body = undefined as string | undefined } = {}) {
  const res = await fetch(server.base + urlPath, { method, headers, body, signal: AbortSignal.timeout(15_000) });
  return { status: res.status, headers: res.headers, bytes: new Uint8Array(await res.arrayBuffer()) };
}

const textOf = (a: { bytes: Uint8Array }) => Buffer.from(a.bytes).toString("utf8");

/** A page's HTML, or with `rsc` its RSC payload; both must answer 200 as what they claim to be. */
async function pageText(urlPath: string, { rsc = false, as = "" } = {}): Promise<string> {
  const headers: Record<string, string> = {};
  if (rsc) headers.RSC = "1";
  if (as) headers.cookie = as;
  const a = await http(urlPath, { headers });
  expect(
    { status: a.status, type: (a.headers.get("content-type") ?? "").split(";")[0] },
    `GET ${urlPath}${rsc ? " (RSC)" : ""}`,
  ).toEqual({ status: 200, type: rsc ? "text/x-component" : "text/html" });
  return textOf(a);
}

/* ─── The browser ──────────────────────────────────────────────────────── */

async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #269 test.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

/** Runs `fn` on a new page, signed in when `token` is given, and closes its context. */
async function withPage(fn: (page: Page, context: BrowserContext) => Promise<void>, { width = 1280, token = "" } = {}): Promise<void> {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  try {
    if (token) await context.addCookies([{ name: "mada_session", value: token, url: server.base }]);
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await fn(page, context);
  } finally {
    await context.close();
  }
}

const isLogo = (url: string) => /^\/api\/handout\/[^/]+\/logo$/.test(new URL(url).pathname);

/** Waits up to 8 s for the first element matching `selector`; never throws, the assertion reads the page after. */
async function waitFor(page: Page, selector: string): Promise<void> {
  await page.locator(selector).first().waitFor({ state: "attached", timeout: 8000 }).catch(() => {});
}

/** Waits up to 8 s for the image at `selector` to have finished loading or failing; never throws. */
async function settled(page: Page, selector: string): Promise<void> {
  await page
    .waitForFunction((sel) => document.querySelector<HTMLImageElement>(sel)?.complete === true, selector, { timeout: 8000, polling: 100 })
    .catch(() => {});
}

/** What the patient page's header shows and where. */
const header = (page: Page) =>
  page.evaluate(() => {
    const head = document.querySelector<HTMLElement>(".pt-head");
    if (!head) return null;
    const img = head.querySelector<HTMLImageElement>("img.clinic-logo");
    const name = head.querySelector<HTMLElement>(".t b");
    const box = img?.getBoundingClientRect();
    const contentRight = head.getBoundingClientRect().right - parseFloat(getComputedStyle(head).paddingRight);
    return {
      images: head.querySelectorAll("img").length,
      name: name?.textContent ?? null,
      /** How far the name's right edge is from the header's content edge. */
      gap: name ? Math.round(Math.abs(contentRight - name.getBoundingClientRect().right)) : null,
      logo: img && box ? { naturalWidth: img.complete ? img.naturalWidth : 0, width: box.width, height: box.height } : null,
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    };
  });

const CARD_LOGO = ".ho-head img.clinic-logo";
const PAGE_LOGO = ".pt-head img.clinic-logo";

/** Replaces window.print, before any script of the page, with one that records whether the logo had loaded. */
const stubPrint = (page: Page) =>
  page.addInitScript(() => {
    const w = window as unknown as { __prints: (boolean | null)[] };
    w.__prints = [];
    window.print = () => {
      const img = document.querySelector<HTMLImageElement>(".ho-head img.clinic-logo");
      w.__prints.push(img ? img.complete : null);
    };
  });

const prints = (page: Page) => page.evaluate(() => (window as unknown as { __prints: (boolean | null)[] }).__prints);

/** Waits up to `timeout` for print to have run; never throws. */
async function waitForPrint(page: Page, timeout: number): Promise<void> {
  await page
    .waitForFunction(() => (window as unknown as { __prints: unknown[] }).__prints.length > 0, undefined, { timeout, polling: 50 })
    .catch(() => {});
}

/** The handout step of c1's session, once the card is there. Doesn't wait for images: one may be held. */
async function openCard(page: Page): Promise<void> {
  const response = await page.goto(`${server.base}/session?id=${SESSION[C1]}`, { waitUntil: "domcontentloaded" });
  expect(response?.status(), "the session page").toBe(200);
  await page.getByRole("button", { name: PRINT }).waitFor();
  await page.locator(".handout").waitFor();
}

/* ─── Setup ────────────────────────────────────────────────────────────── */

beforeAll(async () => {
  db = await createTestDb();
  dataDir = makeDataDir();
  server = await startServer({
    dataDir,
    env: { DATABASE_URL: db.url, RAILWAY_ENVIRONMENT_NAME: "", SENTRY_DEBUG_ROUTE: "", MADA_CLINIC_ID: undefined },
  });
  await migrate(server.base);
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [C2, NAME[C2], CREATED_AT]);
  await db.query(`INSERT INTO patients(id, name, "caseKey", "createdAt", clinic_id) VALUES ('pHI2', 'مريض المركز', 'back', $1, $2)`, [
    CREATED_AT,
    C2,
  ]);
  const selected = JSON.stringify({ e1: { ar: "تمرين اختبار", en: "Test exercise", desc: "وصف اختبار", url: "", image: "", source: "added" } });
  for (const [clinic, patient] of [
    [C1, "p1"],
    [C2, "pHI2"],
  ]) {
    await db.query(
      `INSERT INTO sessions(id, "patientId", status, step, date, selected, "handoutToken", "createdAt", "updatedAt", clinic_id)
       VALUES ($1, $2, 'draft', 3, '2026-12-01', $3, $4, $5, $5, $6)`,
      [SESSION[clinic], patient, selected, TOKEN[clinic], CREATED_AT, clinic],
    );
    cookie[clinic] = await signIn(server.base, db, { clinicId: clinic, role: "therapist" });
  }
  browser = await launchBrowser();
}, 2 * SERVER_START_MS + 60_000);

afterAll(async () => {
  await browser?.close();
  await server?.stop();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  await db?.drop();
});

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("#269 the clinic's identity on patient handouts (269-0)", () => {
  it(
    "T5: the token's logo route serves the stored logo without its metadata under exact headers, leaves the row alone, and follows a replacement and a removal",
    async () => {
      // Mistake caught: serving raw bytes, rewriting storage, stale caching.
      const stored = photo(40, 20);
      await setClinic(C1, { logo: asJpeg(stored) });
      const before = await logoRows();
      const headersOf = (a: { headers: Headers }) => ({
        "content-type": a.headers.get("content-type"),
        "cache-control": a.headers.get("cache-control"),
        "x-content-type-options": a.headers.get("x-content-type-options"),
        "content-security-policy": a.headers.get("content-security-policy"),
      });
      const served = (type: string) => ({
        "content-type": type,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": CSP,
      });

      const first = await http(logoPath(TOKEN[C1]));
      expect({ status: first.status, headers: headersOf(first) }).toEqual({ status: 200, headers: served("image/jpeg") });
      expect(textOf(first), "the GPS in the served bytes").not.toContain("SNTL");
      // What is left of the stored file: no EXIF and no comment.
      const want = without(jpeg(40, 20, 5), segment(0xfe, ascii("seed 5")));
      expect(hex(first.bytes)).toBe(hex(want));
      expect(await logoRows(), "the stored row after serving it").toEqual(before);

      const replacement = png(50, 25, 3);
      const withText = concat(
        replacement.subarray(0, replacement.length - 12),
        pngChunk("tEXt", ascii("Comment\0SNTL-text")),
        replacement.subarray(replacement.length - 12),
      );
      await setClinic(C1, { logo: asPng(withText) });
      const second = await http(logoPath(TOKEN[C1]));
      expect({ status: second.status, headers: headersOf(second) }).toEqual({ status: 200, headers: served("image/png") });
      expect(hex(second.bytes), "after a replacement").toBe(hex(replacement));

      await setClinic(C1, { logo: null });
      const third = await http(logoPath(TOKEN[C1]));
      expect(
        { status: third.status, body: textOf(third), "cache-control": third.headers.get("cache-control") },
        "after a removal",
      ).toEqual({ status: 404, body: NOT_FOUND, "cache-control": "no-store" });
    },
    TIMEOUT,
  );

  it(
    "T6: an unknown token and a known token without a logo answer the same 404",
    async () => {
      // Mistake caught: a token oracle.
      await setClinic(C1, { logo: null });
      const told = async (token: string) => {
        const a = await http(logoPath(token));
        return {
          status: a.status,
          body: textOf(a),
          "content-type": a.headers.get("content-type"),
          "cache-control": a.headers.get("cache-control"),
          "x-content-type-options": a.headers.get("x-content-type-options"),
          "content-security-policy": a.headers.get("content-security-policy"),
        };
      };
      const unknown = await told("tok_hi_nothing");
      const known = await told(TOKEN[C1]);
      expect(known, "a known token with no logo, against an unknown one").toEqual(unknown);
      expect({ status: unknown.status, body: unknown.body, "cache-control": unknown["cache-control"] }).toEqual({
        status: 404,
        body: NOT_FOUND,
        "cache-control": "no-store",
      });
    },
    TIMEOUT,
  );

  it(
    "T7: each token's page and logo show only its own clinic, with no cookie, its own staff's or the other clinic's",
    async () => {
      // Mistake caught: taking the clinic from the cookie or the default.
      const logos = { [C1]: png(60, 30, 1), [C2]: png(60, 30, 2) } as Record<string, Bytes>;
      await setClinic(C1, { logo: asPng(logos[C1]) });
      await setClinic(C2, { logo: asPng(logos[C2]) });
      for (const [clinic, other] of [
        [C1, C2],
        [C2, C1],
      ]) {
        for (const [who, as] of [
          ["no cookie", ""],
          ["its own staff", cookie[clinic].cookie],
          ["the other clinic's staff", cookie[other].cookie],
        ]) {
          const html = await pageText(`/h/${TOKEN[clinic]}`, { as });
          const logo = await http(logoPath(TOKEN[clinic]), { headers: as ? { cookie: as } : {} });
          expect(
            {
              "own name": html.includes(NAME[clinic]),
              "own phone": html.includes(PHONE[clinic]),
              "other name": html.includes(NAME[other]),
              "other phone": html.includes(PHONE[other]),
              logo: logo.status === 200 ? hex(logo.bytes) : logo.status,
            },
            `${clinic}'s token with ${who}`,
          ).toEqual({ "own name": true, "own phone": true, "other name": false, "other phone": false, logo: hex(logos[clinic]) });
        }
      }
    },
    TIMEOUT,
  );

  it(
    "T8: POST, PUT, PATCH and DELETE on the logo URL answer 405 and change no row",
    async () => {
      // Mistake caught: a write method on a public route.
      await setClinic(C1, { logo: asPng(png(30, 30, 8)) });
      const before = await logoRows();
      const statuses: Record<string, number> = {};
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        const body = method === "DELETE" ? undefined : "x";
        statuses[method] = (await http(logoPath(TOKEN[C1]), { method, body })).status;
      }
      expect(statuses).toEqual({ POST: 405, PUT: 405, PATCH: 405, DELETE: 405 });
      expect(await logoRows()).toEqual(before);
    },
    TIMEOUT,
  );

  it(
    "T9: the patient page and its RSC payload carry the name and phone and neither the address nor the clinic id, and leave out what the clinic lacks",
    async () => {
      // Mistake caught: passing the whole profile to the client; an empty label.
      const url = `/h/${TOKEN[C2]}`;
      await setClinic(C2, { logo: asPng(png(60, 30, 9)) });
      const html = await pageText(url);
      const rsc = await pageText(url, { rsc: true });
      // The page is a client component: its payload carries the phone, the HTML the link built from it.
      expect({
        "HTML name": html.includes(NAME[C2]),
        "HTML tel: link": html.includes(`href="tel:${PHONE[C2]}"`),
        "HTML logo": html.includes("clinic-logo"),
        "HTML address": html.includes(ADDRESS[C2]),
        "HTML clinic id": html.includes(C2),
        "RSC name": rsc.includes(NAME[C2]),
        "RSC phone": rsc.includes(PHONE[C2]),
        "RSC address": rsc.includes(ADDRESS[C2]),
        "RSC clinic id": rsc.includes(C2),
      }).toEqual({
        "HTML name": true,
        "HTML tel: link": true,
        "HTML logo": true,
        "HTML address": false,
        "HTML clinic id": false,
        "RSC name": true,
        "RSC phone": true,
        "RSC address": false,
        "RSC clinic id": false,
      });

      await setClinic(C2, { profile: false, logo: asPng(png(60, 30, 9)) });
      const noProfile = await pageText(url);
      expect(
        { name: noProfile.includes(NAME[C2]), "tel:": noProfile.includes("tel:"), "pt-phone": noProfile.includes("pt-phone") },
        "with no profile",
      ).toEqual({ name: true, "tel:": false, "pt-phone": false });

      await setClinic(C2, { logo: null });
      const noLogo = await pageText(url);
      expect({ name: noLogo.includes(NAME[C2]), "clinic-logo": noLogo.includes("clinic-logo") }, "with no logo").toEqual({
        name: true,
        "clinic-logo": false,
      });

      await setClinic(C2, { logo: asPng(png(60, 30, 9)) });
      const invalid = await pageText("/h/tok_hi_nothing");
      expect(
        {
          message: invalid.includes(BAD_LINK),
          "Mada mark": invalid.includes('viewBox="0 0 40 40"'),
          "clinic data": [C1, C2].flatMap((c) => [NAME[c], PHONE[c], ADDRESS[c]]).filter((s) => invalid.includes(s)),
          "clinic-logo": invalid.includes("clinic-logo"),
        },
        "an invalid link",
      ).toEqual({ message: true, "Mada mark": true, "clinic data": [], "clinic-logo": false });
    },
    TIMEOUT,
  );

  it(
    "T10: a therapist's session page carries the clinic's phone and not its address, in the HTML and the RSC payload",
    async () => {
      // Mistake caught: clinicProfile passed whole to the wizard.
      await setClinic(C1);
      const url = `/session?id=${SESSION[C1]}`;
      const as = cookie[C1].cookie;
      const html = await pageText(url, { as });
      const rsc = await pageText(url, { as, rsc: true });
      expect({
        "HTML phone": html.includes(PHONE[C1]),
        "HTML address": html.includes(ADDRESS[C1]),
        "RSC phone": rsc.includes(PHONE[C1]),
        "RSC address": rsc.includes(ADDRESS[C1]),
      }).toEqual({ "HTML phone": true, "HTML address": false, "RSC phone": true, "RSC address": false });
    },
    TIMEOUT,
  );

  it(
    "T11: at 390 px the logo fits its box, a wide logo and a long name don't scroll, no logo leaves no gap, a turned photo is upright and there is one small Mada mark",
    async () => {
      // Mistake caught: broken layout, a gap, a wrong rotation.
      const open = async (page: Page) => {
        const response = await page.goto(`${server.base}/h/${TOKEN[C1]}`);
        expect(response?.status()).toBe(200);
        return header(page);
      };

      await setClinic(C1, { logo: asPng(realPng(600, 400)) });
      await withPage(
        async (page) => {
          const m = await open(page);
          const detail = JSON.stringify(m);
          expect(m?.logo?.naturalWidth, detail).toBe(600);
          expect(m!.logo!.width, detail).toBeGreaterThan(0);
          expect(m!.logo!.height, detail).toBeGreaterThan(0);
          expect(m!.logo!.width, detail).toBeLessThanOrEqual(120);
          expect(m!.logo!.height, detail).toBeLessThanOrEqual(48);
          expect(
            {
              marks: await page.locator(".mada-mark").count(),
              "the mark's text": (await page.locator(".mada-mark").allTextContents()).map((t) => t.trim()),
              "the mark's drawing": await page.locator(".mada-mark svg").count(),
              "marks in the header": await page.locator(".pt-head .mada-mark").count(),
              "drawings in the header": await page.locator(".pt-head svg").count(),
            },
            "the Mada mark",
          ).toEqual({ marks: 1, "the mark's text": [MADA], "the mark's drawing": 1, "marks in the header": 0, "drawings in the header": 0 });
        },
        { width: 390 },
      );

      const long = "W".repeat(100);
      await setClinic(C1, { name: long, logo: asPng(realPng(4096, 1)) });
      await withPage(
        async (page) => {
          const m = await open(page);
          const detail = JSON.stringify(m);
          expect({ name: m?.name, naturalWidth: m?.logo?.naturalWidth }, detail).toEqual({ name: long, naturalWidth: 4096 });
          expect(m!.scrollWidth, detail).toBeLessThanOrEqual(m!.clientWidth);
        },
        { width: 390 },
      );

      await setClinic(C1, { logo: null });
      await withPage(
        async (page) => {
          const m = await open(page);
          expect({ images: m?.images, name: m?.name, "starts where the header starts": (m?.gap ?? 99) <= 1 }, JSON.stringify(m)).toEqual({
            images: 0,
            name: NAME[C1],
            "starts where the header starts": true,
          });
        },
        { width: 390 },
      );

      // Orientation 6: stored 40 wide and 20 high, shown 20 wide.
      await setClinic(C1, { logo: asJpeg(photo(40, 20, 6)) });
      await withPage(
        async (page) => {
          const m = await open(page);
          expect(m?.logo?.naturalWidth, JSON.stringify(m)).toBe(20);
        },
        { width: 390 },
      );
    },
    TIMEOUT,
  );

  it(
    "T12: a logo that passes checkLogo but can't be decoded is hidden on the patient page, even when it fails before hydration, and on the printed card",
    async () => {
      // Mistake caught: a broken-image icon, or an empty box that keeps its gap.
      const { checkLogo } = (await import(/* @vite-ignore */ MODULE)) as { checkLogo: (b: Uint8Array) => unknown };
      expect(checkLogo(UNDECODABLE)).toEqual({ type: "image/png" });
      await setClinic(C1, { logo: asPng(UNDECODABLE) });

      await withPage(
        async (page) => {
          let release = () => {};
          const released = new Promise<void>((resolve) => (release = resolve));
          let held = 0;
          await page.route("**/*", async (route) => {
            if (route.request().resourceType() === "script") {
              held++;
              await released;
            }
            await route.continue();
          });
          const answered = page.waitForResponse((r) => isLogo(r.url()), { timeout: 8000 }).catch(() => null);
          // Not waiting for `load`: it waits for the held scripts.
          await page.goto(`${server.base}/h/${TOKEN[C1]}`, { waitUntil: "commit" });
          const response = await answered;
          await response?.finished();
          await settled(page, PAGE_LOGO);
          const before = await page.evaluate((sel) => {
            const img = document.querySelector<HTMLImageElement>(sel);
            return img ? { complete: img.complete, naturalWidth: img.naturalWidth } : null;
          }, PAGE_LOGO);
          const scriptsHeld = held > 0;
          release();
          await waitFor(page, `${PAGE_LOGO}[hidden]`);
          const m = await header(page);
          expect(
            {
              answered: response?.status() ?? null,
              "scripts were held": scriptsHeld,
              "failed before hydration": before,
              hidden: await page.locator(`${PAGE_LOGO}[hidden]`).count(),
              "starts where the header starts": (m?.gap ?? 99) <= 1,
              name: m?.name,
            },
            JSON.stringify(m),
          ).toEqual({
            answered: 200,
            "scripts were held": true,
            "failed before hydration": { complete: true, naturalWidth: 0 },
            hidden: 1,
            "starts where the header starts": true,
            name: NAME[C1],
          });
        },
        { width: 390 },
      );

      await withPage(
        async (page) => {
          const answered = page.waitForResponse((r) => isLogo(r.url()), { timeout: 8000 }).catch(() => null);
          await openCard(page);
          const response = await answered;
          await response?.finished();
          await waitFor(page, `${CARD_LOGO}[hidden]`);
          expect({ answered: response?.status() ?? null, hidden: await page.locator(`${CARD_LOGO}[hidden]`).count() }).toEqual({
            answered: 200,
            hidden: 1,
          });
          expect(await page.locator(CARD_LOGO).isVisible(), "the hidden logo").toBe(false);
        },
        { token: cookie[C1].token },
      );
    },
    TIMEOUT,
  );

  it(
    "T13: the printed card shows the clinic with one Mada mark in its foot, and the print button waits for the logo, but not for ever, and not without one",
    async () => {
      // Mistake caught: printing without the logo; a stuck print button.
      const as = { token: cookie[C1].token };
      await setClinic(C1, { logo: asPng(realPng(320, 112)) });

      await withPage(async (page) => {
        await openCard(page);
        await settled(page, CARD_LOGO);
        const head = page.locator(".ho-head");
        expect({
          name: (await page.locator(".ho-head .name").allTextContents()).map((t) => t.trim()),
          phone: (await head.innerText()).includes(PHONE[C1]),
          "logo width": await page.evaluate((sel) => document.querySelector<HTMLImageElement>(sel)?.naturalWidth ?? null, CARD_LOGO),
          "marks in the foot": await page.locator(".ho-foot .mada-mark").count(),
          "marks in the head": await page.locator(".ho-head .mada-mark").count(),
          "drawings in the head": await page.locator(".ho-head svg").count(),
        }).toEqual({
          name: [NAME[C1]],
          phone: true,
          "logo width": 320,
          "marks in the foot": 1,
          "marks in the head": 0,
          "drawings in the head": 0,
        });
      }, as);

      // The logo's response held, then released well inside the 3 seconds.
      await withPage(async (page) => {
        await stubPrint(page);
        const held: Route[] = [];
        await page.route((url) => isLogo(url.href), (route) => void held.push(route));
        await openCard(page);
        await waitFor(page, CARD_LOGO);
        const completeAtClick = await page.evaluate((sel) => document.querySelector<HTMLImageElement>(sel)?.complete ?? null, CARD_LOGO);
        await page.getByRole("button", { name: PRINT }).click();
        await page.waitForTimeout(300);
        const beforeRelease = await prints(page);
        for (const route of held) await route.continue();
        await waitForPrint(page, 5000);
        expect({ completeAtClick, held: held.length > 0, beforeRelease, after: await prints(page) }).toEqual({
          completeAtClick: false,
          held: true,
          beforeRelease: [],
          after: [true],
        });
      }, as);

      // Never released.
      await withPage(async (page) => {
        await stubPrint(page);
        const held: Route[] = [];
        await page.route((url) => isLogo(url.href), (route) => void held.push(route));
        await openCard(page);
        await waitFor(page, CARD_LOGO);
        await page.getByRole("button", { name: PRINT }).click();
        await waitForPrint(page, 5000);
        expect({ held: held.length > 0, prints: await prints(page) }, "with the logo never answered").toEqual({
          held: true,
          prints: [false],
        });
      }, as);

      await setClinic(C1, { logo: null });
      await withPage(async (page) => {
        await stubPrint(page);
        await openCard(page);
        await page.getByRole("button", { name: PRINT }).click();
        await waitForPrint(page, 5000);
        expect({ images: await page.locator(".ho-head img").count(), prints: await prints(page) }, "with no logo").toEqual({
          images: 0,
          prints: [null],
        });
      }, as);
    },
    TIMEOUT,
  );

  it(
    "T14: the handout page's title and description are the static handout name",
    async () => {
      // Mistake caught: Mada text or the clinic's name in link previews.
      await setClinic(C1, { logo: asPng(png(60, 30, 14)) });
      const html = await pageText(`/h/${TOKEN[C1]}`);
      expect({
        titles: [...html.matchAll(/<title[^>]*>([^<]*)<\/title>/g)].map((m) => m[1]),
        descriptions: [...html.matchAll(/<meta name="description" content="([^"]*)"/g)].map((m) => m[1]),
      }).toEqual({ titles: [TITLE], descriptions: [TITLE] });
    },
    TIMEOUT,
  );
});
