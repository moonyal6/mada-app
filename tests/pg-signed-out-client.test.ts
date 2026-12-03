import { randomBytes } from "node:crypto";
import { chromium, type Browser, type Page } from "playwright";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, signIn, withServerOnFreshDb, type Server, type TestDb } from "./pg/harness.mjs";

// T18-T21 of #68 (send a signed-out user to /signin on the next click), in
// a real browser against `next start` on a fresh database, written before
// the implementation, in a separate session, from the approved spec (v3).
// PR 68-0 ships them with no app code, so T18 (revoked, expired,
// deactivated) and T19 are red on main by design, until 68a merges: the
// client-side navigation renders /patients with the 401 swallowed, and the
// save shows "تعذّر حفظ المريض", so the page never reaches /signin. T20 and
// T21 are controls and green on main.
//
// Each test starts its own server on a fresh database (the harness's
// `withServerOnFreshDb`), signs a new c1 therapist in with SQL (`signIn`)
// and hands its token to the browser as the mada_session cookie. Sessions
// are ended in SQL as admin, the way pg-gate.test.ts does it.
//
// The browser (D10): playwright's bundled Chromium headless shell, else the
// installed Google Chrome (`channel: "chrome"`), else the test fails with
// both errors and the fix. It is never skipped.
//
// Every `document` request's path is recorded, so a test can tell a
// client-side navigation (no document request) from a full page load.

const TIMEOUT = SERVER_START_MS + 120_000;

/** Launches Chromium per D10. */
async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #68 tests.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

type Ctx = { db: TestDb; server: Server; defer: (cleanup: () => unknown) => void };

type Opened = { page: Page; docs: string[]; staffId: string | null };

/**
 * A browser page, signed in as a new c1 therapist when `signedIn`, with every
 * document request's path recorded. The browser is closed in a deferred cleanup.
 */
async function openPage({ db, server, defer }: Ctx, signedIn: boolean): Promise<Opened> {
  let staffId: string | null = null;
  let token: string | null = null;
  if (signedIn) ({ token, staffId } = await signIn(server.base, db, { clinicId: "c1", role: "therapist" }));
  const browser = await launchBrowser();
  defer(() => browser.close());
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  if (token !== null) await ctx.addCookies([{ name: "mada_session", value: token, url: server.base }]);
  const page = await ctx.newPage();
  const docs: string[] = [];
  page.on("request", (r) => {
    if (r.resourceType() === "document") docs.push(new URL(r.url()).pathname);
  });
  return { page, docs, staffId };
}

const pathOf = (page: Page) => new URL(page.url()).pathname;

/** Waits up to `ms` for the path to be `want`, and returns the path either way. */
async function pathAfter(page: Page, want: string, ms: number): Promise<string> {
  await page.waitForURL((u) => u.pathname === want, { timeout: ms, waitUntil: "commit" }).catch(() => {});
  return pathOf(page);
}

const where = (page: Page, docs: string[]) => `current URL ${page.url()}; document requests ${JSON.stringify(docs)}`;

/** A c1 seed patient's name, read by SQL. */
async function seedPatientName(db: TestDb): Promise<string> {
  const rows = await db.query(`SELECT name FROM patients WHERE clinic_id = 'c1' ORDER BY "createdAt", id LIMIT 1`);
  expect(rows.length, "a c1 seed patient exists").toBe(1);
  return rows[0].name as string;
}

const sidebarLink = (page: Page, label: string) => page.locator("nav.nav a", { hasText: label });

const END_SESSION: Record<"revoked" | "expired" | "deactivated", string> = {
  revoked: `UPDATE auth_sessions SET revoked_at = now() WHERE staff_id = $1`,
  expired: `UPDATE auth_sessions SET created_at = created_at - interval '721 hours', expires_at = expires_at - interval '721 hours' WHERE staff_id = $1`,
  deactivated: `UPDATE memberships SET deactivated_at = now() WHERE staff_id = $1`,
};

describe("#68 a signed-out user lands on /signin on the next click (browser)", () => {
  for (const how of ["revoked", "expired", "deactivated"] as const) {
    it(
      `T18 (${how}): after the session ends, a sidebar click lands on /signin through a client-side navigation`,
      () =>
        withServerOnFreshDb(async (ctx) => {
          const { page, docs, staffId } = await openPage(ctx, true);
          await page.goto(`${ctx.server.base}/dashboard`);
          await page.waitForLoadState("networkidle");
          const link = sidebarLink(page, "سجل المرضى");
          await link.waitFor({ state: "visible", timeout: 15_000 });
          expect(pathOf(page), "signed in, on the dashboard").toBe("/dashboard");

          await ctx.db.query(END_SESSION[how], [staffId]);
          await link.click();

          expect(await pathAfter(page, "/signin", 10_000), `path after the click; ${where(page, docs)}`).toBe("/signin");
          const heading = page.getByRole("heading", { name: "تسجيل الدخول" });
          await heading.waitFor({ state: "visible", timeout: 10_000 }).catch(() => {});
          expect(await heading.isVisible(), `the heading "تسجيل الدخول"; ${where(page, docs)}`).toBe(true);
          expect(docs, "no document request for /patients: the click was a client-side navigation").not.toContain("/patients");
        }),
      TIMEOUT,
    );
  }

  it(
    "T19: after the session ends, saving a new patient lands on /signin and stores nothing",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const { page, docs, staffId } = await openPage(ctx, true);
        const seedName = await seedPatientName(ctx.db);
        await page.goto(`${ctx.server.base}/patients`);
        await page.getByText(seedName, { exact: true }).first().waitFor({ state: "visible", timeout: 15_000 });
        await page.waitForLoadState("networkidle");

        await page.getByRole("button", { name: "مريض جديد" }).click();
        const name = `مريض ٦٨ ${randomBytes(4).toString("hex")}`;
        await page.locator('.field:has(label:text-is("الاسم الكامل")) input').fill(name);

        await ctx.db.query(END_SESSION.revoked, [staffId]);
        await page.getByRole("button", { name: "حفظ المريض" }).click();

        expect(await pathAfter(page, "/signin", 10_000), `path after the save; ${where(page, docs)}`).toBe("/signin");
        const rows = await ctx.db.query(`SELECT id FROM patients WHERE name = $1`, [name]);
        expect(rows, "patients rows with the new name").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "T20 (control): with a valid session a sidebar click stays on /patients",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const { page, docs } = await openPage(ctx, true);
        const seedName = await seedPatientName(ctx.db);
        await page.goto(`${ctx.server.base}/dashboard`);
        await page.waitForLoadState("networkidle");
        const link = sidebarLink(page, "سجل المرضى");
        await link.waitFor({ state: "visible", timeout: 15_000 });

        await link.click();
        expect(await pathAfter(page, "/patients", 10_000), `path after the click; ${where(page, docs)}`).toBe("/patients");
        const seed = page.getByText(seedName, { exact: true }).first();
        await seed.waitFor({ state: "visible", timeout: 10_000 }).catch(() => {});
        expect(await seed.isVisible(), `the seed patient "${seedName}" is listed; ${where(page, docs)}`).toBe(true);
        await page.waitForTimeout(3000);
        expect(pathOf(page), `path 3 s later; ${where(page, docs)}`).toBe("/patients");
      }),
    TIMEOUT,
  );

  it(
    "T21 (negative): a wrong code on /signin keeps the page and its message",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const { page, docs } = await openPage(ctx, false);
        await page.goto(`${ctx.server.base}/signin`);
        await page.locator("#signin-identifier").fill("x@example.com");
        await page.getByRole("button", { name: "إرسال الرمز" }).click();
        await page.locator("#signin-code").waitFor({ state: "visible", timeout: 15_000 });
        await page.locator("#signin-code").fill("00000000");
        await page.getByRole("button", { name: "دخول", exact: true }).click();

        const alert = page.locator("form").getByRole("alert");
        await alert.waitFor({ state: "visible", timeout: 15_000 }).catch(() => {});
        const text = (await alert.count()) > 0 ? (await alert.first().innerText()).trim() : null;
        expect(text, `the form's alert; ${where(page, docs)}`).toBe("الرمز غير صحيح أو انتهت صلاحيته.");
        await page.waitForTimeout(1000);
        expect(pathOf(page), `path; ${where(page, docs)}`).toBe("/signin");
        expect(docs, "document requests: only the first load").toEqual(["/signin"]);
      }),
    TIMEOUT,
  );
});
