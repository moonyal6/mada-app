import { rmSync } from "node:fs";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, createTestDb, makeDataDir, migrate, signIn, startServer, withCleanup, type Server, type TestDb } from "./pg/harness.mjs";

// T21 of #142 (Cancel a subscription), part 142c-0, in a real browser against
// `next start` on a fresh database with the fake provider and a fixed clock,
// written before the implementation, in a separate session, from the approved
// spec (v2). PR 142c-0 ships it with no app code, so it is red on main by design,
// until 142c merges.
//
// What it does on main: /subscription has no `[data-cancel]`, so the first read
// (the cancel card's submit button count) is 0, not 1, and the first action,
// clicking `[data-cancel-submit]`, times out. The same flow runs at 1280 px
// (desktop) and at 390 px; the 390 px test also measures the layout (no sideways
// scroll, the card and its buttons inside the screen, Arabic RTL, no Latin text),
// where on main the card and the buttons count 0.
//
// The state: a clinic pays a real checkout (3 seats) for its token, the founder
// (as admin, cause `founder`, with a reason) puts its period at [S, E], two
// therapists make 3 used, and `setClock(T0)` replaces public.billing_now() in
// this test's own database. S = 2026-02-28T21:00:00Z (Riyadh 1 March),
// E = 2026-03-31T21:00:00Z (Riyadh 1 April); T0 = 2026-03-11T07:00:00Z. Accounts
// are signed in with SQL (`signIn`) and the token handed to the browser as the
// mada_session cookie. The browser is playwright's bundled Chromium, else the
// installed Google Chrome, else the test fails with both errors and the fix. It
// is never skipped. Elements are found by their `data-cancel*` attributes only
// (never by a role name: the Arabic words for cancel label several controls,
// and never `data-change*` or `data-plan`). A request log (every POST the page
// makes) proves the latch, and a window marker proves each reload.

const TIMEOUT = SERVER_START_MS + 300_000;
const STEP = 15_000;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const REASON = "اختبار";
const S = "2026-02-28T21:00:00Z";
const T0 = "2026-03-11T07:00:00Z";

// The exact Arabic strings of D12 and #137, copied literally.
const CANCEL_BUTTON = "إلغاء الاشتراك";
const CANCEL_CONFIRM = "تأكيد إلغاء الاشتراك";
const CANCEL_BACK = "رجوع";
const UNDO_CANCEL_BUTTON = "التراجع عن الإلغاء";
const CANCEL_NOT_ALLOWED = "لا يمكن إلغاء الاشتراك في حالته الحالية. حدّث الصفحة.";
const STATUS_ACTIVE = "نشط";
const STATUS_CANCELLED = "ملغى";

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
        "could not launch a browser for the #142 test.\n" +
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

const CARD = "[data-cancel]";
const SUBMIT = "[data-cancel-submit]";
const CONFIRM = "[data-cancel-confirm]";
const BACK = "[data-cancel-back]";
const UNDO = "[data-cancel-undo]";
const ERROR = "[data-cancel-error]";
const STATUS = '[data-billing="status"]';

const CANCEL_PATH = "/api/subscription/cancel";
const UNDO_PATH = "/api/subscription/cancel/undo";

const count = (page: Page, selector: string) => page.locator(selector).count();

/** Records the path of every POST the page makes. */
function logPosts(page: Page): string[] {
  const posts: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST") posts.push(new URL(r.url()).pathname);
  });
  return posts;
}

const postsTo = (posts: string[], p: string) => posts.filter((x) => x === p).length;

/** Measures the cancel card and what is inside it, against the width of the screen. */
async function measure(page: Page) {
  return page.evaluate(() => {
    const w = window.innerWidth;
    const view = document.querySelector(".view");
    const card = document.querySelector("[data-cancel]");
    const outside = [...document.querySelectorAll("[data-cancel], [data-cancel] button")]
      .map((e) => ({ t: e.nodeName + " " + (e.textContent ?? "").trim().slice(0, 30), r: e.getBoundingClientRect() }))
      .filter((x) => x.r.left < 0 || x.r.right > w + 0.5)
      .map((x) => `${x.t} left ${x.r.left} right ${x.r.right}`);
    return {
      noSidewaysScroll: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      dir: document.documentElement.getAttribute("dir"),
      lang: document.documentElement.getAttribute("lang"),
      cards: document.querySelectorAll("[data-cancel]").length,
      submits: document.querySelectorAll("[data-cancel-submit]").length,
      confirms: document.querySelectorAll("[data-cancel-confirm]").length,
      backs: document.querySelectorAll("[data-cancel-back]").length,
      outside,
      latin: [...(view === null ? [] : [view]), ...(card === null ? [] : [card])].flatMap((e) => (e.textContent ?? "").match(/[A-Za-z]+/g) ?? []),
    };
  });
}

describe("the owner's cancel and undo in the browser (#142)", () => {
  for (const [label, width, height] of [
    ["desktop", 1280, 900],
    ["390 px", 390, 844],
  ] as const) {
    it(
      `T21 (${label}): the submit button opens the confirm and back buttons and back restores it; a double-click on confirm sends one POST and the reloaded page shows the undo button; undo sends one POST and the page shows the submit button and the status نشط; a 409 shows the error and the button works again`,
      () =>
        withPaymentsServer(async (ctx) => {
          // On main there is no cancel card.
          const { db, server } = ctx;
          const owner = await readyClinic(ctx, "ka");
          const { page } = await openPage(ctx, owner.token, { width, height });
          const posts = logPosts(page);
          const seen: Record<string, unknown> = {};
          const wanted: Record<string, unknown> = {};
          const note = (key: string, got: unknown, expected: unknown) => {
            seen[key] = got;
            wanted[key] = expected;
          };
          /** A step that never finds its element is noted, so the answers before it are still compared. */
          const step = async (key: string, fn: () => Promise<void>) => {
            try {
              await fn();
              note(key, "no error", "no error");
            } catch (e) {
              note(key, (e as Error).message.split("\n")[0], "no error");
            }
          };
          /** Marks the document, so a later read can tell whether the page was reloaded. */
          const mark = () => page.evaluate(() => ((window as unknown as { __cancelMark?: number }).__cancelMark = 1));
          const marked = () => page.evaluate(() => (window as unknown as { __cancelMark?: number }).__cancelMark === 1);

          // (a) On load: the card with its submit button only.
          await page.goto(`${server.base}/subscription`);
          await page.waitForLoadState("networkidle");
          note(
            "(a) on load",
            { cards: await count(page, CARD), submits: await count(page, SUBMIT), "submit text": await textOf(page, SUBMIT), confirms: await count(page, CONFIRM), backs: await count(page, BACK), undo: await count(page, UNDO), status: await textOf(page, STATUS) },
            { cards: 1, submits: 1, "submit text": CANCEL_BUTTON, confirms: 0, backs: 0, undo: 0, status: STATUS_ACTIVE },
          );

          // (b) The submit button opens the confirm step, and back restores the submit button.
          await step("(b) submit", async () => {
            await page.locator(SUBMIT).first().click({ timeout: STEP });
            await page.locator(CONFIRM).first().waitFor({ timeout: STEP });
          });
          note(
            "(b) the confirm step",
            { submits: await count(page, SUBMIT), confirm: await textOf(page, CONFIRM), back: await textOf(page, BACK), "confirm enabled": (await count(page, CONFIRM)) > 0 ? await page.locator(CONFIRM).first().isEnabled() : null },
            { submits: 0, confirm: CANCEL_CONFIRM, back: CANCEL_BACK, "confirm enabled": true },
          );
          await step("(b) back", async () => {
            await page.locator(BACK).first().click({ timeout: STEP });
            await page.locator(SUBMIT).first().waitFor({ timeout: STEP });
          });
          note("(b) after back", { submits: await count(page, SUBMIT), confirms: await count(page, CONFIRM), backs: await count(page, BACK), posts: posts.length }, { submits: 1, confirms: 0, backs: 0, posts: 0 });

          // (c) Submit, then a double-click on confirm: one POST, a reload, the undo button.
          await step("(c) confirm", async () => {
            await page.locator(SUBMIT).first().click({ timeout: STEP });
            await page.locator(CONFIRM).first().waitFor({ timeout: STEP });
            await mark();
            await page.locator(CONFIRM).first().dblclick({ timeout: STEP });
            await page.locator(UNDO).first().waitFor({ timeout: STEP });
            await page.waitForLoadState("networkidle");
          });
          note(
            "(c) after cancelling",
            {
              "cancel POSTs": postsTo(posts, CANCEL_PATH),
              reloaded: !(await marked().catch(() => false)),
              "undo text": await textOf(page, UNDO),
              submits: await count(page, SUBMIT),
              status: await textOf(page, STATUS),
              db: (await db.query(`SELECT s.status, (SELECT count(*)::int FROM subscription_cancellations c WHERE c.clinic_id = s.clinic_id) AS cancels FROM subscriptions s WHERE s.clinic_id = 'ka'`))[0],
            },
            { "cancel POSTs": 1, reloaded: true, "undo text": UNDO_CANCEL_BUTTON, submits: 0, status: STATUS_CANCELLED, db: { status: "cancelled", cancels: 1 } },
          );

          // (d) Undo: one POST, a reload, the submit button and the active status.
          await step("(d) undo", async () => {
            await mark();
            await page.locator(UNDO).first().click({ timeout: STEP });
            await page.locator(SUBMIT).first().waitFor({ timeout: STEP });
            await page.waitForLoadState("networkidle");
          });
          note(
            "(d) after undoing",
            {
              "undo POSTs": postsTo(posts, UNDO_PATH),
              "cancel POSTs": postsTo(posts, CANCEL_PATH),
              reloaded: !(await marked().catch(() => false)),
              submits: await count(page, SUBMIT),
              undo: await count(page, UNDO),
              status: await textOf(page, STATUS),
              db: (await db.query(`SELECT status FROM subscriptions WHERE clinic_id = 'ka'`))[0],
            },
            { "undo POSTs": 1, "cancel POSTs": 1, reloaded: true, submits: 1, undo: 0, status: STATUS_ACTIVE, db: { status: "active" } },
          );

          // (e) The founder sets past_due before confirm: a 409, the error, and the button works again.
          await step("(e) submit again", async () => {
            await page.locator(SUBMIT).first().click({ timeout: STEP });
            await page.locator(CONFIRM).first().waitFor({ timeout: STEP });
          });
          await founder(db, "ka", `status = 'past_due'`);
          await step("(e) confirm, refused", async () => {
            await page.locator(CONFIRM).first().click({ timeout: STEP });
            await page.locator(ERROR).first().waitFor({ timeout: STEP });
          });
          note(
            "(e) the error",
            {
              text: await textOf(page, ERROR),
              role: (await count(page, ERROR)) > 0 ? await page.locator(ERROR).first().getAttribute("role") : null,
              "cancel POSTs": postsTo(posts, CANCEL_PATH),
              "confirm enabled": (await count(page, CONFIRM)) > 0 ? await page.locator(CONFIRM).first().isEnabled() : null,
              db: (await db.query(`SELECT status FROM subscriptions WHERE clinic_id = 'ka'`))[0],
            },
            { text: CANCEL_NOT_ALLOWED, role: "alert", "cancel POSTs": 2, "confirm enabled": true, db: { status: "past_due" } },
          );
          await step("(e) confirm, again", async () => {
            const second = page.waitForRequest((r) => r.method() === "POST" && new URL(r.url()).pathname === CANCEL_PATH, { timeout: STEP });
            second.catch(() => undefined); // a click that fails first must not leave this rejection unhandled
            await page.locator(CONFIRM).first().click({ timeout: STEP });
            await second;
          });
          note("(e) after the retry", { "cancel POSTs": postsTo(posts, CANCEL_PATH), "undo POSTs": postsTo(posts, UNDO_PATH) }, { "cancel POSTs": 3, "undo POSTs": 1 });

          expect(seen, where(page)).toEqual(wanted);
        }),
      TIMEOUT,
    );
  }

  it(
    "T21 (390 px layout): the cancel card and its confirm and back buttons have no sideways scroll and sit inside the screen, the document is Arabic RTL and the page holds no Latin text",
    () =>
      withPaymentsServer(async (ctx) => {
        // On main there is no cancel card: the card and the buttons count 0.
        const { server } = ctx;
        const owner = await readyClinic(ctx, "kd");
        const { page } = await openPage(ctx, owner.token, { width: 390, height: 844 });
        await page.goto(`${server.base}/subscription`);
        await page.waitForLoadState("networkidle");

        const first = await measure(page);
        let second: Awaited<ReturnType<typeof measure>> | string;
        try {
          await page.locator(SUBMIT).first().click({ timeout: STEP });
          await page.locator(CONFIRM).first().waitFor({ timeout: STEP });
          second = await measure(page);
        } catch (e) {
          second = (e as Error).message.split("\n")[0];
        }

        const base = { noSidewaysScroll: true, dir: "rtl", lang: "ar", cards: 1, outside: [] as string[], latin: [] as string[] };
        expect({ first, second }, where(page)).toEqual({
          first: { ...base, submits: 1, confirms: 0, backs: 0 },
          second: { ...base, submits: 0, confirms: 1, backs: 1 },
        });
      }),
    TIMEOUT,
  );
});
