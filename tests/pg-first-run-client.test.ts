import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  SERVER_START_MS,
  createTestDb,
  makeDataDir,
  migrate,
  signIn,
  startServer,
  type Server,
  type TestDb,
} from "./pg/harness.mjs";

// T1-T8 of #274 (First-run guide for a new clinic), part 274-0: the first-steps
// card on /dashboard in a real browser against `next start`, written before the
// implementation, in a separate session, from the approved spec (v2). PR 274-0
// ships them with no app code, so T1-T3 and T5-T8 are red on main by design,
// until 274a merges: main has no [data-first-run] card. T4 is green on main by
// design: it is the control that a clinic with its steps done sees no card.
//
// One database, one `next start` and one browser serve the file. Each test has
// its own clinic (rows inserted as admin with SQL) and its own browser
// context. No fixed sleeps.
//
// The browser: playwright's bundled Chromium headless shell, else the
// installed Google Chrome, else the file fails. It is never skipped. The tests
// import no app code.

const TIMEOUT = 90_000;
/** A page load, up to the tiles. */
const LOAD = { timeout: 15_000 };
/** A card or a row that should be there: short, so a red test fails fast. */
const CARD = { timeout: 3_000 };

// The spec's Arabic strings, byte for byte.
const HEADING = "خطواتك الأولى";
const SUBTITLE_OWNER = "أكمل هذه الخطوات لتجهيز عيادتك.";
const SUBTITLE_THERAPIST = "أكمل هذه الخطوات لتبدأ العمل.";
const DONE = "تم";
const DISMISS = "إخفاء هذه الخطوات";
const EMPTY_CLINIC = "لا مرضى بعد. أضف أول مريض لتبدأ.";
const TILES = ["إجمالي المرضى", "جلسات غير مكتملة", "مرضى بحاجة إلى متابعة"];

type Key = "profile" | "patient" | "session" | "therapist";

const STEPS: Record<Key, { label: string; href: string }> = {
  profile: { label: "أكمل بيانات العيادة", href: "/settings" },
  patient: { label: "أضف أول مريض", href: "/patients" },
  session: { label: "أكمل أول جلسة سريرية", href: "/session" },
  therapist: { label: "أضف معالجاً (اختياري)", href: "/staff" },
};
const OWNER_STEPS: Key[] = ["profile", "patient", "session", "therapist"];
const THERAPIST_STEPS: Key[] = ["patient", "session"];

let db: TestDb;
let server: Server;
let browser: Browser;
let dataDir: string;

async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #274 tests.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

beforeAll(async () => {
  db = await createTestDb();
  dataDir = makeDataDir();
  server = await startServer({ dataDir, env: { DATABASE_URL: db.url } });
  await migrate(server.base);
  browser = await launchBrowser();
}, SERVER_START_MS + 60_000);

afterAll(async () => {
  await browser?.close();
  await server?.stop();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  await db?.drop();
});

/* ─── Seeding, as admin ────────────────────────────────────────────────── */

const AT = "2026-12-01T09:00:00.000Z";

/** A new, empty clinic; a trigger adds its trial subscription. */
async function addClinic(tag: string): Promise<string> {
  const id = `${tag}_${randomBytes(4).toString("hex")}`;
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [id, `عيادة ${tag}`, AT]);
  return id;
}

async function addProfile(clinic: string): Promise<void> {
  await db.query(`INSERT INTO clinic_profiles(clinic_id, phone, address) VALUES ($1, '+966501234567', 'شارع العليا')`, [clinic]);
}

/** Returns the patient's id. */
async function addPatient(clinic: string): Promise<string> {
  const id = `p_${randomBytes(6).toString("hex")}`;
  await db.query(
    `INSERT INTO patients(id, name, "caseKey", status, "createdAt", clinic_id) VALUES ($1, 'مريض', 'back', 'نشط', $2, $3)`,
    [id, AT, clinic],
  );
  return id;
}

async function addSession(clinic: string, patientId: string, status: "draft" | "final"): Promise<void> {
  const id = `s_${randomBytes(6).toString("hex")}`;
  await db.query(
    `INSERT INTO sessions(id, "patientId", status, "therapistName", date, selected, "handoutToken", "createdAt", "updatedAt", "finishedAt", clinic_id)
     VALUES ($1, $2, $3, 'معالج', '2026-12-01', '{}', $4, $5, $5, $6, $7)`,
    [id, patientId, status, `tok_${id}`, AT, status === "final" ? AT : null, clinic],
  );
}

/** A therapist's account and membership, with no sign-in session. */
async function addTherapist(clinic: string, state: "active" | "deactivated"): Promise<void> {
  const id = `st_${randomBytes(6).toString("hex")}`;
  await db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, 'معالج', NULL, $2, $3)`, [
    id,
    `${id}@guide.test`,
    AT,
  ]);
  await db.query(
    `INSERT INTO memberships(staff_id, clinic_id, role, "createdAt", deactivated_at)
     VALUES ($1, $2, 'therapist', $3, ${state === "deactivated" ? "now()" : "NULL"})`,
    [id, clinic, AT],
  );
}

/** The founder's hand edit, as admin, in one transaction (pg-read-only's `flip`). */
async function flip(clinicId: string, status: string): Promise<void> {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
    const r = await client.query(`UPDATE subscriptions SET status = $1, reason = 'اختبار' WHERE clinic_id = $2`, [status, clinicId]);
    expect(r.rowCount, `subscription rows flipped to ${status}`).toBe(1);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/* ─── The browser ──────────────────────────────────────────────────────── */

/** Runs `fn` on a new page of a new context, and closes the context. */
async function withPage(fn: (page: Page, context: BrowserContext) => Promise<void>): Promise<void> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  context.setDefaultTimeout(10_000);
  try {
    await fn(await context.newPage(), context);
  } finally {
    await context.close();
  }
}

/** A new signed-in account of `clinic`: its session token. */
async function newToken(clinicId: string, role: "owner" | "therapist"): Promise<string> {
  return (await signIn(server.base, db, { clinicId, role })).token;
}

/** Makes the context's signed-in account the one `token` names; other cookies stay. */
async function useAccount(context: BrowserContext, token: string): Promise<void> {
  await context.addCookies([{ name: "mada_session", value: token, url: server.base }]);
}

const tiles = (page: Page) => page.locator(".view .statgrid");
const guide = (page: Page) => page.locator("[data-first-run]");
const step = (page: Page, key: Key) => guide(page).locator(`[data-step="${key}"]`);
const dismiss = (page: Page) => page.getByRole("button", { name: DISMISS, exact: true });

/** The tiles have rendered, so the dashboard's content, card included, is on the page. */
async function dashboardReady(page: Page): Promise<void> {
  await tiles(page).waitFor({ state: "visible", ...LOAD });
}

async function openDashboard(page: Page): Promise<void> {
  await page.goto(`${server.base}/dashboard`);
  await dashboardReady(page);
}

async function reloadDashboard(page: Page): Promise<void> {
  await page.reload();
  await dashboardReady(page);
}

const expectCard = (page: Page, label: string) => expect.poll(() => guide(page).count(), { ...CARD, message: label }).toBe(1);

/** Only after `dashboardReady`: before it, an absent card says nothing. */
const expectNoCard = async (page: Page, label: string) => expect(await guide(page).count(), label).toBe(0);

/** Every step row of the card, in page order. */
const rows = (page: Page) =>
  guide(page)
    .locator("[data-step]")
    .evaluateAll((elements) =>
      elements.map((el) => ({
        step: el.getAttribute("data-step"),
        done: el.getAttribute("data-done"),
        links: Array.from(el.querySelectorAll("a"), (a) => ({ href: a.getAttribute("href"), label: a.textContent?.trim() })),
        "shows تم": (el.textContent ?? "").includes("تم"),
      })),
    );

/** The rows expected for `keys`, with those in `done` ticked. */
const expectedRows = (keys: Key[], done: Key[] = []) =>
  keys.map((key) => ({
    step: key,
    done: String(done.includes(key)),
    links: [STEPS[key]],
    [`shows ${DONE}`]: done.includes(key),
  }));

/** Clicks a sidebar link and waits for that screen's path: no page load. */
async function sidebar(page: Page, href: string): Promise<void> {
  await page.locator(`nav.nav a[href="${href}"]`).click();
  await page.waitForURL((u) => u.pathname === href, LOAD);
}

/** Leaves the dashboard by the sidebar, and waits until its content is gone. */
async function leaveDashboard(page: Page): Promise<void> {
  await sidebar(page, "/patients");
  await tiles(page).waitFor({ state: "detached", ...LOAD });
}

describe("#274 the first-run guide (274-0)", () => {
  it(
    "T1: a new owner sees the four steps in order, none done, each with its label and link, and the dismiss button; the empty card stays",
    async () => {
      const clinic = await addClinic("t1");
      await withPage(async (page, context) => {
        await useAccount(context, await newToken(clinic, "owner"));
        await openDashboard(page);

        await expectCard(page, "a new owner's card");
        expect(await rows(page)).toEqual(expectedRows(OWNER_STEPS));
        expect((await guide(page).locator("h3").allTextContents()).map((t) => t.trim()), "the heading").toEqual([HEADING]);
        const text = (await guide(page).textContent()) ?? "";
        expect(text, "the owner's subtitle").toContain(SUBTITLE_OWNER);
        expect(text, "no Latin letters in the card").not.toMatch(/[A-Za-z]/);
        expect(await dismiss(page).count(), `a ${DISMISS} button`).toBe(1);

        expect((await page.locator(".view").textContent()) ?? "", "the old empty card").toContain(EMPTY_CLINIC);
        const add = page.locator(".view a", { hasText: "إضافة مريض" });
        expect(await add.count(), "one إضافة مريض link").toBe(1);
        expect(await add.getAttribute("href")).toBe("/patients");
      });
    },
    TIMEOUT,
  );

  it(
    "T2: the ticks follow this clinic's real rows only, every row keeps its link, and a sidebar return shows a new therapist without a page load",
    async () => {
      const clinic = await addClinic("t2");
      await addProfile(clinic);
      await addSession(clinic, await addPatient(clinic), "draft");
      await addTherapist(clinic, "deactivated");
      // Another clinic's final session and active therapist.
      const other = await addClinic("t2other");
      await addSession(other, await addPatient(other), "final");
      await addTherapist(other, "active");

      await withPage(async (page, context) => {
        await useAccount(context, await newToken(clinic, "owner"));
        await openDashboard(page);

        await expectCard(page, "the card while the session step is undone");
        expect(await rows(page)).toEqual(expectedRows(OWNER_STEPS, ["profile", "patient"]));

        const documents: string[] = [];
        page.on("request", (r) => {
          if (r.resourceType() === "document") documents.push(r.url());
        });
        await leaveDashboard(page);
        await addTherapist(clinic, "active");
        await sidebar(page, "/dashboard");
        await dashboardReady(page);

        await expect
          .poll(() => step(page, "therapist").getAttribute("data-done", CARD), { ...CARD, message: "the therapist step after the return" })
          .toBe("true");
        expect(await step(page, "therapist").textContent()).toContain(DONE);
        expect(documents, "document requests since the first load").toEqual([]);
      });
    },
    TIMEOUT,
  );

  it(
    "T3: a finished session and no saved profile: the owner still sees the card, with the session done and the profile not",
    async () => {
      const clinic = await addClinic("t3");
      await addSession(clinic, await addPatient(clinic), "final");
      await withPage(async (page, context) => {
        await useAccount(context, await newToken(clinic, "owner"));
        await openDashboard(page);

        await expectCard(page, "the card while the profile step is undone");
        expect(await step(page, "session").getAttribute("data-done", CARD)).toBe("true");
        expect(await step(page, "profile").getAttribute("data-done", CARD)).toBe("false");
      });
    },
    TIMEOUT,
  );

  it(
    "T4: with a profile, a patient and a final session, and no therapist, there is no card and the tiles render",
    async () => {
      const clinic = await addClinic("t4");
      await addProfile(clinic);
      await addSession(clinic, await addPatient(clinic), "final");
      await withPage(async (page, context) => {
        await useAccount(context, await newToken(clinic, "owner"));
        await openDashboard(page);

        expect((await page.locator(".view .stat .l").allTextContents()).map((t) => t.trim())).toEqual(TILES);
        await expectNoCard(page, "no card once the required steps are done");
      });
    },
    TIMEOUT,
  );

  it(
    "T5: a therapist sees only the patient and session steps with no dismiss button, and no card once both are done, while the owner still does",
    async () => {
      const clinic = await addClinic("t5");
      await withPage(async (page, context) => {
        await useAccount(context, await newToken(clinic, "therapist"));
        await openDashboard(page);

        await expectCard(page, "a therapist's card on a fresh clinic");
        expect(await rows(page)).toEqual(expectedRows(THERAPIST_STEPS));
        expect((await guide(page).textContent()) ?? "", "the therapist's subtitle").toContain(SUBTITLE_THERAPIST);
        for (const href of ["/settings", "/staff"]) {
          expect(await page.locator(`.view a[href="${href}"]`).count(), `links to ${href} in the main content`).toBe(0);
        }
        expect(await page.locator(".view button").count(), "buttons in the main content").toBe(0);

        await addSession(clinic, await addPatient(clinic), "final");
        await reloadDashboard(page);
        await expectNoCard(page, "no card for the therapist once patient and session are done");

        await withPage(async (ownerPage, ownerContext) => {
          await useAccount(ownerContext, await newToken(clinic, "owner"));
          await openDashboard(ownerPage);
          await expectCard(ownerPage, "the owner's card while the profile step is undone");
        });
      });
    },
    TIMEOUT,
  );

  it(
    "T6: dismissing hides the card at once, after a reload and after sidebar navigation, only for that clinic's owner, until the cookie is cleared",
    async () => {
      const clinic = await addClinic("t6");
      const other = await addClinic("t6other");
      const cookieName = `mada_guide_off_${clinic}`;
      await withPage(async (page, context) => {
        const owner = await newToken(clinic, "owner");
        await useAccount(context, owner);
        await openDashboard(page);

        await expectCard(page, "the card before dismissing");
        await dismiss(page).click(CARD);
        await expect.poll(() => guide(page).count(), { ...CARD, message: "the card goes at once" }).toBe(0);

        await reloadDashboard(page);
        await expectNoCard(page, "gone after a reload");

        await leaveDashboard(page);
        await sidebar(page, "/dashboard");
        await dashboardReady(page);
        await expectNoCard(page, "gone after sidebar navigation away and back");

        await useAccount(context, await newToken(clinic, "therapist"));
        await reloadDashboard(page);
        await expectCard(page, "a therapist in the same browser still sees it");

        await useAccount(context, await newToken(other, "owner"));
        await reloadDashboard(page);
        await expectCard(page, "another clinic's owner still sees it");

        expect(
          (await context.cookies()).filter((c) => c.name === cookieName).map((c) => c.value),
          `the ${cookieName} cookie`,
        ).toEqual(["1"]);
        await context.clearCookies({ name: cookieName });
        await useAccount(context, owner);
        await reloadDashboard(page);
        await expectCard(page, "back once the cookie is cleared");
      });
    },
    TIMEOUT,
  );

  it(
    "T7: a read-only clinic's owner sees no card, and it comes back when the clinic is comped",
    async () => {
      const clinic = await addClinic("t7");
      await flip(clinic, "read_only");
      await withPage(async (page, context) => {
        await useAccount(context, await newToken(clinic, "owner"));
        await openDashboard(page);
        await expectNoCard(page, "no card while read_only");

        await flip(clinic, "comped");
        await reloadDashboard(page);
        await expectCard(page, "the card once comped");
      });
    },
    TIMEOUT,
  );

  it(
    "T8: when the steps can't be read, the dashboard still shows its tiles and no card",
    async () => {
      const clinic = await addClinic("t8");
      await withPage(async (page, context) => {
        await useAccount(context, await newToken(clinic, "owner"));
        try {
          await db.query("REVOKE SELECT ON clinic_profiles FROM mada_app");
          await openDashboard(page);
          expect((await page.locator(".view .stat .l").allTextContents()).map((t) => t.trim())).toEqual(TILES);
          await expectNoCard(page, "no card when the read fails");
        } finally {
          await db.query("GRANT SELECT ON clinic_profiles TO mada_app");
        }

        await reloadDashboard(page);
        await expectCard(page, "the card once the read works again");
      });
    },
    TIMEOUT,
  );
});
