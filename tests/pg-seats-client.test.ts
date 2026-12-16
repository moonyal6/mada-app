import { chromium, type Browser, type Page } from "playwright";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, signIn, withServerOnFreshDb, type Server, type TestDb } from "./pg/harness.mjs";

// SL9 of #109 (a seat limit per clinic, set by the founder script), in a real
// browser against `next start` on a fresh database, written before the
// implementation, in a separate session, from the approved spec (v2). PR
// 109-0 ships it with no app code, so it is red on main by design, until 109a
// merges: on main (1) finds no badge in /staff's toolbar. SL1–SL8 are in
// pg-seats.test.ts.
//
// The test starts its own server on a fresh database (the harness's
// `withServerOnFreshDb`), signs a new c1 owner in with SQL (`signIn`) and
// hands its token to the browser as the mada_session cookie. The other
// accounts are added as admin. Nothing writes seat_limit before the page
// opens, so c1 keeps its starting limit, 5, and on main nothing fails with
// 42703 before the page is checked.
//
// The browser (pg-signed-out-client's D10): playwright's bundled Chromium
// headless shell, else the installed Google Chrome (`channel: "chrome"`),
// else the test fails with both errors and the fix. It is never skipped.
//
// Every `document` request's path is recorded, so the test can tell a list
// refresh (no document request) from a full page load.
//
// SE11 of #110 (adding or reactivating a therapist respects the seat limit)
// is in the second `describe`, written the same way from that issue's
// approved spec (v2). PR 110-0 ships it with no app code, so it is red on
// main by design, until 110a merges: on main (1) finds no alert in the add
// drawer, because the add succeeds and the drawer closes. SE1–SE10 are in
// pg-seats.test.ts. It reuses SL9's page and therapists, and sets c1's limit
// as admin before the page opens.

const TIMEOUT = SERVER_START_MS + 120_000;

/** The fixed "createdAt" of the accounts the test adds. */
const CREATED_AT = "2026-12-01T09:00:00.000Z";

/** The badge's text for `used` seats of `limit`. */
const seatsText = (used: number, limit: number) => `المقاعد المستخدمة: ${used} من ${limit}`;

/** c1's therapists, added as admin: ta and tb active, tc deactivated. */
const THERAPISTS = [
  { id: "ta", name: "معالج أول", email: "ta@sl9.test", deactivatedAt: null },
  { id: "tb", name: "معالج ثان", email: "tb@sl9.test", deactivatedAt: null },
  { id: "tc", name: "معالج ثالث", email: "tc@sl9.test", deactivatedAt: CREATED_AT },
];

/** Launches Chromium per D10. */
async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #109 test.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

type Ctx = { db: TestDb; server: Server; defer: (cleanup: () => unknown) => void };

type Opened = { page: Page; docs: string[] };

/**
 * A browser page signed in as a new c1 owner, with every document request's
 * path recorded. The browser is closed in a deferred cleanup.
 */
async function openOwnerPage({ db, server, defer }: Ctx): Promise<Opened> {
  const { token } = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
  const browser = await launchBrowser();
  defer(() => browser.close());
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addCookies([{ name: "mada_session", value: token, url: server.base }]);
  const page = await ctx.newPage();
  const docs: string[] = [];
  page.on("request", (r) => {
    if (r.resourceType() === "document") docs.push(new URL(r.url()).pathname);
  });
  return { page, docs };
}

const BADGE = ".toolbar .badge";

/** Waits up to `ms` for the first toolbar badge's text to be `want`, and returns that text (or null) either way. */
async function badgeTextAfter(page: Page, want: string, ms: number): Promise<string | null> {
  await page
    .waitForFunction(([sel, text]) => document.querySelector(sel)?.textContent === text, [BADGE, want] as const, { timeout: ms })
    .catch(() => {});
  const badge = page.locator(BADGE);
  return (await badge.count()) > 0 ? await badge.first().textContent() : null;
}

/**
 * As admin, sets c1's seat limit, edited for #130 (PR 130-0) as a dual write in
 * one transaction (one multi-statement query): the cause `founder`,
 * `UPDATE subscriptions SET seats`, then `UPDATE clinics SET seat_limit`. On
 * main the second write does the work. From 130a the first one moves the limit
 * and the second is a no-op that passes the guard. GREEN on main and on 130a.
 */
function setC1Limit(db: TestDb, limit: number) {
  if (!Number.isInteger(limit)) throw new Error(`setC1Limit: ${limit} is not an integer`);
  return db.query(
    `BEGIN;
     SELECT set_config('mada.subscription_cause', 'founder', true);
     UPDATE subscriptions SET seats = ${limit}, reason = 'اختبار' WHERE clinic_id = 'c1';
     UPDATE clinics SET seat_limit = ${limit} WHERE id = 'c1';
     COMMIT`,
  );
}

const where = (page: Page, docs: string[]) => `current URL ${page.url()}; document requests ${JSON.stringify(docs)}`;

describe("#109 the owner sees seats used against the limit on /staff (browser)", () => {
  it(
    "SL9: /staff's toolbar shows one grey badge with the active memberships, owners included, against the limit, in Arabic; it follows a deactivation without a page load and a limit change on reload",
    () =>
      withServerOnFreshDb(async (ctx) => {
        // Done-when "the owner sees used and limit on /staff" (D9).
        // On main (1) finds no badge in the toolbar.
        const { page, docs } = await openOwnerPage(ctx);
        for (const t of THERAPISTS) {
          await ctx.db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, $2, NULL, $3, $4)`, [
            t.id,
            t.name,
            t.email,
            CREATED_AT,
          ]);
          await ctx.db.query(
            `INSERT INTO memberships(staff_id, clinic_id, role, "createdAt", deactivated_at) VALUES ($1, 'c1', 'therapist', $2, $3)`,
            [t.id, CREATED_AT, t.deactivatedAt],
          );
        }

        await page.goto(`${ctx.server.base}/staff`);

        // (1) The owner, ta and tb: 3 of 5.
        const badge = page.locator(BADGE);
        await badge.first().waitFor({ state: "visible", timeout: 15_000 }).catch(() => {});
        const count = await badge.count();
        const text = count > 0 ? await badge.first().textContent() : null;
        const classes = count > 0 ? ((await badge.first().getAttribute("class")) ?? "").split(/\s+/) : [];
        expect(
          {
            [`${BADGE} elements`]: count,
            "has class grey": classes.includes("grey"),
            text,
            "matches [A-Za-z]": /[A-Za-z]/.test(text ?? ""),
          },
          `(1) /staff; ${where(page, docs)}`,
        ).toEqual({
          [`${BADGE} elements`]: 1,
          "has class grey": true,
          text: seatsText(3, 5),
          "matches [A-Za-z]": false,
        });

        // (2) Deactivate ta from its row, then confirm in the modal.
        const docsBefore = [...docs];
        await page
          .locator(".tbl-row", { hasText: THERAPISTS[0].name })
          .getByRole("button", { name: "إيقاف الحساب" })
          .click({ timeout: 10_000 });
        await page.locator(".modal").getByRole("button", { name: "إيقاف الحساب" }).click({ timeout: 10_000 });
        expect(
          { text: await badgeTextAfter(page, seatsText(2, 5), 10_000), "document requests": docs },
          `(2) after deactivating ta; ${where(page, docs)}`,
        ).toEqual({ text: seatsText(2, 5), "document requests": docsBefore });

        // (3) Admin lowers the limit to 4; the page is reloaded.
        await setC1Limit(ctx.db, 4);
        await page.reload();
        expect(await badgeTextAfter(page, seatsText(2, 4), 15_000), `(3) after the limit is set to 4 and a reload; ${where(page, docs)}`).toBe(
          seatsText(2, 4),
        );
      }),
    TIMEOUT,
  );
});

/** What /staff says when the clinic has no free seat (#110 D6, Q1 = A). */
const SEAT_MESSAGE = "لا يوجد مقعد متاح في عيادتك. أوقف حساباً نشطاً أو اطلب زيادة عدد المقاعد.";

describe("#110 the owner is told on /staff when the clinic has no free seat (browser)", () => {
  it(
    "SE11: at the limit the add drawer and the reactivate dialog each show the seat message in Arabic in their alert line and stay open, with nothing added or reactivated and no page load; once a deactivation frees a seat the reactivation goes through",
    () =>
      withServerOnFreshDb(async (ctx) => {
        // Done-when 1 (D6, D10).
        // On main (1) finds no alert in the drawer: the add succeeds and the
        // drawer closes.
        const { page, docs } = await openOwnerPage(ctx);
        for (const t of THERAPISTS) {
          await ctx.db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, $2, NULL, $3, $4)`, [
            t.id,
            t.name,
            t.email,
            CREATED_AT,
          ]);
          await ctx.db.query(
            `INSERT INTO memberships(staff_id, clinic_id, role, "createdAt", deactivated_at) VALUES ($1, 'c1', 'therapist', $2, $3)`,
            [t.id, CREATED_AT, t.deactivatedAt],
          );
        }
        const [ta, , tc] = THERAPISTS;
        const NEW_NAME = "معالج رابع";
        const NEW_EMAIL = "td@se11.test";

        // Setup: the owner, ta and tb are 3 used; as admin, c1's limit is 3.
        await setC1Limit(ctx.db, 3);
        await page.goto(`${ctx.server.base}/staff`);
        expect(await badgeTextAfter(page, seatsText(3, 3), 15_000), `setup: the badge on /staff; ${where(page, docs)}`).toBe(seatsText(3, 3));

        const drawer = page.locator(".drawer");
        const modal = page.locator(".modal");
        const row = (name: string) => page.locator(".tbl-row", { hasText: name });
        /** Waits up to 10 s for an alert inside `container`, and gives how many there are and the first one's text. */
        const alertIn = async (container: string) => {
          const alert = page.locator(`${container} [role="alert"]`);
          await alert.first().waitFor({ state: "visible", timeout: 10_000 }).catch(() => {});
          const count = await alert.count();
          return { count, text: count > 0 ? await alert.first().textContent() : null };
        };
        const statusOf = async (name: string) => {
          const badge = row(name).locator(".badge");
          return (await badge.count()) > 0 ? await badge.first().textContent() : null;
        };
        /** The toolbar badge's text as it is now, without waiting. */
        const badgeNow = async () => {
          const badge = page.locator(BADGE);
          return (await badge.count()) > 0 ? await badge.first().textContent() : null;
        };

        // (1) The add drawer.
        const docsBefore = [...docs];
        await page.locator(".toolbar").getByRole("button", { name: "إضافة معالج" }).click({ timeout: 10_000 });
        await drawer.locator("#staff-name").fill(NEW_NAME, { timeout: 10_000 });
        await drawer.locator("#staff-identifier").fill(NEW_EMAIL, { timeout: 10_000 });
        await drawer.getByRole("button", { name: "إضافة", exact: true }).click({ timeout: 10_000 });
        const drawerAlert = await alertIn(".drawer");
        const nameField = drawer.locator("#staff-name");
        expect(
          {
            '.drawer [role="alert"] elements': drawerAlert.count,
            text: drawerAlert.text,
            "matches [A-Za-z]": /[A-Za-z]/.test(drawerAlert.text ?? ""),
            "the drawer has class show": ((await drawer.getAttribute("class")) ?? "").split(/\s+/).includes("show"),
            "#staff-name's value": (await nameField.count()) > 0 ? await nameField.inputValue() : null,
            badge: await badgeNow(),
            [`rows holding ${NEW_NAME}`]: await row(NEW_NAME).count(),
            "document requests": docs,
          },
          `(1) after the drawer's add at 3 of 3; ${where(page, docs)}`,
        ).toEqual({
          '.drawer [role="alert"] elements': 1,
          text: SEAT_MESSAGE,
          "matches [A-Za-z]": false,
          "the drawer has class show": true,
          "#staff-name's value": NEW_NAME,
          badge: seatsText(3, 3),
          [`rows holding ${NEW_NAME}`]: 0,
          "document requests": docsBefore,
        });

        // (2) The reactivate dialog, from tc's row.
        await drawer.getByRole("button", { name: "إغلاق" }).click({ timeout: 10_000 });
        await row(tc.name).getByRole("button", { name: "إعادة التفعيل", exact: true }).click({ timeout: 10_000 });
        await modal.getByRole("button", { name: "إعادة التفعيل", exact: true }).click({ timeout: 10_000 });
        const modalAlert = await alertIn(".modal");
        expect(
          { '.modal [role="alert"] elements': modalAlert.count, text: modalAlert.text, ".modal elements": await modal.count() },
          `(2) after the dialog's reactivation of tc at 3 of 3; ${where(page, docs)}`,
        ).toEqual({ '.modal [role="alert"] elements': 1, text: SEAT_MESSAGE, ".modal elements": 1 });
        await modal.getByRole("button", { name: "إلغاء", exact: true }).click({ timeout: 10_000 });
        await modal.waitFor({ state: "detached", timeout: 10_000 }).catch(() => {});
        expect(
          { ".modal elements": await modal.count(), "tc's status": await statusOf(tc.name) },
          `(2) after إلغاء; ${where(page, docs)}`,
        ).toEqual({ ".modal elements": 0, "tc's status": "موقوف" });

        // (3) A deactivation frees a seat; the reactivation then goes through.
        await row(ta.name).getByRole("button", { name: "إيقاف الحساب", exact: true }).click({ timeout: 10_000 });
        await modal.getByRole("button", { name: "إيقاف الحساب", exact: true }).click({ timeout: 10_000 });
        expect(await badgeTextAfter(page, seatsText(2, 3), 10_000), `(3) after deactivating ta; ${where(page, docs)}`).toBe(seatsText(2, 3));
        await row(tc.name).getByRole("button", { name: "إعادة التفعيل", exact: true }).click({ timeout: 10_000 });
        await modal.getByRole("button", { name: "إعادة التفعيل", exact: true }).click({ timeout: 10_000 });
        await modal.waitFor({ state: "detached", timeout: 10_000 }).catch(() => {});
        expect(
          {
            ".modal elements": await modal.count(),
            badge: await badgeTextAfter(page, seatsText(3, 3), 10_000),
            "tc's status": await statusOf(tc.name),
          },
          `(3) after reactivating tc; ${where(page, docs)}`,
        ).toEqual({ ".modal elements": 0, badge: seatsText(3, 3), "tc's status": "نشط" });

        // (4) As admin.
        expect(
          (await ctx.db.query(`SELECT id FROM staff WHERE email = $1`, [NEW_EMAIL])).map((r) => r.id),
          `(4) staff rows with ${NEW_EMAIL}`,
        ).toEqual([]);
      }),
    TIMEOUT,
  );
});
