import { createHash, randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ascii, padPng, png, type Bytes } from "./logo-images";
import { SERVER_START_MS, createTestDb, makeDataDir, migrate, startServer, type Server, type TestDb } from "./pg/harness.mjs";

// T16–T19 of #268 (Clinic logo in settings), in a real browser, written before
// the implementation, in a separate session, from the approved spec (v2). PR
// 268-0 ships them with no app code and no migration, so all four are red on
// main by design, until 268a merges: clinic_logos doesn't exist (42P01), and
// /settings has no logo card.
//
// One database, one `next start` and one browser serve the whole file. The
// fixture: c1 (seeded, comped) with the owner own1. Each test sets the state it
// needs.
//
// The browser (pg-signed-out-client's D10): playwright's bundled Chromium
// headless shell, else the installed Google Chrome, else the file fails. It is
// never skipped. A page is taken as hydrated once the shell's effect has
// fetched /api/dashboard. Every click that sends a request registers
// `waitForResponse` first.

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const TIMEOUT = 120_000;
const CAP = 1_048_576;

// The spec's Arabic strings, byte for byte.
const PREVIEW_ALT = "شعار العيادة الحالي";
const EMPTY = "لم يُرفع شعار بعد.";
const UPLOAD = "رفع شعار";
const CHANGE = "تغيير الشعار";
const REMOVE = "إزالة الشعار";
const SAVED = "حُفظ شعار العيادة.";
const REMOVED = "أُزيل شعار العيادة.";
const INVALID_IMAGE = "الملف ليس صورة PNG أو JPEG سليمة. اختر ملفاً آخر.";
const TOO_LARGE = "حجم الصورة أكبر من ١ ميغابايت. اختر صورة أصغر.";
const INVALID_DIMENSIONS = "أبعاد الصورة كبيرة. الحد ٤٠٩٦ بكسل للعرض وللارتفاع.";
const REFUSED = "لا يمكن تنفيذ هذا الإجراء لأن العيادة في وضع القراءة فقط.";

const LOGO = "/api/clinic/logo";
const CARD = "[data-clinic-logo]";
const PREVIEW = `${CARD} img[alt="${PREVIEW_ALT}"]`;
const ALERT = `${CARD} [role="alert"]`;
const FORM_ALERT = 'form [role="alert"]';
const TOAST = '.toast[role="status"]';

let db: TestDb;
let server: Server;
let browser: Browser;
let dataDir: string;
let token: string;

/* ─── SQL ──────────────────────────────────────────────────────────────── */

/** The founder's hand edit of c1's status, as admin, when it differs. */
async function flip(status: string): Promise<void> {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
    await client.query(`UPDATE subscriptions SET status = $1, reason = 'اختبار' WHERE clinic_id = 'c1' AND status <> $1`, [status]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/** As admin: c1's stored logo (a PNG), or none when `image` is null. */
async function setLogo(image: Bytes | null): Promise<void> {
  if (image === null) {
    await db.query(`DELETE FROM clinic_logos WHERE clinic_id = 'c1'`);
    return;
  }
  await db.query(
    `INSERT INTO clinic_logos(clinic_id, content_type, image) VALUES ('c1', 'image/png', $1)
     ON CONFLICT (clinic_id) DO UPDATE SET content_type = EXCLUDED.content_type, image = EXCLUDED.image`,
    [Buffer.from(image)],
  );
}

/** Every row a save may touch, as text. */
async function snapshot() {
  const out: Record<string, unknown> = {};
  for (const table of ["clinic_logos", "clinic_logo_events"]) {
    out[table] = (await db.query(`SELECT t::text AS r FROM ${table} t ORDER BY 1`)).map((r) => r.r);
  }
  return out;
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
        "could not launch a browser for the #268 test.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

/** Runs `fn` on a new page signed in as own1, and closes its context. */
async function withPage(fn: (page: Page) => Promise<void>, width = 1280): Promise<void> {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  try {
    await context.addCookies([{ name: "mada_session", value: token, url: server.base }]);
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await fn(page);
  } finally {
    await context.close();
  }
}

/** Loads a clinic page (or reloads when `path` is null) and waits until the shell's effect has run. */
async function open(page: Page, path: string | null): Promise<void> {
  const hydrated = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/dashboard", { timeout: 15_000 });
  // Marked handled: when the navigation itself fails, its error is the one reported.
  hydrated.catch(() => {});
  const response = path === null ? await page.reload() : await page.goto(`${server.base}${path}`);
  expect(response?.status(), `the page at ${new URL(page.url()).pathname}`).toBe(200);
  await hydrated;
}

/** Opens the file chooser with the card's button and picks `buffer` under `name`. */
async function pick(page: Page, button: string, name: string, mimeType: string, buffer: Bytes): Promise<void> {
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.locator(CARD).getByRole("button", { name: button, exact: true }).click(),
  ]);
  await chooser.setFiles({ name, mimeType, buffer: Buffer.from(buffer) });
}

/** Clicks the remove button and gives the DELETE's status. */
async function remove(page: Page): Promise<number> {
  const [response] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === LOGO && r.request().method() === "DELETE", { timeout: 15_000 }),
    page.locator(CARD).getByRole("button", { name: REMOVE, exact: true }).click(),
  ]);
  return response.status();
}

/** Waits up to 8 s for an element matching `selector` to hold `want`; never throws, the assertion reads the page after. */
async function waitForText(page: Page, selector: string, want: string): Promise<void> {
  await page
    .waitForFunction(([sel, text]) => [...document.querySelectorAll(sel)].some((e) => e.textContent?.includes(text)), [selector, want] as const, {
      timeout: 8000,
    })
    .catch(() => {});
}

const textsOf = async (page: Page, selector: string) => (await page.locator(selector).allTextContents()).map((t) => t.trim());

/** Waits up to 8 s for the preview to be loaded at `width`, then gives its natural width (0 while unloaded, null when absent). */
async function previewWidth(page: Page, width: number): Promise<number | null> {
  await page
    .waitForFunction(
      ([selector, want]) => {
        const img = document.querySelector<HTMLImageElement>(selector);
        return img !== null && img.complete && img.naturalWidth === want;
      },
      [PREVIEW, width] as const,
      { timeout: 8000 },
    )
    .catch(() => {});
  return page.evaluate((selector) => {
    const img = document.querySelector<HTMLImageElement>(selector);
    return img === null ? null : img.complete ? img.naturalWidth : 0;
  }, PREVIEW);
}

/** A real JPEG of this size, drawn on a canvas in the page. */
async function canvasJpeg(page: Page, width: number, height: number): Promise<Bytes> {
  const base64 = await page.evaluate(
    ([w, h]) => {
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const context = canvas.getContext("2d")!;
      context.fillStyle = "#0a7d6c";
      context.fillRect(0, 0, w, h);
      return canvas.toDataURL("image/jpeg").split(",")[1];
    },
    [width, height] as const,
  );
  return new Uint8Array(Buffer.from(base64, "base64"));
}

/** What the card shows when there is no logo. */
const emptyCard = async (page: Page) => ({
  "the empty text": (await textsOf(page, CARD)).some((t) => t.includes(EMPTY)),
  previews: await page.locator(PREVIEW).count(),
  "remove buttons": await page.locator(CARD).getByRole("button", { name: REMOVE, exact: true }).count(),
});
const EMPTY_CARD = { "the empty text": true, previews: 0, "remove buttons": 0 };

/* ─── Setup ────────────────────────────────────────────────────────────── */

beforeAll(async () => {
  db = await createTestDb();
  dataDir = makeDataDir();
  server = await startServer({
    dataDir,
    env: { DATABASE_URL: db.url, RAILWAY_ENVIRONMENT_NAME: "", SENTRY_DEBUG_ROUTE: "", MADA_CLINIC_ID: undefined },
  });
  await migrate(server.base);
  await db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ('own1', $1, '+966500000101', NULL, $2)`, [
    "حساب own1",
    CREATED_AT,
  ]);
  await db.query(`INSERT INTO memberships(staff_id, clinic_id, role, "createdAt") VALUES ('own1', 'c1', 'owner', $1)`, [CREATED_AT]);
  token = randomBytes(32).toString("base64url");
  const hash = createHash("sha256").update(`mada-session/v1\n${token}`, "utf8").digest("hex");
  await db.query(`SELECT auth_session_create($1, 'own1')`, [hash]);
  browser = await launchBrowser();
}, 2 * SERVER_START_MS + 60_000);

afterAll(async () => {
  await browser?.close();
  await server?.stop();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  await db?.drop();
});

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("#268 the clinic logo in the browser (268-0)", () => {
  it(
    "T16: the owner uploads, sees the preview survive the refresh and browser back, replaces it with a JPEG and removes it, without a page load",
    async () => {
      await flip("comped");
      await setLogo(null);
      const typed = "اسم لم يُحفظ بعد";
      await withPage(async (page) => {
        await open(page, "/settings");
        await page.locator("#clinic-name").fill(typed);
        await page.evaluate(() => {
          (window as unknown as { __m?: number }).__m = 1;
        });

        // The router's refresh, not a prefetch. A timeout isn't thrown: without
        // the refresh the preview assertion below is the one that fails.
        const refreshed = page
          .waitForResponse(
            (r) => {
              const headers = r.request().headers();
              return new URL(r.url()).pathname === "/settings" && headers.rsc === "1" && !("next-router-prefetch" in headers);
            },
            { timeout: 8000 },
          )
          .catch(() => null);
        await pick(page, UPLOAD, "logo.txt", "text/plain", png(90, 45, 16));
        await waitForText(page, TOAST, SAVED);
        expect(
          {
            toast: (await textsOf(page, TOAST)).includes(SAVED),
            "preview width": await previewWidth(page, 90),
            "typed name": await page.locator("#clinic-name").inputValue(),
            "window.__m": await page.evaluate(() => (window as unknown as { __m?: number }).__m ?? null),
          },
          "after the upload",
        ).toEqual({ toast: true, "preview width": 90, "typed name": typed, "window.__m": 1 });

        await (await refreshed)?.finished();
        expect(await previewWidth(page, 90), "the preview after the refresh").toBe(90);

        await page.locator('nav.nav a[href="/dashboard"]').click();
        await page.waitForURL((url) => url.pathname === "/dashboard");
        await page.locator(CARD).waitFor({ state: "detached" });
        await page.goBack();
        await page.waitForURL((url) => url.pathname === "/settings");
        await page.locator(CARD).waitFor({ state: "visible" });
        expect(await previewWidth(page, 90), "the preview after browser back").toBe(90);

        await pick(page, CHANGE, "logo.jpg", "image/jpeg", await canvasJpeg(page, 130, 65));
        expect(await previewWidth(page, 130), "the preview of the JPEG").toBe(130);

        expect(await remove(page), "DELETE").toBe(200);
        await waitForText(page, TOAST, REMOVED);
        await waitForText(page, CARD, EMPTY);
        expect({ toast: (await textsOf(page, TOAST)).includes(REMOVED), ...(await emptyCard(page)) }, "after the removal").toEqual({
          toast: true,
          ...EMPTY_CARD,
        });

        await open(page, null);
        expect(await emptyCard(page), "after a reload").toEqual(EMPTY_CARD);
      });
    },
    TIMEOUT,
  );

  it(
    "T17: a file that isn't an image, a 4097-wide one and one over 1 MiB each show their message in the card, keep the old preview and change no row",
    async () => {
      await flip("comped");
      await setLogo(png(100, 50, 17));
      const before = await snapshot();
      await withPage(async (page) => {
        const sent: string[] = [];
        page.on("request", (r) => {
          if (new URL(r.url()).pathname === LOGO && r.method() !== "GET") sent.push(r.method());
        });
        await open(page, "/settings");
        expect(await previewWidth(page, 100), "the stored logo").toBe(100);
        const src = await page.locator(PREVIEW).getAttribute("src");

        for (const [label, bytes, message, requests] of [
          ["an HTML file named logo.png", ascii("<!doctype html><html></html>"), INVALID_IMAGE, 1],
          ["a 4097-wide PNG", png(4097, 1), INVALID_DIMENSIONS, 1],
          ["a file of 1 MiB and one byte", padPng(png(20, 20), CAP + 1), TOO_LARGE, 0],
        ] as const) {
          const sentBefore = sent.length;
          await pick(page, CHANGE, "logo.png", "image/png", bytes);
          await waitForText(page, ALERT, message);
          expect(
            {
              alerts: await textsOf(page, ALERT),
              "the form's alert": (await textsOf(page, FORM_ALERT)).join(""),
              "requests sent": sent.length - sentBefore,
              "input value": await page.locator("#clinic-logo").inputValue(),
              "preview src": await page.locator(PREVIEW).getAttribute("src"),
              "preview width": await previewWidth(page, 100),
            },
            label,
          ).toEqual({
            alerts: [message],
            "the form's alert": "",
            "requests sent": requests,
            "input value": "",
            "preview src": src,
            "preview width": 100,
          });
          expect(await snapshot(), `rows after ${label}`).toEqual(before);
        }
      });
    },
    TIMEOUT,
  );

  it(
    "T18: a clinic that turns read-only refuses the removal in the card, and after a reload shows the preview with both buttons disabled",
    async () => {
      await flip("comped");
      await setLogo(png(100, 50, 18));
      try {
        await withPage(async (page) => {
          await open(page, "/settings");
          await flip("read_only");
          const status = await remove(page);
          await waitForText(page, ALERT, REFUSED);
          expect({ status, alerts: await textsOf(page, ALERT) }).toEqual({ status: 403, alerts: [REFUSED] });

          await open(page, null);
          expect({
            "preview width": await previewWidth(page, 100),
            "change is disabled": await page.locator(CARD).getByRole("button", { name: CHANGE, exact: true }).isDisabled(),
            "remove is disabled": await page.locator(CARD).getByRole("button", { name: REMOVE, exact: true }).isDisabled(),
          }).toEqual({ "preview width": 100, "change is disabled": true, "remove is disabled": true });
        });
      } finally {
        await flip("comped");
      }
    },
    TIMEOUT,
  );

  it(
    "T19: at 390 px and 1280 px the settings page with a logo does not scroll sideways, and the preview and buttons are within the width",
    async () => {
      await flip("comped");
      await setLogo(png(1200, 200, 19));
      for (const width of [390, 1280]) {
        await withPage(async (page) => {
          await open(page, "/settings");
          expect(await previewWidth(page, 1200), "the stored logo").toBe(1200);
          const m = await page.evaluate(
            ([preview, card]) => ({
              scrollWidth: document.documentElement.scrollWidth,
              clientWidth: document.documentElement.clientWidth,
              innerWidth: window.innerWidth,
              boxes: [...document.querySelectorAll(`${preview}, ${card} button`)].map((e) => {
                const r = e.getBoundingClientRect();
                return { tag: e.tagName, left: r.left, right: r.right, width: r.width, height: r.height };
              }),
            }),
            [PREVIEW, CARD] as const,
          );
          const detail = `viewport ${width}: ${JSON.stringify(m)}`;
          expect(m.scrollWidth, detail).toBeLessThanOrEqual(m.clientWidth);
          expect(m.boxes.map((b) => b.tag).sort(), detail).toEqual(["BUTTON", "BUTTON", "IMG"]);
          const offScreen = m.boxes.filter((b) => !(b.width > 0 && b.height > 0 && b.left >= 0 && b.right <= m.innerWidth));
          expect(offScreen, detail).toEqual([]);
        }, width);
      }
    },
    TIMEOUT,
  );
});
