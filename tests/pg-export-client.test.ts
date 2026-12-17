import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, signIn, withServerOnFreshDb, type Server, type TestDb } from "./pg/harness.mjs";

// T8 of #132 (the owner exports all clinic data), in a real browser against
// `next start` on a fresh database, written before the implementation, in a
// separate session, from the approved spec (v2). PR 132-0 ships it with no
// app code, so it is red on main by design, until 132a merges: on main the
// team screen's toolbar has no export button, and step 1's count of buttons
// with the button's text is 0, not 1. T1–T7 are in pg-export.test.ts.
//
// One server on a fresh database (the harness's `withServerOnFreshDb`), c1's
// owner o1 and therapist t1 signed in with SQL (`signIn`), their tokens handed
// to the browser as the mada_session cookie. The demo seed's third patient is
// removed once the server has started, so c1 has exactly p1 and p2. The browser
// context accepts downloads. Scope: every role query is inside its container
// (`.toolbar`, `.tbl`), because the same Arabic verb labels several controls.
//
// The browser (pg-signed-out-client's D10): playwright's bundled Chromium
// headless shell, else the installed Google Chrome (`channel: "chrome"`), else
// the test fails with both errors and the fix. It is never skipped.

const TIMEOUT = SERVER_START_MS + 180_000;

// The exact strings of spec v2 D11 and D12, copied byte for byte.
const BUTTON = "تصدير بيانات العيادة";
const DONE = "تم تنزيل ملف بيانات العيادة.";
const EXPORT_REFUSED = "تعذّر تصدير بيانات العيادة الآن. حاول مرة أخرى بعد قليل.";
const LABEL = "تصدير بيانات العيادة";

/** Launches Chromium per D10. */
async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #132 test.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

type Ctx = { db: TestDb; server: Server; defer: (cleanup: () => unknown) => void };

/** The founder's hand edit, as admin, in one transaction. */
async function flip(db: TestDb, clinicId: string, status: string) {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
    await client.query(`UPDATE subscriptions SET status = $1, reason = 'اختبار' WHERE clinic_id = $2`, [status, clinicId]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/** A browser page with the session token as the mada_session cookie, in a context that accepts downloads. */
async function openPage({ server, defer }: Ctx, token: string, browser?: Browser): Promise<{ page: Page; browser: Browser; ctx: BrowserContext }> {
  const b = browser ?? (await launchBrowser());
  if (browser === undefined) defer(() => b.close());
  const ctx = await b.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  await ctx.addCookies([{ name: "mada_session", value: token, url: server.base }]);
  return { page: await ctx.newPage(), browser: b, ctx };
}

/** Waits up to `ms` for `selector`'s text to be `want` somewhere on the page; never throws. */
async function waitForText(page: Page, selector: string, want: string, ms = 8000) {
  await page
    .waitForFunction(([sel, text]) => [...document.querySelectorAll(sel)].some((e) => e.textContent?.trim() === text), [selector, want] as const, {
      timeout: ms,
    })
    .catch(() => {});
}

/** Calendar date in Asia/Riyadh, as the clinic's "today" is. */
const riyadhToday = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

const where = (page: Page) => `current URL ${page.url()}`;

/** The toolbar's buttons whose text is exactly BUTTON, scoped to `.toolbar`. */
const exportButtons = (page: Page) => page.locator(".toolbar").getByRole("button", { name: BUTTON, exact: true });

/** How many buttons with exactly BUTTON's text the page has, anywhere. */
const buttonsAnywhere = (page: Page) => page.getByRole("button", { name: BUTTON, exact: true }).count();

/** The text of the page's status toast right now, or null. */
async function toastText(page: Page) {
  const toast = page.locator('.toast[role="status"]');
  return (await toast.count()) > 0 ? ((await toast.first().textContent()) ?? "").trim() : null;
}

describe("#132 the owner's export button in the browser", () => {
  it(
    "T8: the owner's team screen has one export button that downloads the clinic's file, shows the refusal when the export can't be recorded, still works in read-only, never shows to a therapist, and each export shows in the patient's audit view",
    () =>
      withServerOnFreshDb(async (ctx) => {
        // Done-when "the owner can download one file" (D11, D12).
        // On main the toolbar has no such button.
        const { db, server, defer } = ctx;
        const o1 = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
        const t1 = await signIn(server.base, db, { clinicId: "c1", role: "therapist" });
        // The demo seed's third patient (the server has started: it won't seed again).
        await db.query(`DELETE FROM appointments WHERE "patientId" = 'p3' AND clinic_id = 'c1'`);
        await db.query(`DELETE FROM patients WHERE id = 'p3' AND clinic_id = 'c1'`);
        const saveDir = mkdtempSync(path.join(tmpdir(), "mada-export-t8-"));
        defer(() => rmSync(saveDir, { recursive: true, force: true }));

        const owner = await openPage(ctx, o1.token);
        const page = owner.page;

        // 1. The button.
        await page.goto(`${server.base}/staff`);
        await page.locator(".toolbar").first().waitFor({ state: "visible", timeout: 15_000 });
        const toolbarTexts = async () => (await page.locator(".toolbar button").allTextContents()).map((t) => t.trim());
        expect(
          (await toolbarTexts()).filter((t) => t === BUTTON).length,
          `o1 on /staff: the toolbar's buttons are ${JSON.stringify(await toolbarTexts())}; ${where(page)}`,
        ).toBe(1);

        const seen: Record<string, unknown> = {};
        const want: Record<string, unknown> = {};
        let n = 0;
        const note = (label: string, got: unknown, expected: unknown) => {
          const key = `${String(++n).padStart(2, "0")}. ${label}`;
          seen[key] = got;
          want[key] = expected;
        };

        let saved = 0;
        /** Clicks the button, and gives the download it starts. */
        const download = async (p: Page) => {
          const [d] = await Promise.all([p.waitForEvent("download", { timeout: 15_000 }), exportButtons(p).click({ timeout: 10_000 })]);
          const file = path.join(saveDir, `${++saved}-${d.suggestedFilename()}`);
          await d.saveAs(file);
          return { name: d.suggestedFilename(), text: readFileSync(file, "utf8") };
        };

        // 2. The download, and its toast.
        const day0 = riyadhToday();
        const got = await download(page);
        const day1 = riyadhToday();
        const names = [`mada-export-${day0}.json`, `mada-export-${day1}.json`];
        note("click: the downloaded file's name", got.name, names.includes(got.name) ? got.name : names[0]);
        let ids: unknown;
        try {
          ids = (JSON.parse(got.text) as { patients: { id: string }[] }).patients.map((p) => p.id);
        } catch (e) {
          ids = `not an export file: ${(e as Error).message}`;
        }
        note("click: the saved file's patient ids", ids, ["p1", "p2"]);
        await waitForText(page, '.toast[role="status"]', DONE);
        note("click: the toast", await toastText(page), DONE);

        // 3. With the audit insert revoked: the refusal, and no download.
        await db.query(`REVOKE INSERT ON audit_events FROM mada_app`);
        defer(() => db.query(`GRANT INSERT ON audit_events TO mada_app`).catch(() => {}));
        await page.goto(`${server.base}/staff`);
        await page.locator(".toolbar").first().waitFor({ state: "visible", timeout: 15_000 });
        const noDownload = page.waitForEvent("download", { timeout: 5_000 }).then(
          () => "a download",
          () => "no download",
        );
        await exportButtons(page).click({ timeout: 10_000 });
        await waitForText(page, '.toast[role="status"]', EXPORT_REFUSED);
        note("refused: the toast", await toastText(page), EXPORT_REFUSED);
        note("refused: a download within 5 s", await noDownload, "no download");
        await db.query(`GRANT INSERT ON audit_events TO mada_app`);

        // 4. Read-only: the banner shows, the button is there, and the click downloads.
        await flip(db, "c1", "read_only");
        await page.goto(`${server.base}/staff`);
        await page.locator(".toolbar").first().waitFor({ state: "visible", timeout: 15_000 });
        note(
          "read_only: the banner and the button",
          { banners: await page.locator("[data-read-only-banner]").count(), buttons: await exportButtons(page).count() },
          { banners: 1, buttons: 1 },
        );
        const readOnly = await download(page);
        let readOnlyIds: unknown;
        try {
          readOnlyIds = (JSON.parse(readOnly.text) as { patients: { id: string }[] }).patients.map((p) => p.id);
        } catch (e) {
          readOnlyIds = `not an export file: ${(e as Error).message}`;
        }
        note("read_only: the saved file's patient ids", readOnlyIds, ["p1", "p2"]);
        await flip(db, "c1", "comped");

        // 5. The audit view shows each successful export (steps 2 and 4), under LABEL.
        await page.goto(`${server.base}/patients/p1/audit`);
        await page.locator(".tbl").first().waitFor({ state: "visible", timeout: 15_000 });
        note("p1's audit view: rows labelled with the export", await page.locator(".tbl").getByText(LABEL, { exact: true }).count(), 2);

        // 6. A therapist: /staff goes to /dashboard, and no page has the button.
        const therapist = await openPage(ctx, t1.token, owner.browser);
        await therapist.page.goto(`${server.base}/staff`);
        note("t1 on /staff: the path", new URL(therapist.page.url()).pathname, "/dashboard");
        note("t1 on /dashboard: buttons with the export's text", await buttonsAnywhere(therapist.page), 0);
        await therapist.page.goto(`${server.base}/patients`);
        await therapist.page.locator(".toolbar").first().waitFor({ state: "visible", timeout: 15_000 });
        note("t1 on /patients: buttons with the export's text", await buttonsAnywhere(therapist.page), 0);

        expect(seen, `${where(page)}; ${where(therapist.page)}`).toEqual(want);
      }),
    TIMEOUT,
  );
});
