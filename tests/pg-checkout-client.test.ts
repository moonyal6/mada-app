import { rmSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, createTestDb, makeDataDir, migrate, request, signIn, startServer, withCleanup, type Server, type TestDb } from "./pg/harness.mjs";

// T26 of #138 (Start a paid plan), in a real browser against `next start` on
// a fresh database with the fake provider, written before the implementation,
// in a separate session, from the approved spec (v3). PR 138c-0 ships it with
// no app code. 138a and 138b (the migration and the routes) are on main.
//
// Red on main, and why: there is no form on /subscription, so
//  - T26 pay flow: the clinic plan radio `[data-plan="clinic"]` is missing and
//    the pay button never appears, so the first action times out.
//  - T26 decline flow: the same.
//  - T26 layout: the 390 px page has no pay button and no `data-plan` radio
//    (counts 0, wanted 1 and 2), though its scroll, RTL and Latin checks hold.
//
// One server on a fresh database (`MADA_PAYMENTS: "fake"`,
// `RAILWAY_ENVIRONMENT_NAME: ""`). Plans are seeded as admin: individual v1
// (1 to 1 seats), clinic v1 retired and clinic v2 active (2 to 10 seats),
// enterprise v1 (not public). Accounts are signed in with SQL (`signIn`) and
// the token handed to the browser as the mada_session cookie. The browser is
// playwright's bundled Chromium, else the installed Google Chrome, else the
// test fails with both errors and the fix. It is never skipped. The Arabic
// strings are copied from the spec's table.

const TIMEOUT = SERVER_START_MS + 180_000;
const STEP = 15_000;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const PLAN_CLINIC = "خطة عيادة ١٣٨";
const PLAN_INDIVIDUAL = "خطة فردية ١٣٨";

const PAY_BUTTON = "ادفع وابدأ الاشتراك";
const SIMULATE_SUCCEED = "دفع ناجح";
const SIMULATE_DECLINE = "رفض البطاقة";
const OUTCOME_PAID = "تم الدفع وأصبح الاشتراك نشطاً.";
const OUTCOME_DECLINED = "لم يكتمل الدفع: رُفضت البطاقة. لم يتغير شيء في اشتراكك، ويمكنك المحاولة مرة أخرى.";
const STATUS_ACTIVE = "نشط";
const STATUS_TRIALING = "فترة تجريبية";
const INVOICE_PAID = "مدفوعة";
const NO_CARD = "لا توجد بطاقة محفوظة.";

/** 3 seats at 150.00. The total only shows once the form has hydrated and the choice has been made. */
const MONTHLY_THREE = "٤٥٠.٠٠ ر.س";

const ARABIC_DIGITS = "٠١٢٣٤٥٦٧٨٩";
const toAr = (n: number | string) => String(n).replace(/\d/g, (d) => ARABIC_DIGITS[Number(d)]);

type Ctx = { db: TestDb; server: Server; defer: (cleanup: () => unknown) => void };

/** Launches Chromium, as the other browser tests do. */
async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #138 test.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

/** A browser page with the session token as the mada_session cookie, at `width` x `height`. */
async function openPage({ server, defer }: Ctx, token: string, opts: { browser?: Browser; width?: number; height?: number } = {}) {
  const b = opts.browser ?? (await launchBrowser());
  if (opts.browser === undefined) defer(() => b.close());
  const context = await b.newContext({ viewport: { width: opts.width ?? 1280, height: opts.height ?? 900 } });
  await context.addCookies([{ name: "mada_session", value: token, url: server.base }]);
  return { page: await context.newPage(), browser: b };
}

const where = (...pages: Page[]) => pages.map((p) => `current URL ${p.url()}`).join("; ");

/** The fake-provider server on a fresh database with the plans seeded. */
function withPaymentsServer(fn: (ctx: Ctx) => Promise<void>): Promise<void> {
  return withCleanup(async (defer) => {
    const db = await createTestDb();
    defer(db.drop);
    const dataDir = makeDataDir();
    defer(() => rmSync(dataDir, { recursive: true, force: true }));
    const server = await startServer({
      dataDir,
      env: { DATABASE_URL: db.url, MADA_PAYMENTS: "fake", RAILWAY_ENVIRONMENT_NAME: "" },
    });
    defer(server.stop);
    await migrate(server.base);
    await seedPlans(db);
    await fn({ db, server, defer });
  });
}

async function seedPlans(db: TestDb) {
  const dashboard = ["impact_dashboard"];
  // code, version, name, price, min, max, allowance, features, active, public
  const rows: [string, number, string, number, number, number, number | null, string[], boolean, boolean][] = [
    ["individual", 1, PLAN_INDIVIDUAL, 9000, 1, 1, 50, [], true, true],
    ["clinic", 1, "خطة عيادة قديمة ١٣٨", 7000, 2, 10, null, dashboard, false, true],
    ["clinic", 2, PLAN_CLINIC, 15000, 2, 10, null, dashboard, true, true],
    ["enterprise", 1, "خطة مؤسسات ١٣٨", 20000, 2, 10, null, dashboard, true, false],
  ];
  for (const [code, version, name, price, min, max, allowance, features, active, isPublic] of rows) {
    await db.query(
      `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats,
                         report_allowance_per_seat, features, active, public, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[], $10, $11, $12)`,
      [code, version, name, `${code} ${version}`, price, min, max, allowance, features, active, isPublic, CREATED_AT],
    );
  }
}

async function addClinic(db: TestDb, id: string) {
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [id, `عيادة ${id}`, CREATED_AT]);
}

/** The exact textContent of the first element matching `selector`, or null when there is none (no waiting). */
async function textOf(page: Page, selector: string): Promise<string | null> {
  const loc = page.locator(selector);
  return (await loc.count()) > 0 ? await loc.first().textContent() : null;
}

/** Chooses the clinic plan with 3 seats and presses pay as the owner would, twice quickly. */
async function chooseClinicThreeAndDoubleClick(page: Page, base: string) {
  await page.goto(`${base}/subscription`);
  // `goto` resolves at load, before the client form hydrates: wait for the network to settle, then for the choice to take effect.
  await page.waitForLoadState("networkidle");
  await page.locator('[data-plan="clinic"]').first().check({ timeout: STEP });
  await page.locator('input[type="number"]').first().fill("3", { timeout: STEP });
  await page.getByText(`المبلغ الشهري: ${MONTHLY_THREE}`).first().waitFor({ timeout: STEP });
  await page.getByRole("button", { name: PAY_BUTTON }).dblclick({ timeout: STEP });
}

describe("the owner's checkout in the browser (#138)", () => {
  it(
    "T26: the owner chooses the clinic plan with 3 seats and double-clicks pay, lands on the pending page, and clicks the successful-payment button: paid outcome, active status, card line, paid invoice, one invoice and one checkout",
    () =>
      withPaymentsServer(async (ctx) => {
        const { db, server } = ctx;
        const o1 = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
        const { page } = await openPage(ctx, o1.token);

        await chooseClinicThreeAndDoubleClick(page, server.base);
        await page.waitForURL(/\/subscription\?checkout=pending/, { timeout: STEP });
        const pending = new URL(page.url());
        const seen: Record<string, unknown> = {
          "pending: path": pending.pathname,
          "pending: checkout": pending.searchParams.get("checkout"),
          "pending: has a payment id": (pending.searchParams.get("payment") ?? "").length > 0,
          "pending: the succeed button": await textOf(page, '[data-simulate="succeed"]'),
          "pending: the decline button": await textOf(page, '[data-simulate="decline"]'),
        };

        await page.waitForLoadState("networkidle");
        await page.locator('[data-simulate="succeed"]').first().click({ timeout: STEP });
        await page.waitForURL(/\/subscription\?checkout=paid/, { timeout: STEP });
        await page.locator('[data-billing="checkout-outcome"]').first().waitFor({ timeout: STEP });

        const year = new Date().getUTCFullYear() + 3;
        seen["paid: outcome"] = await textOf(page, '[data-billing="checkout-outcome"]');
        seen["paid: status"] = await textOf(page, '[data-billing="status"]');
        seen["paid: card"] = await textOf(page, '[data-billing="card"]');
        seen["paid: invoice rows"] = await page.locator("[data-billing-invoice]").count();
        seen["paid: the invoice row says paid"] = ((await textOf(page, "[data-billing-invoice]")) ?? "").includes(INVOICE_PAID);
        seen["paid: the form is gone"] = await page.locator('[data-plan="clinic"]').count();

        const invoices = await db.query(`SELECT count(*)::int AS n, min(total_halalas)::int AS total, min(status) AS status FROM subscription_invoices WHERE clinic_id = 'c1'`);
        const checkouts = await db.query(`SELECT count(*)::int AS n, min(seats)::int AS seats, min(plan_code) AS plan FROM subscription_checkouts WHERE clinic_id = 'c1'`);
        const sub = await db.query(`SELECT status, plan_code, seats FROM subscriptions WHERE clinic_id = 'c1'`);
        seen["db: invoices"] = invoices[0];
        seen["db: checkouts"] = checkouts[0];
        seen["db: subscription"] = sub[0];

        expect(seen, where(page)).toEqual({
          "pending: path": "/subscription",
          "pending: checkout": "pending",
          "pending: has a payment id": true,
          "pending: the succeed button": SIMULATE_SUCCEED,
          "pending: the decline button": SIMULATE_DECLINE,
          "paid: outcome": OUTCOME_PAID,
          "paid: status": STATUS_ACTIVE,
          "paid: card": `فيزا تنتهي بـ ١١١١، صالحة حتى ١٢/${toAr(year)}`,
          "paid: invoice rows": 1,
          "paid: the invoice row says paid": true,
          "paid: the form is gone": 0,
          "db: invoices": { n: 1, total: 45000, status: "paid" },
          "db: checkouts": { n: 1, seats: 3, plan: "clinic" },
          "db: subscription": { status: "active", plan_code: "clinic", seats: 3 },
        });
      }),
    TIMEOUT,
  );

  it(
    "T26: a second clinic's owner clicks the card-declined button: the declined text, the status unchanged, no card",
    () =>
      withPaymentsServer(async (ctx) => {
        const { db, server } = ctx;
        await addClinic(db, "c2");
        const o2 = await signIn(server.base, db, { clinicId: "c2", role: "owner" });
        const { page } = await openPage(ctx, o2.token);

        await chooseClinicThreeAndDoubleClick(page, server.base);
        await page.waitForURL(/\/subscription\?checkout=pending/, { timeout: STEP });
        await page.waitForLoadState("networkidle");
        await page.locator('[data-simulate="decline"]').first().click({ timeout: STEP });
        await page.waitForURL(/\/subscription\?checkout=declined/, { timeout: STEP });
        await page.locator('[data-billing="checkout-outcome"]').first().waitFor({ timeout: STEP });

        const sub = await db.query(`SELECT status, plan_code FROM subscriptions WHERE clinic_id = 'c2'`);
        const attempts = await db.query(`SELECT status, failure_code FROM subscription_invoice_attempts WHERE clinic_id = 'c2'`);
        expect(
          {
            outcome: await textOf(page, '[data-billing="checkout-outcome"]'),
            status: await textOf(page, '[data-billing="status"]'),
            card: await textOf(page, '[data-billing="card"]'),
            "the form is still offered": (await page.locator('[data-plan="clinic"]').count()) > 0,
            "db: subscription": sub[0],
            "db: attempts": attempts,
          },
          where(page),
        ).toEqual({
          outcome: OUTCOME_DECLINED,
          status: STATUS_TRIALING,
          card: NO_CARD,
          "the form is still offered": true,
          "db: subscription": { status: "trialing", plan_code: null },
          "db: attempts": [{ status: "failed", failure_code: "card_declined" }],
        });
      }),
    TIMEOUT,
  );

  it(
    "T26: at 390 px the form and the pending page have no sideways scroll, the pay button is inside the screen, the document is Arabic RTL and holds no Latin text",
    () =>
      withPaymentsServer(async (ctx) => {
        const { db, server } = ctx;
        const o1 = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
        const paymentId = await (async () => {
          const res = await request(server.base, "POST", "/api/subscription/checkout", {
            body: { planCode: "clinic", seats: 3 },
            cookie: o1.cookie,
          });
          expect(res.status, `starting a checkout: ${JSON.stringify(res.body)}`).toBe(200);
          return new URL(res.body.redirectUrl).searchParams.get("id") as string;
        })();
        const { page } = await openPage(ctx, o1.token, { width: 390, height: 844 });

        const measure = () =>
          page.evaluate(() => {
            const w = window.innerWidth;
            const view = document.querySelector(".view");
            const pay = [...document.querySelectorAll("button")].filter((b) => (b.textContent ?? "").includes("ادفع وابدأ الاشتراك"));
            const outside = [...document.querySelectorAll("button, [data-simulate]")]
              .map((e) => ({ t: (e.textContent ?? "").trim().slice(0, 30), r: e.getBoundingClientRect() }))
              .filter((x) => x.r.left < 0 || x.r.right > w)
              .map((x) => `${x.t} left ${x.r.left} right ${x.r.right}`);
            return {
              noSidewaysScroll: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
              dir: document.documentElement.getAttribute("dir"),
              lang: document.documentElement.getAttribute("lang"),
              hasPlans: document.querySelectorAll("[data-plan]").length >= 2,
              payButtons: pay.length,
              simulate: document.querySelectorAll("[data-simulate]").length,
              outside,
              latin: view === null ? null : ((view.textContent ?? "").match(/[A-Za-z]+/g) ?? []),
            };
          });

        await page.goto(`${server.base}/subscription`);
        const form = await measure();
        await page.goto(`${server.base}/subscription?checkout=pending&payment=${encodeURIComponent(paymentId)}`);
        const pending = await measure();

        expect({ form, pending }, where(page)).toEqual({
          form: { noSidewaysScroll: true, dir: "rtl", lang: "ar", hasPlans: true, payButtons: 1, simulate: 0, outside: [], latin: [] },
          pending: { noSidewaysScroll: true, dir: "rtl", lang: "ar", hasPlans: true, payButtons: 1, simulate: 2, outside: [], latin: [] },
        });
      }),
    TIMEOUT,
  );
});
