import { rmSync } from "node:fs";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, createTestDb, makeDataDir, migrate, signIn, startServer, withCleanup, type Server, type TestDb } from "./pg/harness.mjs";

// T26 of #140 (Failed payments: retries, grace and recovery), part 140c-0, in a
// real browser against `next start` on a fresh database with the fake provider,
// written before the implementation, in a separate session, from the approved
// spec (v3.1). PR 140c-0 ships it with no app code, so it is red on main by
// design, until 140c merges.
//
// What it does on main:
//  - the flow test: there is no `[data-past-due-banner]` on /dashboard (the
//    owner's banner count is 0, not 1), and /subscription has no pay button, so
//    the click never finds `[data-pay-due-button]`.
//  - the layout test: at 390 px the page has no banner and no pay form (counts
//    0, wanted 1), though the scroll, RTL and Latin checks hold.
//
// The state is made as the API tests make it, with REAL time: a clinic pays
// through checkout (3 seats), the founder (as admin, cause `founder`, with a
// reason) puts its period at [E - 1 month, E] with E = today's Riyadh midnight
// minus 2 days, `charge_outcomes ["decline"]` is queued and the renewals route is
// POSTed once: the clinic is past_due. Accounts are signed in with SQL
// (`signIn`) and the token handed to the browser as the mada_session cookie.
//
// The expected days are computed here, not by lib/subscription.ts: the Riyadh
// calendar date of E + 14 days minus the Riyadh calendar date of the moment,
// read just before and just after the page load; either is accepted, so a
// midnight crossing can't flake the test. The Arabic strings are copied from
// the spec as literal characters. The browser: playwright's bundled Chromium,
// else the installed Google Chrome, else the test fails with both errors and
// the fix. It is never skipped.

const TIMEOUT = SERVER_START_MS + 240_000;
const STEP = 15_000;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const REASON = "اختبار";
const SECRET = "s".repeat(40);
const CLINIC_PRICE = 15000;
const SEATS = 3;

const DAY = 86_400_000;
const RIYADH = 3 * 3_600_000;
const ARABIC_DIGITS = "٠١٢٣٤٥٦٧٨٩";
const toAr = (n: number | string) => String(n).replace(/\d/g, (d) => ARABIC_DIGITS[Number(d)]);

const PAST_DUE_ENDED = "لم يكتمل دفع اشتراك العيادة وانتهت مهلة السداد. ستصبح العيادة في وضع القراءة فقط.";
const PAST_DUE_OWNER = "لسداد المبلغ المستحق أو تغيير البطاقة:";
const SUBSCRIPTION_LINK = "عرض الاشتراك والفواتير";
const PAY_BUTTON_TEXT = "ادفع ٤٥٠.٠٠ ر.س";
const OUTCOME_PAID = "تم الدفع وأصبح الاشتراك نشطاً.";
const STATUS_ACTIVE = "نشط";
/** The banner's first line for n days left; zero or less is the ended line. */
const pastDueText = (n: number) => (n >= 1 ? `لم يكتمل دفع اشتراك العيادة. الأيام المتبقية قبل وضع القراءة فقط: ${toAr(n)}.` : PAST_DUE_ENDED);

/** The Riyadh calendar date of an instant, as a day number. */
const riyadhDay = (ms: number) => Math.floor((ms + RIYADH) / DAY);
/** Days from `now` to E + 14 days, by Riyadh dates. */
const graceLeft = (end: number, now: number) => riyadhDay(end + 14 * DAY) - riyadhDay(now);

const BANNER = "[data-past-due-banner]";
const OWNER_LINE = "[data-past-due-owner]";
const strip = (s: string) => s.replace(/\s+/g, "");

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
        "could not launch a browser for the #140 test.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

/** A browser page with the session token as the mada_session cookie, at `width` x `height`. */
async function openPage({ server, defer }: Ctx, token: string, opts: { browser?: Browser; width?: number; height?: number } = {}): Promise<{ page: Page; browser: Browser; ctx: BrowserContext }> {
  const b = opts.browser ?? (await launchBrowser());
  if (opts.browser === undefined) defer(() => b.close());
  const ctx = await b.newContext({ viewport: { width: opts.width ?? 1280, height: opts.height ?? 900 } });
  await ctx.addCookies([{ name: "mada_session", value: token, url: server.base }]);
  return { page: await ctx.newPage(), browser: b, ctx };
}

const where = (...pages: Page[]) => pages.map((p) => `current URL ${p.url()}`).join("; ");

/** The fake-provider server on a fresh database with the plans seeded, with the renewals secret. */
function withPaymentsServer(fn: (ctx: Ctx) => Promise<void>): Promise<void> {
  return withCleanup(async (defer) => {
    const db = await createTestDb();
    defer(db.drop);
    const dataDir = makeDataDir();
    defer(() => rmSync(dataDir, { recursive: true, force: true }));
    const server = await startServer({
      dataDir,
      env: { DATABASE_URL: db.url, MADA_PAYMENTS: "fake", RAILWAY_ENVIRONMENT_NAME: "", MADA_RENEWALS_SECRET: SECRET + "\n" },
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
    ["individual", 1, "خطة فردية ١٤٠", 20000, 1, 1, 30, [], true, true],
    ["clinic", 1, "خطة عيادة قديمة ١٤٠", 12000, 2, 10, null, dashboard, false, true],
    ["clinic", 2, "خطة عيادة ١٤٠", CLINIC_PRICE, 2, 10, null, dashboard, true, true],
    ["enterprise", 1, "خطة مؤسسات ١٤٠", 50000, 2, 50, null, dashboard, true, false],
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

/** E for k: today's Riyadh midnight minus k days, as SQL. */
const riyadhMidnightMinus = (k: number) => `(((now() AT TIME ZONE 'Asia/Riyadh')::date::timestamp AT TIME ZONE 'Asia/Riyadh') - interval '${k} days')`;
const atE = (k: number) => `current_period_start = (${riyadhMidnightMinus(k)} - interval '1 month'), current_period_end = ${riyadhMidnightMinus(k)}`;

/** A subscription's end as epoch milliseconds. */
async function endOf(db: TestDb, clinicId: string): Promise<number> {
  const r = await db.query(`SELECT floor(extract(epoch FROM current_period_end) * 1000)::float8 AS e FROM subscriptions WHERE clinic_id = $1`, [clinicId]);
  return r[0].e as number;
}

/** One request with the session cookie; JSON in, status and JSON out. */
async function api(server: Server, method: string, urlPath: string, o: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...o.headers };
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

/** A clinic that pays for the clinic plan, 3 seats, through checkout. Returns the owner's sign-in. */
async function payClinic(ctx: Ctx, id: string) {
  const { db, server } = ctx;
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [id, `عيادة اختبار ${id}`, CREATED_AT]);
  const owner = await signIn(server.base, db, { clinicId: id, role: "owner" });
  const started = await api(server, "POST", "/api/subscription/checkout", { cookie: owner.cookie, body: { planCode: "clinic", seats: SEATS } });
  expect(started.status, `${id}: start ${started.text.slice(0, 120)}`).toBe(200);
  const payId = new URL((started.json as { redirectUrl: string }).redirectUrl).searchParams.get("id") ?? "";
  const done = await api(server, "POST", "/api/payments/simulate", { cookie: owner.cookie, body: { action: "complete", paymentId: payId, outcome: "succeed" } });
  expect(done.status, `${id}: complete ${done.text.slice(0, 120)}`).toBe(200);
  const back = await api(server, "GET", `/api/subscription/checkout/return?id=${encodeURIComponent(payId)}`);
  const to = new URL(back.location ?? "", server.base);
  expect({ status: back.status, to: to.pathname + to.search }, `${id}: the return`).toEqual({ status: 303, to: "/subscription?checkout=paid" });
  await api(server, "POST", "/api/payments/simulate", { cookie: owner.cookie, body: { action: "webhooks" } });
  return owner;
}

/** A paid clinic whose renewal date was 2 days ago and whose renewal was declined once: past_due. */
async function pastDueClinic(ctx: Ctx, id: string) {
  const { db, server } = ctx;
  const owner = await payClinic(ctx, id);
  await founder(db, id, atE(2));
  const queued = await api(server, "POST", "/api/payments/simulate", { cookie: owner.cookie, body: { action: "charge_outcomes", outcomes: ["decline"] } });
  expect(queued.status, `${id}: charge_outcomes`).toBe(200);
  const ran = await api(server, "POST", "/api/payments/renewals", { headers: { authorization: `Bearer ${SECRET}` } });
  expect({ status: ran.status, past_due: ((ran.json as { counts?: { past_due?: number } } | null)?.counts ?? {}).past_due }, `${id}: the renewal pass`).toEqual({ status: 200, past_due: 1 });
  await api(server, "POST", "/api/payments/simulate", { cookie: owner.cookie, body: { action: "webhooks" } });
  expect((await db.query(`SELECT status FROM subscriptions WHERE clinic_id = $1`, [id]))[0].status, `${id}: past_due`).toBe("past_due");
  return owner;
}

/** What the page shows of the past-due banner right now, without waiting. */
async function bannerOf(page: Page) {
  const banner = page.locator(BANNER);
  const owner = page.locator(OWNER_LINE);
  const count = await banner.count();
  const links = page.locator(`${BANNER} a`);
  const href = (await links.count()) > 0 ? await links.first().getAttribute("href") : null;
  return {
    banners: count,
    visible: count > 0 ? await banner.first().isVisible() : false,
    text: count > 0 ? strip((await banner.first().textContent()) ?? "") : null,
    owners: await owner.count(),
    "owner text": (await owner.count()) > 0 ? ((await owner.first().textContent()) ?? "").replace(/\s+/g, " ").trim() : null,
    links: await links.count(),
    "link path": href === null ? null : new URL(href, page.url()).pathname,
  };
}

const NO_BANNER = { banners: 0, visible: false, text: null, owners: 0, "owner text": null, links: 0, "link path": null };

/** Loads `url`, and gives the banner with the clock read just before and just after, so both days are accepted. */
async function loadAndRead(page: Page, url: string, end: number) {
  const before = Date.now();
  await page.goto(url);
  const shown = await bannerOf(page);
  const after = Date.now();
  return { shown, accepted: [...new Set([graceLeft(end, before), graceLeft(end, after)])].map(pastDueText) };
}

describe("the past-due banner and paying the renewal in the browser (#140)", () => {
  it(
    "T26: a past_due clinic shows its days left to every staff page load and the owner line with one link to owners only, an active clinic shows nothing, and the owner double-clicks pay, lands on pending, clicks the successful-payment button, sees the paid outcome and the active status, and after a reload no banner",
    () =>
      withPaymentsServer(async (ctx) => {
        // Done-when 1 and 4. On main there is no [data-past-due-banner] on /dashboard.
        const { db, server } = ctx;
        const owner = await pastDueClinic(ctx, "ka");
        const therapist = await signIn(server.base, db, { clinicId: "ka", role: "therapist" });
        const active = await payClinic(ctx, "kc");
        const end = await endOf(db, "ka");

        const o = await openPage(ctx, owner.token);
        const t = await openPage(ctx, therapist.token, { browser: o.browser });
        const a = await openPage(ctx, active.token, { browser: o.browser });

        const seen: Record<string, unknown> = {};
        const wanted: Record<string, unknown> = {};
        const note = (label: string, got: unknown, expected: unknown) => {
          seen[label] = got;
          wanted[label] = expected;
        };
        /** Notes a banner whose text may be any of `accepted`, with the owner line as given. */
        const noteBanner = (label: string, read: { shown: Awaited<ReturnType<typeof bannerOf>>; accepted: string[] }, ownerLine: boolean) => {
          const { text, ...rest } = read.shown;
          const options = read.accepted.map((x) => strip(ownerLine ? `${x}${PAST_DUE_OWNER}${SUBSCRIPTION_LINK}` : x));
          note(label, { ...rest, "text in the accepted set": text !== null && options.includes(text) }, {
            banners: 1,
            visible: true,
            owners: ownerLine ? 1 : 0,
            "owner text": ownerLine ? `${PAST_DUE_OWNER} ${SUBSCRIPTION_LINK}` : null,
            links: ownerLine ? 1 : 0,
            "link path": ownerLine ? "/subscription" : null,
            "text in the accepted set": true,
          });
        };

        noteBanner("(a) the owner on /dashboard", await loadAndRead(o.page, `${server.base}/dashboard`, end), true);
        noteBanner("(b) the therapist on /patients", await loadAndRead(t.page, `${server.base}/patients`, end), false);
        await a.page.goto(`${server.base}/dashboard`);
        note("(c) the active clinic's owner on /dashboard", await bannerOf(a.page), NO_BANNER);

        // (d) The owner pays: a double click on the button, the pending page, the successful-payment button.
        // A step that never finds its element is noted, so the answers above are still compared.
        await o.page.goto(`${server.base}/subscription`);
        await o.page.waitForLoadState("networkidle");
        const payButton = o.page.locator("[data-pay-due] [data-pay-due-button]");
        note(
          "(d) the pay form",
          { forms: await o.page.locator("[data-pay-due]").count(), button: (await payButton.count()) > 0 ? await payButton.first().textContent() : null },
          { forms: 1, button: PAY_BUTTON_TEXT },
        );
        try {
          await payButton.first().dblclick({ timeout: STEP });
          await o.page.waitForURL(/\/subscription\?checkout=pending/, { timeout: STEP });
          await o.page.waitForLoadState("networkidle");
          await o.page.locator('[data-simulate="succeed"]').first().click({ timeout: STEP });
          await o.page.waitForURL(/\/subscription\?checkout=paid/, { timeout: STEP });
          await o.page.locator('[data-billing="checkout-outcome"]').first().waitFor({ timeout: STEP });
          note("(d) the flow", "no error", "no error");
          note(
            "(d) after paying",
            {
              outcome: await o.page.locator('[data-billing="checkout-outcome"]').first().textContent(),
              status: await o.page.locator('[data-billing="status"]').first().textContent(),
              "pay forms": await o.page.locator("[data-pay-due]").count(),
            },
            { outcome: OUTCOME_PAID, status: STATUS_ACTIVE, "pay forms": 0 },
          );
        } catch (e) {
          note("(d) the flow", (e as Error).message.split("\n")[0], "no error");
        }
        note(
          "(d) db",
          {
            subscription: (await db.query(`SELECT status FROM subscriptions WHERE clinic_id = 'ka'`))[0],
            "checkout rows on the renewal invoice": (
              await db.query(
                `SELECT count(*)::int AS n FROM subscription_checkouts c JOIN subscription_renewals r ON r.invoice_number = c.invoice_number AND r.clinic_id = c.clinic_id WHERE c.clinic_id = 'ka'`,
              )
            )[0].n,
            period: (await db.query(`SELECT (current_period_start = to_timestamp($1::float8 / 1000.0)) AS starts_at_e FROM subscriptions WHERE clinic_id = 'ka'`, [end]))[0],
          },
          { subscription: { status: "active" }, "checkout rows on the renewal invoice": 1, period: { starts_at_e: true } },
        );

        // (e) After a reload there is no banner.
        await o.page.reload();
        note("(e) the owner after a reload", await bannerOf(o.page), NO_BANNER);
        await t.page.goto(`${server.base}/patients`);
        note("(e) the therapist after a load", await bannerOf(t.page), NO_BANNER);

        expect(seen, `${where(o.page, t.page, a.page)}; ${await o.page.title()}`).toEqual(wanted);
      }),
    TIMEOUT,
  );

  it(
    "T26: at 390 px the past_due banner and the pay form have no sideways scroll, the pay button is inside the screen, the document is Arabic RTL and the banner and the subscription page hold no Latin text",
    () =>
      withPaymentsServer(async (ctx) => {
        const { server } = ctx;
        const owner = await pastDueClinic(ctx, "kd");
        const { page } = await openPage(ctx, owner.token, { width: 390, height: 844 });

        const measure = () =>
          page.evaluate(() => {
            const w = window.innerWidth;
            const view = document.querySelector(".view");
            const banner = document.querySelector("[data-past-due-banner]");
            const outside = [...document.querySelectorAll("[data-past-due-banner], [data-pay-due], [data-pay-due-button]")]
              .map((e) => ({ t: (e.getAttribute("data-pay-due-button") === null ? e.nodeName : "button") + " " + (e.textContent ?? "").trim().slice(0, 30), r: e.getBoundingClientRect() }))
              .filter((x) => x.r.left < 0 || x.r.right > w + 0.5)
              .map((x) => `${x.t} left ${x.r.left} right ${x.r.right}`);
            return {
              noSidewaysScroll: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
              dir: document.documentElement.getAttribute("dir"),
              lang: document.documentElement.getAttribute("lang"),
              banners: document.querySelectorAll("[data-past-due-banner]").length,
              payForms: document.querySelectorAll("[data-pay-due]").length,
              payButtons: document.querySelectorAll("[data-pay-due-button]").length,
              outside,
              latin: [...(banner === null ? [] : [banner]), ...(view === null ? [] : [view])].flatMap((e) => (e.textContent ?? "").match(/[A-Za-z]+/g) ?? []),
            };
          });

        await page.goto(`${server.base}/dashboard`);
        const dashboard = await measure();
        await page.goto(`${server.base}/subscription`);
        const subscription = await measure();

        expect({ dashboard, subscription }, where(page)).toEqual({
          dashboard: { noSidewaysScroll: true, dir: "rtl", lang: "ar", banners: 1, payForms: 0, payButtons: 0, outside: [], latin: [] },
          subscription: { noSidewaysScroll: true, dir: "rtl", lang: "ar", banners: 1, payForms: 1, payButtons: 1, outside: [], latin: [] },
        });
      }),
    TIMEOUT,
  );
});
