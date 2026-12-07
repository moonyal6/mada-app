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
        await ctx.db.query(`UPDATE clinics SET seat_limit = 4 WHERE id = 'c1'`);
        await page.reload();
        expect(await badgeTextAfter(page, seatsText(2, 4), 15_000), `(3) after the limit is set to 4 and a reload; ${where(page, docs)}`).toBe(
          seatsText(2, 4),
        );
      }),
    TIMEOUT,
  );
});
