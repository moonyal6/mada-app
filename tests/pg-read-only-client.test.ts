import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, request, signIn, withServerOnFreshDb, type Server, type TestDb } from "./pg/harness.mjs";

// RC1–RC3 of #131 (read-only mode), in a real browser against `next start` on
// a fresh database, written before the implementation, in a separate session,
// from the approved spec (v3). PR 131-0 ships them with no app code, so all
// three are red on main by design, until 131a merges:
//  - RC1: on main there is no `[data-read-only-banner]` element on /dashboard.
//  - RC2: on main the add-patient toast says the patient was added (the clinic
//    isn't read-only to the server), not REFUSED.
//  - RC3: on main each AI action shows its old error (the model key is empty),
//    not REFUSED, and its response is 503 or 502, not 403.
// RO1–RO7 are in pg-read-only.test.ts.
//
// Each test starts its own server on a fresh database (the harness's
// `withServerOnFreshDb`), signs new c1 accounts in with SQL (`signIn`) and
// hands their tokens to the browser as the mada_session cookie. The patients
// and sessions the pages need are made through the API before the flip.
// A "flip" is the founder's hand edit as admin, in one transaction:
// set_config('mada.subscription_cause', 'founder', true), then UPDATE
// subscriptions SET status, reason.
//
// The browser (pg-signed-out-client's D10): playwright's bundled Chromium
// headless shell, else the installed Google Chrome (`channel: "chrome"`),
// else the test fails with both errors and the fix. It is never skipped.
//
// Every click that sends a request registers `waitForResponse` first. Moving
// between the wizard's steps sends an open `step` PATCH; that is expected and
// isn't waited for.

const TIMEOUT = SERVER_START_MS + 120_000;

// The exact strings of spec v3 D9 and D3, copied byte for byte.
const REFUSED = "لا يمكن تنفيذ هذا الإجراء لأن العيادة في وضع القراءة فقط.";
const BANNER =
  "العيادة في وضع القراءة فقط لأن اشتراكها غير نشط. كل البيانات متاحة للاطلاع ويمكن إكمال الجلسات المفتوحة، لكن لا يمكن إضافة مرضى أو جلسات أو معالجين جدد ولا استخدام الذكاء الاصطناعي.";
const OWNER = "لإعادة تفعيل الاشتراك تواصل مع فريق مدى.";
const SUBSCRIPTION_LINK = "عرض الاشتراك والفواتير";
const REFUSAL = { error: "clinic_read_only", message: REFUSED };

const DIALOGUE = "المريض يشكو من ألم في أسفل الظهر منذ أسبوعين ويزداد عند الجلوس الطويل";

/** Launches Chromium per D10. */
async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #131 test.\n" +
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

/** A browser page with the session token as the mada_session cookie. The browser is closed in a deferred cleanup. */
async function openPage({ server, defer }: Ctx, token: string, browser?: Browser): Promise<{ page: Page; browser: Browser; ctx: BrowserContext }> {
  const b = browser ?? (await launchBrowser());
  if (browser === undefined) defer(() => b.close());
  const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addCookies([{ name: "mada_session", value: token, url: server.base }]);
  return { page: await ctx.newPage(), browser: b, ctx };
}

/** A setup request that must answer `status`; returns its JSON. */
async function must(server: Server, method: string, url: string, cookie: string, status: number, body?: unknown) {
  const res = await request(server.base, method, url, { cookie, body });
  if (res.status !== status) throw new Error(`setup: ${method} ${url} answered ${res.status} ${JSON.stringify(res.body)}, not ${status}`);
  return res.body as { patient: { id: string }; session: { id: string; handoutToken: string } };
}

const BANNER_SEL = "[data-read-only-banner]";
const OWNER_SEL = "[data-read-only-owner]";

/** What the page shows of the banner right now, without waiting. */
async function bannerOf(page: Page) {
  const banner = page.locator(BANNER_SEL);
  const owner = page.locator(OWNER_SEL);
  const first = page.locator(`${BANNER_SEL} p`).first();
  const count = await banner.count();
  return {
    banners: count,
    visible: count > 0 ? await banner.first().isVisible() : false,
    "first p": (await page.locator(`${BANNER_SEL} p`).count()) > 0 ? await first.textContent() : null,
    owners: await owner.count(),
    "owner text": (await owner.count()) > 0 ? await owner.first().textContent() : null,
    links: await page.locator(`${BANNER_SEL} a`).count(),
    "link path": await linkPath(page),
  };
}

/** The path of the banner's first link's href, or null when there is none. */
async function linkPath(page: Page): Promise<string | null> {
  const link = page.locator(`${BANNER_SEL} a`);
  if ((await link.count()) === 0) return null;
  const href = await link.first().getAttribute("href");
  return href === null ? null : new URL(href, page.url()).pathname;
}

const NO_BANNER = { banners: 0, visible: false, "first p": null, owners: 0, "owner text": null, links: 0, "link path": null };
const BANNER_FOR_OWNER = {
  banners: 1,
  visible: true,
  "first p": BANNER,
  owners: 1,
  "owner text": `${OWNER} ${SUBSCRIPTION_LINK}`,
  links: 1,
  "link path": "/subscription",
};
const BANNER_FOR_THERAPIST = { banners: 1, visible: true, "first p": BANNER, owners: 0, "owner text": null, links: 0, "link path": null };

/** Waits up to `ms` for `selector`'s text to be `want` somewhere on the page; never throws. */
async function waitForText(page: Page, selector: string, want: string, ms = 8000) {
  await page
    .waitForFunction(([sel, text]) => [...document.querySelectorAll(sel)].some((e) => e.textContent?.trim() === text), [selector, want] as const, {
      timeout: ms,
    })
    .catch(() => {});
}

const where = (page: Page) => `current URL ${page.url()}`;

describe("#131 read-only mode in the browser", () => {
  it(
    "RC1: a read_only clinic shows its banner to every staff page load, the owner line to owners only, never on the handout, and not once the clinic is comped again",
    () =>
      withServerOnFreshDb(async (ctx) => {
        // Done-when "all staff see why in a banner" (D9).
        // On main there is no banner element on /dashboard.
        const { db, server } = ctx;
        const o1 = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
        const t1 = await signIn(server.base, db, { clinicId: "c1", role: "therapist" });
        const patient = (await must(server, "POST", "/api/patients", o1.cookie, 201, { name: "مريض اختبار", caseKey: "back" })).patient.id;
        const session = (await must(server, "POST", "/api/sessions", o1.cookie, 201, { patientId: patient })).session;
        await flip(db, "c1", "read_only");

        const owner = await openPage(ctx, o1.token);
        const therapist = await openPage(ctx, t1.token, owner.browser);

        const seen: Record<string, unknown> = {};
        const want: Record<string, unknown> = {};
        const note = (label: string, got: unknown, expected: unknown) => {
          seen[label] = got;
          want[label] = expected;
        };

        await owner.page.goto(`${server.base}/dashboard`);
        note("o1 on /dashboard", await bannerOf(owner.page), BANNER_FOR_OWNER);
        await owner.page.goto(`${server.base}/staff`);
        note("o1 on /staff", await bannerOf(owner.page), BANNER_FOR_OWNER);
        await therapist.page.goto(`${server.base}/patients`);
        note("t1 on /patients", await bannerOf(therapist.page), BANNER_FOR_THERAPIST);
        await owner.page.goto(`${server.base}/h/${session.handoutToken}`);
        note("the handout while read_only", await bannerOf(owner.page), NO_BANNER);

        await flip(db, "c1", "comped");
        await owner.page.goto(`${server.base}/dashboard`);
        note("o1 on /dashboard after the flip to comped", await bannerOf(owner.page), NO_BANNER);
        await therapist.page.goto(`${server.base}/patients`);
        note("t1 on /patients after the flip to comped", await bannerOf(therapist.page), NO_BANNER);

        expect(seen, `${where(owner.page)}; ${where(therapist.page)}`).toEqual(want);
      }),
    TIMEOUT,
  );

  it(
    "RC2: with c1 read_only, the add-patient form, the start-session button and the add-therapist drawer each show exactly the refusal in Arabic, and nothing is added",
    () =>
      withServerOnFreshDb(async (ctx) => {
        // Done-when "every refused write shows a clear Arabic reason" (D10).
        // On main the toast says the patient was added.
        const { db, server } = ctx;
        const o1 = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
        const patient = (await must(server, "POST", "/api/patients", o1.cookie, 201, { name: "مريض قائم", caseKey: "back" })).patient.id;
        await flip(db, "c1", "read_only");
        const { page } = await openPage(ctx, o1.token);

        const respond = (method: string, pathname: string) =>
          page.waitForResponse((r) => new URL(r.url()).pathname === pathname && r.request().method() === method, { timeout: 15_000 });
        const count = async (sql: string, params: unknown[] = []) => (await db.query(sql, params))[0].n as number;
        const patientsBefore = await count(`SELECT count(*)::int AS n FROM patients WHERE clinic_id = 'c1'`);
        const sessionsBefore = await count(`SELECT count(*)::int AS n FROM sessions WHERE clinic_id = 'c1'`);
        const toast = page.locator('.toast[role="status"]');
        const toastText = async () => ((await toast.count()) > 0 ? await toast.first().textContent() : null);

        const seen: Record<string, unknown> = {};
        const want: Record<string, unknown> = {};
        const note = (label: string, got: unknown, expected: unknown) => {
          seen[label] = got;
          want[label] = expected;
        };

        // (1) The add-patient form.
        await page.goto(`${server.base}/patients`);
        await page.locator(".toolbar").getByRole("button", { name: "مريض جديد" }).click({ timeout: 10_000 });
        await page.locator(".drawer input[type=text]").first().fill("مريض جديد", { timeout: 10_000 });
        const [saved] = await Promise.all([
          respond("POST", "/api/patients"),
          page.locator(".drawer").getByRole("button", { name: "حفظ المريض" }).click({ timeout: 10_000 }),
        ]);
        await waitForText(page, '.toast[role="status"]', REFUSED);
        note("(1) the form's answer", saved.status(), 403);
        note("(1) the toast", await toastText(), REFUSED);
        note(
          "(1) patients added",
          (await count(`SELECT count(*)::int AS n FROM patients WHERE clinic_id = 'c1'`)) - patientsBefore,
          0,
        );

        // (2) Start a session from the patient's page.
        await page.goto(`${server.base}/patients/${patient}`);
        const [started] = await Promise.all([
          respond("POST", "/api/sessions"),
          page.getByRole("button", { name: "بدء جلسة سريرية" }).click({ timeout: 15_000 }),
        ]);
        await waitForText(page, '.toast[role="status"]', REFUSED);
        note("(2) the start button's answer", started.status(), 403);
        note("(2) the toast", await toastText(), REFUSED);
        note("(2) still on the patient's page", new URL(page.url()).pathname, `/patients/${patient}`);
        note(
          "(2) sessions added",
          (await count(`SELECT count(*)::int AS n FROM sessions WHERE clinic_id = 'c1'`)) - sessionsBefore,
          0,
        );

        // (3) Add a therapist on /staff.
        await page.goto(`${server.base}/staff`);
        await page.locator(".toolbar").getByRole("button", { name: "إضافة معالج" }).click({ timeout: 15_000 });
        await page.locator(".drawer #staff-name").fill("معالج جديد", { timeout: 10_000 });
        await page.locator(".drawer #staff-identifier").fill("new-therapist@rc2.test", { timeout: 10_000 });
        const [added] = await Promise.all([
          respond("POST", "/api/staff"),
          page.locator(".drawer").getByRole("button", { name: "إضافة", exact: true }).click({ timeout: 10_000 }),
        ]);
        const alert = page.locator('.drawer [role="alert"]');
        await alert.first().waitFor({ state: "visible", timeout: 10_000 }).catch(() => {});
        note("(3) the drawer's answer", added.status(), 403);
        note("(3) the drawer's alert", (await alert.count()) > 0 ? await alert.first().textContent() : null, REFUSED);
        note("(3) accounts added", await count(`SELECT count(*)::int AS n FROM staff WHERE email = 'new-therapist@rc2.test'`), 0);

        expect(seen, where(page)).toEqual(want);
      }),
    TIMEOUT,
  );

  it(
    "RC3: with c1 read_only, the suggest, exercise-search and report actions on a draft each show exactly the refusal in their own error line, are answered 403 with the exact body, and change no column of the draft",
    () =>
      withServerOnFreshDb(async (ctx) => {
        // Done-when "every AI action is refused with a clear reason" (D5, D10).
        // On main each shows its old error (the model key is empty), not the
        // refusal, and answers 503 or 502.
        const { db, server } = ctx;
        const o1 = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
        const patient = (await must(server, "POST", "/api/patients", o1.cookie, 201, { name: "مريض اختبار", caseKey: "back" })).patient.id;
        const draft = (await must(server, "POST", "/api/sessions", o1.cookie, 201, { patientId: patient })).session.id;
        // A non-empty dialogue, or the suggest button is disabled (StepAssess).
        await must(server, "PATCH", `/api/sessions/${draft}`, o1.cookie, 200, { dialogue: DIALOGUE });
        const columns = async () => (await db.query(`SELECT "suggestedDx", report FROM sessions WHERE id = $1`, [draft]))[0];
        await flip(db, "c1", "read_only");
        const columnsBefore = await columns();
        const { page } = await openPage(ctx, o1.token);

        /** Clicks, and gives the answer to the POST that the click sends. */
        const act = async (pathname: string, click: () => Promise<void>) => {
          const [res] = await Promise.all([
            page.waitForResponse((r) => new URL(r.url()).pathname === pathname && r.request().method() === "POST", { timeout: 15_000 }),
            click(),
          ]);
          await waitForText(page, ".status-line", REFUSED);
          const texts = (await page.locator(".status-line").allTextContents()).map((t) => t.trim());
          return {
            status: res.status(),
            body: await res.json().catch(() => null),
            "status lines with exactly the refusal": texts.filter((t) => t === REFUSED).length,
            "other status lines": texts.filter((t) => t !== REFUSED),
          };
        };
        const EXPECTED = { status: 403, body: REFUSAL, "status lines with exactly the refusal": 1, "other status lines": [] };

        await page.goto(`${server.base}/session?id=${draft}`);
        const suggestButton = page.locator("button", { hasText: "اقتراح ملخّص وانطباع من الحوار" });
        await suggestButton.waitFor({ state: "visible", timeout: 15_000 });
        const suggested = await act(`/api/sessions/${draft}/suggest`, () => suggestButton.click({ timeout: 10_000 }));

        await page.locator(".wiz-step", { hasText: "الخطة والتمارين" }).click({ timeout: 10_000 });
        await page.locator('input[placeholder="مثال: تقوية عضلات لوح الكتف"]').fill("تقوية عضلات الظهر", { timeout: 10_000 });
        const searched = await act("/api/exercises", () =>
          page.getByRole("button", { name: "اقترح", exact: true }).click({ timeout: 10_000 }),
        );

        await page.locator(".wiz-step", { hasText: "التقرير" }).click({ timeout: 10_000 });
        const reported = await act("/api/report", () => page.getByRole("button", { name: "توليد التقرير" }).click({ timeout: 10_000 }));

        expect(
          { "suggest": suggested, "exercise search": searched, "report": reported, "the draft's columns": await columns() },
          where(page),
        ).toEqual({ suggest: EXPECTED, "exercise search": EXPECTED, report: EXPECTED, "the draft's columns": columnsBefore });
      }),
    TIMEOUT,
  );
});
