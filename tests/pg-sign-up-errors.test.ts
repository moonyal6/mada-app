import { rmSync } from "node:fs";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  SERVER_START_MS,
  createTestDb,
  makeDataDir,
  migrate,
  startServer,
  type Server,
  type TestDb,
} from "./pg/harness.mjs";

// T9–T13 and T15 of #273 (Sign-up screens): errors, recovery and layout,
// through `next start` and a real browser, written before the implementation,
// in a separate session, from the approved spec (v2). PR 273-0 ships them with
// no app code, so all of them are red on main by design, until 273a merges:
// /signup is 404.
//
// One database, one `next start` and one browser serve this file, so it runs in
// parallel with the other #273 browser file. Each browser context has its own
// X-Real-IP and each test its own email. The server runs with an empty
// RAILWAY_ENVIRONMENT_NAME, which selects the log sender: codes are read from
// its log. No fixed sleeps, and time is never slept through: rows are aged as
// admin.
//
// The browser (pg-signed-out-client's D10): playwright's bundled Chromium
// headless shell, else the installed Google Chrome, else the file fails. It is
// never skipped.
//
// The helpers are duplicated in the other #273 browser file, on purpose.

const TIMEOUT = 150_000;
/** Every wait for a page state, a request or a response: short, so a red test fails fast. */
const WAIT = { timeout: 10_000 };

// The spec's Arabic strings, byte for byte.
const SEND_CODE = "إرسال الرمز";
const CREATE = "إنشاء العيادة";
const RESEND = "إرسال رمز جديد";
const RESENT = "أرسلنا رمزاً جديداً. الرمز السابق لم يعد يصلح.";
const RELOAD = "تحديث الصفحة";
const SIGN_IN_LINK = "تسجيل الدخول";
const ERRORS = {
  termsNotAccepted: "للمتابعة، وافق على شروط الاستخدام وسياسة الخصوصية.",
  invalidCode:
    "الرمز غير صحيح أو انتهت صلاحيته. تحقّق منه أو أرسل رمزاً جديداً. وإن كان لديك حساب بهذا البريد، فسجّل الدخول.",
  tooManyAttempts: "محاولات خاطئة كثيرة. انتظر ربع ساعة، ثم أرسل رمزاً جديداً.",
  termsOutdated: "تغيّرت شروط الاستخدام أو سياسة الخصوصية. حدّث الصفحة، ثم اقرأهما ووافق عليهما.",
  tooManyRequests: "طلبت رموزاً كثيرة. انتظر ربع ساعة ثم أعد المحاولة.",
  senderUnavailable: "تعذّر إرسال الرمز حالياً. حاول لاحقاً.",
  network: "تعذّر الاتصال. تحقّق من الشبكة وأعد المحاولة.",
  generic: "حدث خطأ. أعد المحاولة.",
};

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
        "could not launch a browser for the #273 test.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

/** A new X-Real-IP for each browser context, so no test uses up another's cap. */
let ipCount = 0;
const nextIp = () => `10.74.0.${++ipCount}`;

/** Runs `fn` on a new signed-out page, and closes its context. */
async function withPage(
  fn: (page: Page, context: BrowserContext, ip: string) => Promise<void>,
  viewport = { width: 1280, height: 900 },
): Promise<void> {
  const ip = nextIp();
  const context = await browser.newContext({ viewport, extraHTTPHeaders: { "X-Real-IP": ip } });
  context.setDefaultTimeout(WAIT.timeout);
  try {
    await fn(await context.newPage(), context, ip);
  } finally {
    await context.close();
  }
}

/** Waits until React has taken over the input, and its effects have had two frames to run. */
async function hydrated(page: Page, selector: string): Promise<void> {
  await page.locator(selector).waitFor();
  await page.waitForFunction(
    (s) => Object.keys(document.querySelector(s) ?? {}).some((k) => k.startsWith("__reactProps")),
    selector,
    { polling: 50 },
  );
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
}

async function openSignUp(page: Page): Promise<void> {
  const status = (await page.goto(`${server.base}/signup`, { waitUntil: "load" }))?.status();
  expect(status, "GET /signup").toBe(200);
  await hydrated(page, "#signup-email");
}

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const linkNamed = (page: Page, name: string) => page.getByRole("link", { name, exact: true });
/** Scoped to the card: Next's route announcer is also an alert. */
const alerts = (page: Page) => page.locator(".pt-card").getByRole("alert");

const expectAlert = (page: Page, text: string, label?: string) =>
  expect.poll(() => alerts(page).allInnerTexts(), { ...WAIT, message: label }).toEqual([text]);

type Details = { email: string; clinicName: string; ownerName: string };

/** Its own email, clinic name and owner name for each use. */
const details = (tag: string): Details => ({
  email: `${tag}@signup.test`,
  clinicName: `عيادة ${tag}`,
  ownerName: `مالك ${tag}`,
});

async function fillDetails(page: Page, d: Details): Promise<void> {
  await page.locator("#signup-clinic").fill(d.clinicName);
  await page.locator("#signup-owner").fill(d.ownerName);
  await page.locator("#signup-email").fill(d.email);
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The codes the server's log holds for an address, oldest first. */
function codesFor(to: string): string[] {
  const pattern = new RegExp(`^\\[login-code\\] to=${escapeRegExp(to)} code=(\\d{8})$`);
  return server
    .log()
    .split(/\r?\n/)
    .map((line) => pattern.exec(line)?.[1])
    .filter((code): code is string => code !== undefined);
}

/** The code number `count` for an address: the log may trail the answer. */
async function codeFor(to: string, count = 1): Promise<string> {
  await expect.poll(() => codesFor(to).length, { ...WAIT, message: `code lines for ${to}` }).toBeGreaterThanOrEqual(count);
  return codesFor(to)[count - 1];
}

const codeOtherThan = (code: string) => (code === "00000000" ? "00000001" : "00000000");

/** Opens /signup, fills the details, sends, and returns the code from the log. */
async function toCodeStep(page: Page, d: Details): Promise<string> {
  await openSignUp(page);
  await fillDetails(page, d);
  await button(page, SEND_CODE).click();
  await page.locator("#signup-code").waitFor();
  return codeFor(d.email);
}

async function submitCode(page: Page, code: string): Promise<void> {
  await page.locator("#signup-code").fill(code);
  await page.locator("#signup-terms").check();
  await button(page, CREATE).click();
}

const onDashboard = (page: Page) => page.waitForURL(`${server.base}/dashboard`, WAIT);

async function clinicsNamed(name: string): Promise<number> {
  const [row] = await db.query("SELECT count(*)::int AS n FROM clinics WHERE name = $1", [name]);
  return row.n as number;
}

beforeAll(async () => {
  db = await createTestDb();
  dataDir = makeDataDir();
  server = await startServer({
    dataDir,
    env: {
      DATABASE_URL: db.url,
      RAILWAY_ENVIRONMENT_NAME: "",
      SENTRY_DEBUG_ROUTE: "",
      MADA_PAYMENTS: "",
      MADA_CLINIC_ID: undefined,
    },
  });
  await migrate(server.base);
  browser = await launchBrowser();
}, 2 * SERVER_START_MS + 60_000);

afterAll(async () => {
  await browser?.close();
  await server?.stop();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  await db?.drop();
});

const CODE_ROUTE = "/api/auth/signup/code";
const SIGNUP_ROUTE = "/api/auth/signup";

/** Counts the POSTs the page sends, by path. */
function postsOf(page: Page): string[] {
  const posts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST") posts.push(new URL(request.url()).pathname);
  });
  return posts;
}

/** Answers the next POST to a route in the server's place, once. */
const stubOnce = (page: Page, route: string, answer: { status: number; error: string } | "abort") =>
  page.route(
    `${server.base}${route}`,
    (r) =>
      answer === "abort"
        ? r.abort("failed")
        : r.fulfill({
            status: answer.status,
            contentType: "application/json",
            body: JSON.stringify({ error: answer.error }),
          }),
    { times: 1 },
  );

/** Holds every POST to a route until `release`. */
async function hold(page: Page, route: string) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route(`${server.base}${route}`, async (r) => {
    await gate;
    await r.continue();
  });
  return release;
}

/** No sideways scroll, and the main button is visible. */
const layout = async (page: Page, main: string) => ({
  "pixels wider than the screen": await page.evaluate(() =>
    Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
  ),
  "main button visible": await button(page, main).isVisible(),
});

describe("#273 sign-up errors, recovery and layout (273-0)", () => {
  it(
    "T9: a wrong code, an expired one and an existing account's correct code read the same and create nothing, and a resent code then works",
    async () => {
      const staff = async (email: string) => {
        const [row] = await db.query("SELECT count(*)::int AS n FROM staff WHERE email = $1", [email]);
        return row.n as number;
      };
      const existing = details("t9-existing");
      await db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, $2, NULL, $3, $4)`, [
        "st_t9existing",
        "حساب قائم",
        existing.email,
        "2026-12-01T09:00:00.000Z",
      ]);
      await db.query(`INSERT INTO memberships(staff_id, clinic_id, role, "createdAt") VALUES ($1, 'c1', 'owner', $2)`, [
        "st_t9existing",
        "2026-12-01T09:00:00.000Z",
      ]);

      /** The refusal every one of the three must give. */
      const refused = async (page: Page, d: Details, label: string, accounts: number) => {
        await expectAlert(page, ERRORS.invalidCode, label);
        const link = linkNamed(page, SIGN_IN_LINK);
        expect(
          {
            "sign-in link": await link.getAttribute("href"),
            "sign-in link visible": await link.isVisible(),
            clinics: await clinicsNamed(d.clinicName),
            accounts: await staff(d.email),
          },
          label,
        ).toEqual({ "sign-in link": "/signin", "sign-in link visible": true, clinics: 0, accounts });
      };

      await withPage(async (page) => {
        const d = details("t9-expired");
        const code = await toCodeStep(page, d);
        await db.query(
          `UPDATE signup_codes SET created_at = created_at - interval '11 minutes',
                  expires_at = expires_at - interval '11 minutes' WHERE email = $1`,
          [d.email],
        );
        await submitCode(page, code);
        await refused(page, d, "an expired code", 0);
      });

      await withPage(async (page) => {
        await submitCode(page, await toCodeStep(page, existing));
        await refused(page, existing, "an existing account's correct code", 1);
      });

      await withPage(async (page) => {
        const d = details("t9-wrong");
        const code = await toCodeStep(page, d);
        await submitCode(page, codeOtherThan(code));
        await refused(page, d, "a wrong code", 0);

        await button(page, RESEND).click();
        await expect.poll(() => page.locator(".pt-card").getByRole("status").allInnerTexts(), WAIT).toEqual([RESENT]);
        expect(await page.locator("#signup-code").inputValue(), "the code field after a resend").toBe("");
        const second = await codeFor(d.email, 2);

        await page.goBack();
        await page.locator("#signup-email").waitFor();
        expect(page.url(), "one back press after a resend").toBe(`${server.base}/signup`);
        await page.goForward();
        await page.locator("#signup-code").waitFor();
        expect(page.url()).toBe(`${server.base}/signup#code`);

        await submitCode(page, second);
        await onDashboard(page);
        expect(await clinicsNamed(d.clinicName)).toBe(1);
      });
    },
    TIMEOUT,
  );

  it(
    "T10: each refusal of a send or a completion shows its text on the step it happened on, and the button works again",
    async () => {
      type Case = {
        label: string;
        /** Where the answer is stubbed: the details send, the resend or the completion. */
        at: "send" | "resend" | "complete";
        answer: { status: number; error: string } | "abort";
        text: string;
      };
      const cases: Case[] = [
        {
          label: "too many requests on send",
          at: "send",
          answer: { status: 429, error: "too_many_requests" },
          text: ERRORS.tooManyRequests,
        },
        {
          label: "too many requests on resend",
          at: "resend",
          answer: { status: 429, error: "too_many_requests" },
          text: ERRORS.tooManyRequests,
        },
        {
          label: "sender unavailable",
          at: "send",
          answer: { status: 503, error: "sender_unavailable" },
          text: ERRORS.senderUnavailable,
        },
        {
          label: "too many attempts",
          at: "complete",
          answer: { status: 429, error: "too_many_attempts" },
          text: ERRORS.tooManyAttempts,
        },
        { label: "a 500", at: "complete", answer: { status: 500, error: "boom" }, text: ERRORS.generic },
        { label: "an aborted request", at: "send", answer: "abort", text: ERRORS.network },
      ];

      for (const [i, { label, at, answer, text }] of cases.entries()) {
        await withPage(async (page) => {
          const d = details(`t10-${i}`);
          const onStep = async (id: string) => ({
            "the step's field": await page.locator(id).count(),
            url: new URL(page.url()).hash,
          });

          if (at === "send") {
            await openSignUp(page);
            await fillDetails(page, d);
            await stubOnce(page, CODE_ROUTE, answer);
            await button(page, SEND_CODE).click();
            await expectAlert(page, text, label);
            expect(await onStep("#signup-email"), label).toEqual({ "the step's field": 1, url: "" });
            await button(page, SEND_CODE).click();
            await page.locator("#signup-code").waitFor();
            expect(await alerts(page).count(), label).toBe(0);
          } else if (at === "resend") {
            await toCodeStep(page, d);
            await stubOnce(page, CODE_ROUTE, answer);
            await button(page, RESEND).click();
            await expectAlert(page, text, label);
            expect(await onStep("#signup-code"), label).toEqual({ "the step's field": 1, url: "#code" });
            await button(page, RESEND).click();
            await expect
              .poll(() => page.locator(".pt-card").getByRole("status").allInnerTexts(), { ...WAIT, message: label })
              .toEqual([RESENT]);
          } else {
            const code = await toCodeStep(page, d);
            await stubOnce(page, SIGNUP_ROUTE, answer);
            await submitCode(page, code);
            await expectAlert(page, text, label);
            expect(await onStep("#signup-code"), label).toEqual({ "the step's field": 1, url: "#code" });
            await button(page, CREATE).click();
            await onDashboard(page);
          }
        });
      }
    },
    TIMEOUT,
  );

  it(
    "T11: after terms_outdated the page offers a reload, which keeps the step and details, unticks the box and lets the same code succeed",
    async () => {
      await withPage(async (page) => {
        const d = details("t11");
        const code = await toCodeStep(page, d);
        await stubOnce(page, SIGNUP_ROUTE, { status: 409, error: "terms_outdated" });
        await submitCode(page, code);
        await expectAlert(page, ERRORS.termsOutdated);
        await button(page, RELOAD).waitFor();
        expect(await button(page, CREATE).count(), "the create button is replaced").toBe(0);

        const [loaded] = await Promise.all([
          page.waitForRequest((r) => r.resourceType() === "document", WAIT),
          button(page, RELOAD).click(),
        ]);
        expect(new URL(loaded.url()).pathname).toBe("/signup");
        await page.waitForLoadState("load");
        await hydrated(page, "#signup-code");
        expect({
          url: page.url(),
          email: await page.locator(".pt-card span[dir=ltr]").innerText(),
          draft: JSON.parse((await page.evaluate(() => sessionStorage.getItem("mada_signup"))) ?? "null") as unknown,
          ticked: await page.locator("#signup-terms").isChecked(),
        }).toEqual({ url: `${server.base}/signup#code`, email: d.email, draft: d, ticked: false });

        await submitCode(page, code);
        await onDashboard(page);
        expect(await clinicsNamed(d.clinicName)).toBe(1);
      });
    },
    TIMEOUT,
  );

  it(
    "T12: when the answer to a sign-up is lost, the retry after a refresh points to sign-in and there is one clinic",
    async () => {
      await withPage(async (page, _context, ip) => {
        const d = details("t12");
        const code = await toCodeStep(page, d);

        // Not route.fetch, which would put the session cookie in the browser.
        let lost: number | undefined;
        await page.route(
          `${server.base}${SIGNUP_ROUTE}`,
          async (route) => {
            const res = await fetch(server.base + SIGNUP_ROUTE, {
              method: "POST",
              headers: { "content-type": "application/json", origin: server.base, "x-real-ip": ip },
              body: route.request().postData(),
              signal: AbortSignal.timeout(15_000),
            });
            await res.arrayBuffer();
            lost = res.status;
            await route.abort("failed");
          },
          { times: 1 },
        );
        await submitCode(page, code);
        await expectAlert(page, ERRORS.network);
        expect(lost, "the server's own answer to the lost request").toBe(200);

        await page.reload({ waitUntil: "load" });
        await hydrated(page, "#signup-code");
        await submitCode(page, code);
        await expectAlert(page, ERRORS.invalidCode);
        expect(await linkNamed(page, SIGN_IN_LINK).getAttribute("href")).toBe("/signin");
        expect(await clinicsNamed(d.clinicName)).toBe(1);
      });
    },
    TIMEOUT,
  );

  it(
    "T13: a double click sends one request on each step, and a page restored from the back/forward cache reloads",
    async () => {
      await withPage(async (page) => {
        const d = details("t13");
        const posts = postsOf(page);
        await openSignUp(page);
        await fillDetails(page, d);

        const releaseSend = await hold(page, CODE_ROUTE);
        await button(page, SEND_CODE).dblclick();
        await expect.poll(() => posts.length, WAIT).toBeGreaterThanOrEqual(1);
        releaseSend();
        await page.locator("#signup-code").waitFor();

        await page.locator("#signup-code").fill(await codeFor(d.email));
        await page.locator("#signup-terms").check();
        const releaseCreate = await hold(page, SIGNUP_ROUTE);
        await button(page, CREATE).dblclick();
        await expect.poll(() => posts.length, WAIT).toBeGreaterThanOrEqual(2);
        releaseCreate();
        await onDashboard(page);

        expect(posts.filter((p) => p === CODE_ROUTE || p === SIGNUP_ROUTE)).toEqual([CODE_ROUTE, SIGNUP_ROUTE]);
      });

      await withPage(async (page) => {
        await openSignUp(page);
        const [loaded] = await Promise.all([
          page.waitForRequest((r) => r.resourceType() === "document", WAIT),
          page.evaluate(() => {
            window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
          }),
        ]);
        expect(new URL(loaded.url()).pathname).toBe("/signup");
      });
    },
    TIMEOUT,
  );

  it(
    "T15: at 390, 820 and 1280, sign-in and both sign-up steps don't scroll sideways and show their main button",
    async () => {
      const got: Record<string, unknown> = {};
      const expected: Record<string, unknown> = {};
      const fits = { "pixels wider than the screen": 0, "main button visible": true };
      for (const width of [390, 820, 1280]) {
        await withPage(
          async (page) => {
            await page.goto(`${server.base}/signin`, { waitUntil: "load" });
            await page.locator("#signin-identifier").waitFor();
            got[`/signin at ${width}`] = await layout(page, SEND_CODE);

            await openSignUp(page);
            got[`details at ${width}`] = await layout(page, SEND_CODE);

            await fillDetails(page, details(`t15-${width}`));
            await button(page, SEND_CODE).click();
            await page.locator("#signup-code").waitFor();
            await button(page, CREATE).click();
            await expectAlert(page, ERRORS.termsNotAccepted);
            got[`the code step with an error at ${width}`] = await layout(page, CREATE);
          },
          { width, height: 844 },
        );
        for (const name of ["/signin", "details", "the code step with an error"]) {
          expected[`${name} at ${width}`] = fits;
        }
      }
      expect(got).toEqual(expected);
    },
    TIMEOUT,
  );
});
