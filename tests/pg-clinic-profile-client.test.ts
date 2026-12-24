import { createHash, randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SERVER_START_MS, createTestDb, makeDataDir, migrate, startServer, type Server, type TestDb } from "./pg/harness.mjs";

// T13–T16 of #267 (Clinic profile in settings), in a real browser, written
// before the implementation, in a separate session, from the approved spec
// (v2). PR 267-0 ships them with no app code and no migration, so all four are
// red on main by design, until 267a merges:
//  - T13: the sidebar has no link to /settings.
//  - T14 and T15: clinic_profiles doesn't exist (42P01).
//  - T16: /settings answers 404.
//
// One database, one `next start` and one browser serve the whole file. The
// fixture: c1 (seeded, comped) with the owner own1 and the therapist th1; c2
// with the owner own2. Each test sets the state it needs.
//
// The browser (pg-signed-out-client's D10): playwright's bundled Chromium
// headless shell, else the installed Google Chrome, else the file fails. It is
// never skipped. A page is taken as hydrated once the shell's effect has
// fetched /api/dashboard. Every click that sends a request registers
// `waitForResponse` first.

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const TIMEOUT = 120_000;

// The spec's Arabic strings, byte for byte.
const NAV_LABEL = "إعدادات العيادة";
const SAVE = "حفظ";
const TOAST = "حُفظت بيانات العيادة.";
const INVALID_NAME = "اكتب اسم العيادة، ١٠٠ حرف على الأكثر.";
const INVALID_PHONE = "اكتب رقم هاتف صحيحاً مع رمز الدولة.";
const INVALID_ADDRESS = "اكتب عنوان العيادة في سطر واحد، ٣٠٠ حرف على الأكثر.";
const REFUSED = "لا يمكن تنفيذ هذا الإجراء لأن العيادة في وضع القراءة فقط.";

const ALERT = 'form [role="alert"]';
const FIELDS = ["#clinic-name", "#clinic-phone", "#clinic-address"];

let db: TestDb;
let server: Server;
let browser: Browser;
let dataDir: string;
const tokens: Record<string, string> = {};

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

type Profile = { name: string; phone: string; address: string };

const setName = (name: string) => db.query(`UPDATE clinics SET name = $1 WHERE id = 'c1'`, [name]);

/** As admin: c1's name and profile row. */
async function setProfile(p: Profile): Promise<void> {
  await setName(p.name);
  await db.query(
    `INSERT INTO clinic_profiles(clinic_id, phone, address) VALUES ('c1', $1, $2)
     ON CONFLICT (clinic_id) DO UPDATE SET phone = EXCLUDED.phone, address = EXCLUDED.address`,
    [p.phone, p.address],
  );
}

/** Every row a save may touch, as text. */
async function snapshot() {
  const out: Record<string, unknown> = {};
  for (const table of ["clinics", "clinic_profiles", "clinic_profile_events"]) {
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
        "could not launch a browser for the #267 test.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

/** Runs `fn` on a new page signed in as `who`, and closes its context. */
async function withPage(who: string, fn: (page: Page) => Promise<void>, width = 1280): Promise<void> {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  try {
    await context.addCookies([{ name: "mada_session", value: tokens[who], url: server.base }]);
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

async function fill(page: Page, p: Profile): Promise<void> {
  await page.locator("#clinic-name").fill(p.name);
  await page.locator("#clinic-phone").fill(p.phone);
  await page.locator("#clinic-address").fill(p.address);
}

const values = async (page: Page): Promise<Profile> => ({
  name: await page.locator("#clinic-name").inputValue(),
  phone: await page.locator("#clinic-phone").inputValue(),
  address: await page.locator("#clinic-address").inputValue(),
});

/** Clicks the save button and gives the PUT's status. */
async function save(page: Page): Promise<number> {
  const [response] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === "/api/clinic/profile" && r.request().method() === "PUT", {
      timeout: 15_000,
    }),
    page.getByRole("button", { name: SAVE, exact: true }).click(),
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

/* ─── Setup ────────────────────────────────────────────────────────────── */

const ACCOUNTS = [
  { id: "own1", clinic: "c1", role: "owner", phone: "+966500000101" },
  { id: "th1", clinic: "c1", role: "therapist", phone: "+966500000102" },
  { id: "own2", clinic: "c2", role: "owner", phone: "+966500000201" },
];

beforeAll(async () => {
  db = await createTestDb();
  dataDir = makeDataDir();
  server = await startServer({
    dataDir,
    env: { DATABASE_URL: db.url, RAILWAY_ENVIRONMENT_NAME: "", SENTRY_DEBUG_ROUTE: "", MADA_CLINIC_ID: undefined },
  });
  await migrate(server.base);
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('c2', $1, $2)`, ["عيادة ثانية", CREATED_AT]);
  for (const a of ACCOUNTS) {
    await db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, $2, $3, NULL, $4)`, [
      a.id,
      `حساب ${a.id}`,
      a.phone,
      CREATED_AT,
    ]);
    await db.query(`INSERT INTO memberships(staff_id, clinic_id, role, "createdAt") VALUES ($1, $2, $3, $4)`, [
      a.id,
      a.clinic,
      a.role,
      CREATED_AT,
    ]);
    const token = randomBytes(32).toString("base64url");
    const hash = createHash("sha256").update(`mada-session/v1\n${token}`, "utf8").digest("hex");
    await db.query(`SELECT auth_session_create($1, $2)`, [hash, a.id]);
    tokens[a.id] = token;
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

describe("#267 the clinic profile in the browser (267-0)", () => {
  it(
    "T13: the owner saves all three fields from the nav item: the toast shows and the sidebar takes the new name without a page load, and a reload keeps them",
    async () => {
      await flip("comped");
      await setName("عيادة قبل التعديل");
      const next = { name: "عيادة الندى", phone: "+966115556677", address: "الخبر، حي اليرموك، مبنى ٩" };
      await withPage("own1", async (page) => {
        await open(page, "/dashboard");
        await page.locator("nav.nav").getByRole("link", { name: NAV_LABEL }).click();
        await page.locator("#clinic-name").waitFor({ state: "visible" });
        await page.evaluate(() => {
          (window as unknown as { __m?: number }).__m = 1;
        });
        await fill(page, next);
        const status = await save(page);
        await waitForText(page, '.toast[role="status"]', TOAST);
        const toast = await textsOf(page, '.toast[role="status"]');
        await waitForText(page, ".side-foot", next.name);
        const after = {
          status,
          toast,
          "the sidebar holds the new name": (await textsOf(page, ".side-foot")).some((t) => t.includes(next.name)),
          "window.__m": await page.evaluate(() => (window as unknown as { __m?: number }).__m ?? null),
          path: new URL(page.url()).pathname,
        };
        expect(after, "after the save").toEqual({
          status: 200,
          toast: [TOAST],
          "the sidebar holds the new name": true,
          "window.__m": 1,
          path: "/settings",
        });

        await open(page, null);
        expect(
          { fields: await values(page), "the sidebar holds the new name": (await textsOf(page, ".side-foot")).some((t) => t.includes(next.name)) },
          "after a reload",
        ).toEqual({ fields: next, "the sidebar holds the new name": true });
      });
    },
    TIMEOUT,
  );

  it(
    "T14: an empty name, a bad phone and an empty address each show their own message in the form, keep what was typed and change no row",
    async () => {
      await flip("comped");
      await setProfile({ name: "عيادة الرسائل", phone: "+966110000001", address: "عنوان الرسائل" });
      const before = await snapshot();
      const typed = { name: "اسم مكتوب", phone: "+966110000009", address: "عنوان مكتوب" };
      await withPage("own1", async (page) => {
        await open(page, "/settings");
        for (const [label, form, message] of [
          ["an empty name", { ...typed, name: "" }, INVALID_NAME],
          ["a bad phone", { ...typed, phone: "0112345678" }, INVALID_PHONE],
          ["an empty address", { ...typed, address: "" }, INVALID_ADDRESS],
        ] as const) {
          await fill(page, form);
          const status = await save(page);
          await waitForText(page, ALERT, message);
          expect({ status, alerts: await textsOf(page, ALERT), fields: await values(page) }, label).toEqual({
            status: 400,
            alerts: [message],
            fields: form,
          });
        }
      });
      expect(await snapshot(), "rows after the refused saves").toEqual(before);
    },
    TIMEOUT,
  );

  it(
    "T15: a clinic that turns read-only refuses the save in the form, and after a reload shows the values in read-only inputs with the button disabled",
    async () => {
      await flip("comped");
      const current = { name: "عيادة القراءة", phone: "+966110000002", address: "عنوان القراءة" };
      await setProfile(current);
      try {
        await withPage("own1", async (page) => {
          await open(page, "/settings");
          await page.locator("#clinic-name").fill("اسم لن يُحفظ");
          await flip("read_only");
          const status = await save(page);
          await waitForText(page, ALERT, REFUSED);
          expect({ status, alerts: await textsOf(page, ALERT) }).toEqual({ status: 403, alerts: [REFUSED] });

          await open(page, null);
          const readOnly: boolean[] = [];
          const visible: boolean[] = [];
          for (const field of FIELDS) {
            readOnly.push(await page.locator(field).evaluate((e) => (e as HTMLInputElement).readOnly));
            visible.push(await page.locator(field).isVisible());
          }
          expect({
            fields: await values(page),
            visible,
            readOnly,
            "the button is disabled": await page.getByRole("button", { name: SAVE, exact: true }).isDisabled(),
          }).toEqual({
            fields: current,
            visible: [true, true, true],
            readOnly: [true, true, true],
            "the button is disabled": true,
          });
        });
      } finally {
        await flip("comped");
      }
    },
    TIMEOUT,
  );

  it(
    "T16: at 390 px and 1280 px the settings page does not scroll sideways and its inputs and button are fully on screen; a therapist's nav has no settings item",
    async () => {
      await flip("comped");
      for (const width of [390, 1280]) {
        await withPage(
          "own1",
          async (page) => {
            await open(page, "/settings");
            await page.locator("#clinic-name").waitFor({ state: "visible" });
            const m = await page.evaluate(() => ({
              scrollWidth: document.documentElement.scrollWidth,
              clientWidth: document.documentElement.clientWidth,
              innerWidth: window.innerWidth,
              innerHeight: window.innerHeight,
              boxes: ["#clinic-name", "#clinic-phone", "#clinic-address", 'form button[type="submit"]'].map((selector) => {
                const r = document.querySelector(selector)?.getBoundingClientRect();
                return r ? { selector, left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height } : { selector };
              }),
            }));
            const detail = `viewport ${width}: ${JSON.stringify(m)}`;
            expect(m.scrollWidth, detail).toBeLessThanOrEqual(m.clientWidth);
            const offScreen = m.boxes.filter(
              (b) =>
                !("left" in b) ||
                !(b.width! > 0 && b.height! > 0 && b.left! >= 0 && b.right! <= m.innerWidth && b.top! >= 0 && b.bottom! <= m.innerHeight),
            );
            expect(offScreen, detail).toEqual([]);
          },
          width,
        );
      }
      await withPage("th1", async (page) => {
        await open(page, "/dashboard");
        expect({
          "nav items": await page.locator("nav.nav a").count(),
          "settings items": await page.locator('nav.nav a[href="/settings"]').count(),
        }).toEqual({ "nav items": 4, "settings items": 0 });
      });
    },
    TIMEOUT,
  );
});
