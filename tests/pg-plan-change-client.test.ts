import { rmSync } from "node:fs";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, createTestDb, makeDataDir, migrate, signIn, startServer, withCleanup, type Server, type TestDb } from "./pg/harness.mjs";

// T22 of #141 (Change seats or plan), part 141c-0, in a real browser against
// `next start` on a fresh database with the fake provider and a fixed clock,
// written before the implementation, in a separate session, from the approved
// spec (v3). PR 141c-0 ships it with no app code, so it is red on main by design,
// until 141c merges.
//
// What it does on main:
//  - the flow test: /subscription has no change form, so `[data-change-preview]`
//    is missing (the first read is null, not the no-change text) and the first
//    action, filling `#change-seats`, times out.
//  - the layout test: at 390 px the page has no `[data-change]` and no submit
//    button (counts 0, wanted 1), though the scroll, RTL and Latin checks hold.
//
// The state: a clinic pays a real checkout (3 seats) for its token, the founder
// (as admin, cause `founder`, with a reason) puts its period at [S, E], two
// therapists make 3 used, and `setClock(T0)` replaces public.billing_now() in
// this test's own database. S = 2026-02-28T21:00:00Z (Riyadh 1 March),
// E = 2026-03-31T21:00:00Z (Riyadh 1 April), D = 31; T0 = 2026-03-11T07:00:00Z,
// d = 21. Accounts are signed in with SQL (`signIn`) and the token handed to
// the browser as the mada_session cookie. The browser is playwright's bundled
// Chromium, else the installed Google Chrome, else the test fails with both
// errors and the fix. It is never skipped. Elements are found by their
// `data-change-*` attributes (never `data-plan`, which #138's client test counts)
// and by id, never by a role name, since an Arabic verb labels several controls.

const TIMEOUT = SERVER_START_MS + 300_000;
const STEP = 15_000;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const REASON = "اختبار";
const S = "2026-02-28T21:00:00Z";
const T0 = "2026-03-11T07:00:00Z";

// The exact Arabic strings of the spec (D14, T22), copied literally.
const NO_CHANGE = "هذه خطتك وعدد مقاعدك الحاليان.";
const MONTHLY_FIVE = "المبلغ الشهري: ٧٥٠.٠٠ ر.س";
const CHANGE_NOW_TEXT =
  "يُطبَّق التغيير فور نجاح الدفع. المبلغ المستحق الآن عن بقية الفترة الحالية (الأيام المتبقية: ٢١ من ٣١): ٢٠٣.٢٣ ر.س";
const CHANGE_LATER_TEXT = "يُطبَّق التغيير عند تجديد الاشتراك في ١ أبريل ٢٠٢٦، وتبقى خطتك ومقاعدك الحالية حتى ذلك الحين.";
const PAY_DUE_NOTE = "تدفع في صفحة مزوّد الدفع، وتُحفظ البطاقة التي تدفع بها بدلاً من البطاقة الحالية لتجديد الاشتراك القادم.";
const CHANGE_NOW_BUTTON = "ادفع وطبّق التغيير الآن";
const CHANGE_LATER_BUTTON = "جدولة التغيير عند التجديد";
const SCHEDULED_WILL_GO = "أي تغيير جديد يلغي التغيير المجدول الحالي.";
const SEATS_OVER_3_1 =
  "عدد الحسابات النشطة (٣) أكبر من عدد المقاعد الجديد (١). لن يُوقَف أي حساب، لكن لن تتمكن من إضافة معالج أو إعادة تفعيل حساب حتى توقف الحسابات الزائدة.";
const SCHEDULED_INDIVIDUAL = "تغيير مجدول: ابتداءً من ١ أبريل ٢٠٢٦ تصبح الخطة الفردي وعدد المقاعد ١.";
const OUTCOME_PAID = "تم الدفع وأصبح الاشتراك نشطاً.";
const INVOICE_TOTAL = "٢٠٣.٢٣ ر.س";

type Ctx = { db: TestDb; server: Server; defer: (cleanup: () => unknown) => void };
type Login = { cookie: string; token: string; staffId: string };

/** Launches Chromium, as the other browser tests do. */
async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #141 test.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

/** A browser page with the session token as the mada_session cookie, at `width` x `height`. */
async function openPage({ server, defer }: Ctx, token: string, opts: { width?: number; height?: number } = {}): Promise<{ page: Page; browser: Browser; ctx: BrowserContext }> {
  const b = await launchBrowser();
  defer(() => b.close());
  const ctx = await b.newContext({ viewport: { width: opts.width ?? 1280, height: opts.height ?? 900 } });
  await ctx.addCookies([{ name: "mada_session", value: token, url: server.base }]);
  return { page: await ctx.newPage(), browser: b, ctx };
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
    ["individual", 1, "الفردي", 20000, 1, 1, 30, [], true, true],
    ["clinic", 1, "العيادة", 12000, 2, 6, null, dashboard, false, true],
    ["clinic", 2, "العيادة", 15000, 2, 10, null, dashboard, true, true],
    ["enterprise", 1, "المؤسسات", 50000, 2, 50, null, dashboard, true, false],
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

/** The founder's hand edit, as admin, in one transaction, with a reason. */
async function founder(db: TestDb, clinicId: string, set: string) {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
    await client.query(`UPDATE subscriptions SET reason = $1, ${set} WHERE clinic_id = $2`, [REASON, clinicId]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/** Replaces public.billing_now() as admin in this test's own database. Never later than the real now. */
async function setClock(db: TestDb, iso: string): Promise<void> {
  if (!/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(iso)) throw new Error(`setClock: not an instant: ${iso}`);
  if (Date.parse(iso) > Date.now()) throw new Error(`setClock: ${iso} is after the real now`);
  await db.query(
    `CREATE OR REPLACE FUNCTION public.billing_now() RETURNS timestamptz LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$ BEGIN RETURN '${iso}'::timestamptz; END $$`,
  );
}

/** One request with the session cookie; JSON in, status and JSON out. */
async function api(server: Server, method: string, urlPath: string, o: { cookie?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (o.cookie) headers.cookie = o.cookie;
  if (o.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(server.base + urlPath, {
    method,
    headers,
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, text, json, location: res.headers.get("location") };
}

/** Active clinic ka with 3 seats and 3 used: a real checkout for the token, the period [S, E], two therapists, then the clock at T0. */
async function readyClinic(ctx: Ctx, id: string): Promise<Login> {
  const { db, server } = ctx;
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [id, `عيادة اختبار ${id}`, CREATED_AT]);
  const owner = await signIn(server.base, db, { clinicId: id, role: "owner" });
  const started = await api(server, "POST", "/api/subscription/checkout", { cookie: owner.cookie, body: { planCode: "clinic", seats: 3 } });
  expect(started.status, `${id}: start ${started.text.slice(0, 120)}`).toBe(200);
  const payId = new URL((started.json as { redirectUrl: string }).redirectUrl).searchParams.get("id") ?? "";
  const done = await api(server, "POST", "/api/payments/simulate", { cookie: owner.cookie, body: { action: "complete", paymentId: payId, outcome: "succeed" } });
  expect(done.status, `${id}: complete ${done.text.slice(0, 120)}`).toBe(200);
  const back = await api(server, "GET", `/api/subscription/checkout/return?id=${encodeURIComponent(payId)}`);
  const to = new URL(back.location ?? "", server.base);
  expect({ status: back.status, to: to.pathname + to.search }, `${id}: the return`).toEqual({ status: 303, to: "/subscription?checkout=paid" });
  await api(server, "POST", "/api/payments/simulate", { cookie: owner.cookie, body: { action: "webhooks" } });
  await founder(db, id, `current_period_start = '${S}', current_period_end = '2026-03-31T21:00:00Z'`);
  await signIn(server.base, db, { clinicId: id, role: "therapist" });
  await signIn(server.base, db, { clinicId: id, role: "therapist" });
  await setClock(db, T0);
  return owner;
}

/** The exact textContent of the first element matching `selector`, or null when there is none (no waiting). */
async function textOf(page: Page, selector: string): Promise<string | null> {
  const loc = page.locator(selector);
  return (await loc.count()) > 0 ? ((await loc.first().textContent()) ?? "").trim() : null;
}

/** Waits until the first element matching `selector` has the whole text `expected`, then returns it. */
async function waitForText(page: Page, selector: string, expected: string): Promise<void> {
  await page.locator(selector).filter({ hasText: expected }).first().waitFor({ timeout: STEP });
}

const SUBMIT = "[data-change-submit]";
const PREVIEW = "[data-change-preview]";

describe("the owner's plan or seat change in the browser (#141)", () => {
  it(
    "T22: the owner sees the no-change preview and a disabled button, sets 5 seats and sees the total, the prorated amount, the payment note and the pay-now button, double-clicks, pays on the simulator and sees 5 seats and a 203.23 invoice; then chooses individual (seats clamp to 1, the later preview, the over-limit line), schedules it, undoes it, and 11 seats disables the button",
    () =>
      withPaymentsServer(async (ctx) => {
        // Done-when 1, 2 and 3. On main there is no change form.
        const { db, server } = ctx;
        const owner = await readyClinic(ctx, "ka");
        const { page } = await openPage(ctx, owner.token);
        const seen: Record<string, unknown> = {};
        const wanted: Record<string, unknown> = {};
        const note = (label: string, got: unknown, expected: unknown) => {
          seen[label] = got;
          wanted[label] = expected;
        };
        /** A step that never finds its element is noted, so the answers before it are still compared. */
        const step = async (label: string, fn: () => Promise<void>) => {
          try {
            await fn();
            note(label, "no error", "no error");
          } catch (e) {
            note(label, (e as Error).message.split("\n")[0], "no error");
          }
        };

        // (a) On load: the same plan and seats, so nothing to change.
        await page.goto(`${server.base}/subscription`);
        await page.waitForLoadState("networkidle");
        note(
          "(a) on load",
          { forms: await page.locator("[data-change]").count(), preview: await textOf(page, PREVIEW), "button disabled": (await page.locator(SUBMIT).count()) > 0 ? await page.locator(SUBMIT).first().isDisabled() : null },
          { forms: 1, preview: NO_CHANGE, "button disabled": true },
        );

        // (b) 5 seats: the amount of the rest of the period.
        await step("(b) set 5 seats", async () => {
          await page.locator("#change-seats").fill("5", { timeout: STEP });
          await waitForText(page, "[data-change-total]", MONTHLY_FIVE);
          await waitForText(page, PREVIEW, CHANGE_NOW_TEXT);
        });
        note(
          "(b) with 5 seats",
          {
            total: await textOf(page, "[data-change-total]"),
            preview: await textOf(page, PREVIEW),
            note: await textOf(page, "[data-change-note]"),
            button: await textOf(page, SUBMIT),
            "button disabled": (await page.locator(SUBMIT).count()) > 0 ? await page.locator(SUBMIT).first().isDisabled() : null,
            over: await page.locator("[data-change-over]").count(),
          },
          { total: MONTHLY_FIVE, preview: CHANGE_NOW_TEXT, note: PAY_DUE_NOTE, button: CHANGE_NOW_BUTTON, "button disabled": false, over: 0 },
        );

        // (c) The double click, the simulator, the paid page.
        await step("(c) pay", async () => {
          await page.locator(SUBMIT).first().dblclick({ timeout: STEP });
          await page.waitForURL(/\/subscription\?checkout=pending/, { timeout: STEP });
          await page.waitForLoadState("networkidle");
          await page.locator('[data-simulate="succeed"]').first().click({ timeout: STEP });
          await page.waitForURL(/\/subscription\?checkout=paid/, { timeout: STEP });
          await page.locator('[data-billing="checkout-outcome"]').first().waitFor({ timeout: STEP });
        });
        const totals = await page.locator("[data-billing-invoice] [data-field=\"total\"]").allTextContents();
        note(
          "(c) after paying",
          {
            outcome: await textOf(page, '[data-billing="checkout-outcome"]'),
            "seats paid": await textOf(page, '[data-billing="seats-paid"]'),
            "invoice rows totalling 203.23": totals.filter((t) => t.trim() === INVOICE_TOTAL).length,
          },
          { outcome: OUTCOME_PAID, "seats paid": "٥", "invoice rows totalling 203.23": 1 },
        );
        note(
          "(c) db",
          {
            changes: (await db.query(`SELECT kind, to_seats FROM subscription_changes WHERE clinic_id = 'ka' ORDER BY id`)).map((r) => `${r.kind} ${r.to_seats}`),
            checkouts: (
              await db.query(
                `SELECT count(*)::int AS n FROM subscription_checkouts c JOIN subscription_changes ch ON ch.invoice_number = c.invoice_number AND ch.clinic_id = c.clinic_id WHERE c.clinic_id = 'ka'`,
              )
            )[0].n,
            subscription: (await db.query(`SELECT seats, status FROM subscriptions WHERE clinic_id = 'ka'`))[0],
          },
          { changes: ["immediate 5"], checkouts: 1, subscription: { seats: 5, status: "active" } },
        );

        // (d) Individual: the seats clamp to 1, the change waits for the renewal date, and 3 accounts are over it.
        await step("(d) choose individual", async () => {
          await page.goto(`${server.base}/subscription`);
          await page.waitForLoadState("networkidle");
          await page.locator('[data-change-plan="individual"]').first().check({ timeout: STEP });
          await waitForText(page, PREVIEW, CHANGE_LATER_TEXT);
        });
        note(
          "(d) individual",
          {
            seats: (await page.locator("#change-seats").count()) > 0 ? await page.locator("#change-seats").first().inputValue() : null,
            preview: await textOf(page, PREVIEW),
            over: await textOf(page, "[data-change-over]"),
            replaces: await page.locator("[data-change-replaces]").count(),
            note: await page.locator("[data-change-note]").count(),
            button: await textOf(page, SUBMIT),
          },
          { seats: "1", preview: CHANGE_LATER_TEXT, over: SEATS_OVER_3_1, replaces: 0, note: 0, button: CHANGE_LATER_BUTTON },
        );

        // (e) Submit: the page comes back with the scheduled line. Undo: it is gone.
        await step("(e) schedule", async () => {
          await page.locator(SUBMIT).first().click({ timeout: STEP });
          await page.locator('[data-billing="scheduled"]').first().waitFor({ timeout: STEP });
        });
        note(
          "(e) scheduled",
          { line: await textOf(page, '[data-billing="scheduled"]'), "undo button": (await page.locator("[data-change-undo]").count()) > 0 },
          { line: SCHEDULED_INDIVIDUAL, "undo button": true },
        );
        await step("(e) a new choice says it replaces the schedule", async () => {
          await page.waitForLoadState("networkidle");
          await page.locator("#change-seats").fill("4", { timeout: STEP });
          await page.locator("[data-change-replaces]").first().waitFor({ timeout: STEP });
        });
        note("(e) replaces", await textOf(page, "[data-change-replaces]"), SCHEDULED_WILL_GO);
        await step("(e) undo", async () => {
          await page.locator("[data-change-undo]").first().click({ timeout: STEP });
          await page.waitForFunction(() => document.querySelectorAll('[data-billing="scheduled"]').length === 0 && document.querySelectorAll("[data-change-undo]").length === 0, null, { timeout: STEP });
        });
        note(
          "(e) after undo",
          {
            line: await page.locator('[data-billing="scheduled"]').count(),
            "undo button": await page.locator("[data-change-undo]").count(),
            changes: (await db.query(`SELECT kind FROM subscription_changes WHERE clinic_id = 'ka' ORDER BY id`)).map((r) => r.kind),
          },
          { line: 0, "undo button": 0, changes: ["immediate", "scheduled", "undo"] },
        );

        // (f) 11 seats is more than the plan holds: the button is off.
        await step("(f) 11 seats", async () => {
          await page.waitForLoadState("networkidle");
          await page.locator('[data-change-plan="clinic"]').first().check({ timeout: STEP });
          await page.locator("#change-seats").fill("11", { timeout: STEP });
          await page.waitForFunction(() => (document.querySelector("[data-change-submit]") as HTMLButtonElement | null)?.disabled === true, null, { timeout: STEP });
        });
        note("(f) 11 seats", { "button disabled": (await page.locator(SUBMIT).count()) > 0 ? await page.locator(SUBMIT).first().isDisabled() : null }, { "button disabled": true });

        expect(seen, where(page)).toEqual(wanted);
      }),
    TIMEOUT,
  );

  it(
    "T22: at 390 px the change form has no sideways scroll, its button is inside the screen, the document is Arabic RTL and the subscription page holds no Latin text",
    () =>
      withPaymentsServer(async (ctx) => {
        const { server } = ctx;
        const owner = await readyClinic(ctx, "kd");
        const { page } = await openPage(ctx, owner.token, { width: 390, height: 844 });

        await page.goto(`${server.base}/subscription`);
        await page.waitForLoadState("networkidle");
        const measured = await page.evaluate(() => {
          const w = window.innerWidth;
          const view = document.querySelector(".view");
          const form = document.querySelector("[data-change]");
          const outside = [...document.querySelectorAll("[data-change], [data-change] input, [data-change] button, [data-change-submit]")]
            .map((e) => ({ t: e.nodeName + " " + (e.textContent ?? "").trim().slice(0, 30), r: e.getBoundingClientRect() }))
            .filter((x) => x.r.left < 0 || x.r.right > w + 0.5)
            .map((x) => `${x.t} left ${x.r.left} right ${x.r.right}`);
          return {
            noSidewaysScroll: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
            dir: document.documentElement.getAttribute("dir"),
            lang: document.documentElement.getAttribute("lang"),
            forms: document.querySelectorAll("[data-change]").length,
            radios: document.querySelectorAll("[data-change-plan]").length,
            submits: document.querySelectorAll("[data-change-submit]").length,
            dataPlan: document.querySelectorAll("[data-plan]").length,
            outside,
            latin: [...(view === null ? [] : [view]), ...(form === null ? [] : [form])].flatMap((e) => (e.textContent ?? "").match(/[A-Za-z]+/g) ?? []),
          };
        });

        expect(measured, where(page)).toEqual({
          noSidewaysScroll: true,
          dir: "rtl",
          lang: "ar",
          forms: 1,
          radios: 2,
          submits: 1,
          dataPlan: 0,
          outside: [],
          latin: [],
        });
      }),
    TIMEOUT,
  );
});
