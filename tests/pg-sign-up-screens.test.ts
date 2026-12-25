import { rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  SERVER_START_MS,
  UNKNOWN_SESSION_COOKIE,
  createTestDb,
  makeDataDir,
  migrate,
  signIn,
  startServer,
  type Server,
  type TestDb,
} from "./pg/harness.mjs";

// T4–T8 and T14 of #273 (Sign-up screens): the pages, the flow and what
// persists, through `next start` and a real browser, written before the
// implementation, in a separate session, from the approved spec (v2). PR 273-0
// ships them with no app code, so all of them are red on main by design, until
// 273a merges: /signup is 404 and sign-in has no link to it.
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
// lib/terms.ts is imported by a computed path, so `tsc` doesn't resolve its
// exports on a branch that changes them. The helpers are duplicated in the
// other #273 browser file, on purpose.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TERMS = path.join(ROOT, "lib", "terms.ts");
const TIMEOUT = 150_000;
/** Every wait for a page state, a request or a response: short, so a red test fails fast. */
const WAIT = { timeout: 10_000 };

// The spec's Arabic strings, byte for byte.
const HEADING = "إنشاء حساب العيادة";
const SEND_CODE = "إرسال الرمز";
const CREATE = "إنشاء العيادة";
const EDIT_DETAILS = "تعديل البيانات";
const SIGN_IN_LINK = "تسجيل الدخول";
const SIGN_UP_LINK = "إنشاء حساب لعيادتك";
const SIGN_IN_BUTTON = "دخول";
const TERMS_LINK = "شروط الاستخدام";
const PRIVACY_LINK = "سياسة الخصوصية";
const ERRORS = {
  invalidEmail: "اكتب بريداً إلكترونياً صحيحاً. لا يمكن التسجيل برقم الجوال.",
  invalidClinic: "اكتب اسم العيادة، على ألا يزيد على ١٠٠ حرف.",
  invalidOwner: "اكتب اسمك، على ألا يزيد على ١٠٠ حرف.",
  termsNotAccepted: "للمتابعة، وافق على شروط الاستخدام وسياسة الخصوصية.",
};

let version: string;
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
const nextIp = () => `10.73.0.${++ipCount}`;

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
  ({ TERMS_VERSION: version } = (await import(/* @vite-ignore */ TERMS)) as { TERMS_VERSION: string });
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

/** Every link of a name: where it goes and whether it sits in a form. */
const linksNamed = (page: Page, name: string) =>
  linkNamed(page, name).evaluateAll((elements) =>
    elements.map((el) => ({
      href: el.getAttribute("href"),
      target: el.getAttribute("target"),
      noopener: (el.getAttribute("rel") ?? "").split(/\s+/).includes("noopener"),
      "inside a form": el.closest("form") !== null,
    })),
  );

const plainLinks = async (page: Page, name: string) =>
  (await linksNamed(page, name)).map((l) => ({ href: l.href, "inside a form": l["inside a form"] }));

async function expectSignUpLinks(page: Page, step: string): Promise<void> {
  const legal = (href: string) => ({ href, target: "_blank", noopener: true, "inside a form": false });
  expect(
    {
      terms: await linksNamed(page, TERMS_LINK),
      privacy: await linksNamed(page, PRIVACY_LINK),
      "sign-in": await plainLinks(page, SIGN_IN_LINK),
    },
    `links on the ${step} step`,
  ).toEqual({
    terms: [legal("/terms")],
    privacy: [legal("/privacy")],
    "sign-in": [{ href: "/signin", "inside a form": false }],
  });
}

const draftValues = async (page: Page) => ({
  clinicName: await page.locator("#signup-clinic").inputValue(),
  ownerName: await page.locator("#signup-owner").inputValue(),
  email: await page.locator("#signup-email").inputValue(),
});

const expectDetails = (page: Page, d: Details, label: string) =>
  expect.poll(() => draftValues(page), { ...WAIT, message: label }).toEqual(d);

/** Everything in both web storages, as one string. */
const webStorage = (page: Page) =>
  page.evaluate(() => JSON.stringify([Object.entries(sessionStorage), Object.entries(localStorage)]));

const storedDraft = (page: Page) => page.evaluate(() => sessionStorage.getItem("mada_signup"));

describe("#273 the sign-up screens (273-0)", () => {
  it(
    "T4: /signup answers 200 to a visitor with no session or an unknown one, in Arabic right to left with a POST form, and sends a signed-in visitor to the dashboard",
    async () => {
      const { cookie } = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
      const get = async (value?: string) => {
        const res = await fetch(`${server.base}/signup`, {
          redirect: "manual",
          headers: { "X-Real-IP": nextIp(), ...(value ? { cookie: value } : {}) },
          signal: AbortSignal.timeout(15_000),
        });
        return { res, html: await res.text() };
      };

      for (const [label, value] of [
        ["no cookie", undefined],
        ["an unknown session cookie", UNKNOWN_SESSION_COOKIE],
      ] as const) {
        const { res, html } = await get(value);
        const root = /<html[^>]*>/.exec(html)?.[0] ?? "";
        expect(
          {
            status: res.status,
            heading: new RegExp(`<h[1-6][^>]*>${HEADING}</h[1-6]>`).test(html),
            lang: root.includes('lang="ar"'),
            dir: root.includes('dir="rtl"'),
            "a POST form": /<form[^>]*method="post"/i.test(html),
          },
          label,
        ).toEqual({ status: 200, heading: true, lang: true, dir: true, "a POST form": true });
      }

      const { res } = await get(cookie);
      const location = res.headers.get("location");
      expect({ status: res.status, path: location ? new URL(location, server.base).pathname : null }).toEqual({
        status: 307,
        path: "/dashboard",
      });
    },
    TIMEOUT,
  );

  it(
    "T5: from sign-in, a new owner signs up and lands on an empty clinic of their own, with the terms recorded, nothing typed in a URL, the draft cleared and no way back to the form",
    async () => {
      await withPage(async (page, context) => {
        const d = details("t5");
        expect((await page.goto(`${server.base}/signin`, { waitUntil: "load" }))?.status()).toBe(200);
        await hydrated(page, "#signin-identifier");

        const urls: string[] = [];
        page.on("framenavigated", (frame) => {
          if (frame === page.mainFrame()) urls.push(frame.url());
        });
        await linkNamed(page, SIGN_UP_LINK).click();
        await hydrated(page, "#signup-email");
        await expectSignUpLinks(page, "details");

        await fillDetails(page, d);
        await button(page, SEND_CODE).click();
        await page.locator("#signup-code").waitFor();
        await expectSignUpLinks(page, "code");
        expect(await storedDraft(page), "the draft on the code step").not.toBeNull();
        await submitCode(page, await codeFor(d.email));
        await onDashboard(page);

        expect([...new Set(urls)]).toEqual([
          `${server.base}/signup`,
          `${server.base}/signup#code`,
          `${server.base}/dashboard`,
        ]);
        expect(await storedDraft(page), "the draft after sign-up").toBeNull();

        const session = await context.request.get(`${server.base}/api/auth/session`);
        const who = (await session.json()) as { staffId: string; clinicId: string; role: string };
        expect({ status: session.status(), role: who.role }).toEqual({ status: 200, role: "owner" });
        const patients = await context.request.get(`${server.base}/api/patients`);
        expect(await patients.json()).toEqual({ patients: [] });

        expect(await clinicsNamed(d.clinicName)).toBe(1);
        expect(
          await db.query(
            `SELECT c.name AS clinic, s.name AS owner, s.email, t.version
               FROM terms_acceptances t JOIN clinics c ON c.id = t.clinic_id JOIN staff s ON s.id = t.staff_id
              WHERE t.clinic_id = $1`,
            [who.clinicId],
          ),
        ).toEqual([{ clinic: d.clinicName, owner: d.ownerName, email: d.email, version }]);

        await page.goBack({ waitUntil: "load" });
        await page.waitForURL(`${server.base}/dashboard`, WAIT);
        expect(await page.locator("#signup-email, #signup-code").count(), "sign-up fields after back").toBe(0);
      });
    },
    TIMEOUT,
  );

  it(
    "T6: each invalid detail shows its text and sends nothing, and without the terms tick no completion is sent and no clinic is made",
    async () => {
      await withPage(async (page) => {
        const d = details("t6");
        const posts: string[] = [];
        page.on("request", (request) => {
          if (request.method() === "POST") posts.push(new URL(request.url()).pathname);
        });
        await openSignUp(page);

        const invalid: [string, Details, string][] = [
          ["a bad email", { ...d, email: "not-an-email" }, ERRORS.invalidEmail],
          ["a phone for an email", { ...d, email: "+966500000001" }, ERRORS.invalidEmail],
          ["no clinic name", { ...d, clinicName: "   " }, ERRORS.invalidClinic],
          ["no owner name", { ...d, ownerName: "" }, ERRORS.invalidOwner],
        ];
        for (const [label, typed, text] of invalid) {
          await fillDetails(page, typed);
          await button(page, SEND_CODE).click();
          await expectAlert(page, text, label);
        }
        expect(posts, "requests for invalid details").toEqual([]);

        await fillDetails(page, d);
        await button(page, SEND_CODE).click();
        await page.locator("#signup-code").waitFor();
        await page.locator("#signup-code").fill(await codeFor(d.email));
        await button(page, CREATE).click();
        await expectAlert(page, ERRORS.termsNotAccepted);

        expect(posts).toEqual(["/api/auth/signup/code"]);
        expect(await clinicsNamed(d.clinicName)).toBe(0);
      });
    },
    TIMEOUT,
  );

  it(
    "T7: a refresh keeps the details and the step but never the code or the tick, and back, forward and editing move between the two steps",
    async () => {
      await withPage(async (page) => {
        const d = details("t7");
        const typedCode = "7391";
        const posts: string[] = [];
        let documents = 0;
        page.on("request", (request) => {
          if (request.method() === "POST") posts.push(new URL(request.url()).pathname);
          if (request.resourceType() === "document") documents++;
        });

        await openSignUp(page);
        await fillDetails(page, d);
        await page.reload({ waitUntil: "load" });
        await hydrated(page, "#signup-email");
        await expectDetails(page, d, "details after a refresh before sending");
        expect(posts, "requests before sending").toEqual([]);

        await button(page, SEND_CODE).click();
        const code = page.locator("#signup-code");
        await code.pressSequentially(typedCode);
        await page.locator("#signup-terms").check();
        expect(await webStorage(page), "storage with a code typed").not.toContain(typedCode);

        await page.reload({ waitUntil: "load" });
        await hydrated(page, "#signup-code");
        const email = page.locator(".pt-card span[dir=ltr]");
        expect({
          url: page.url(),
          email: await email.innerText(),
          code: await code.inputValue(),
          ticked: await page.locator("#signup-terms").isChecked(),
          posts,
        }).toEqual({
          url: `${server.base}/signup#code`,
          email: d.email,
          code: "",
          ticked: false,
          posts: ["/api/auth/signup/code"],
        });
        expect(await webStorage(page), "storage after the refresh").not.toContain(typedCode);

        const before = documents;
        await page.goBack();
        await page.locator("#signup-email").waitFor();
        await expectDetails(page, d, "details after back");
        expect(
          { url: page.url(), "documents requested by back": documents - before },
          "back from the code step",
        ).toEqual({ url: `${server.base}/signup`, "documents requested by back": 0 });

        await page.goForward();
        await code.waitFor();
        expect(page.url()).toBe(`${server.base}/signup#code`);

        await button(page, EDIT_DETAILS).click();
        await page.locator("#signup-email").waitFor();
        await expectDetails(page, d, "details after editing");
        expect(page.url()).toBe(`${server.base}/signup`);
      });
    },
    TIMEOUT,
  );

  it(
    "T8: with sessionStorage blocked, the whole flow still reaches the dashboard with no page error",
    async () => {
      await withPage(async (page, context) => {
        await context.addInitScript(() => {
          Object.defineProperty(window, "sessionStorage", {
            configurable: true,
            get() {
              throw new DOMException("blocked", "SecurityError");
            },
          });
        });
        const errors: string[] = [];
        page.on("pageerror", (e) => errors.push(e.message));
        const d = details("t8");

        const code = await toCodeStep(page, d);
        expect(
          await page.evaluate(() => {
            try {
              window.sessionStorage.getItem("mada_signup");
              return "readable";
            } catch (e) {
              return (e as Error).name;
            }
          }),
        ).toBe("SecurityError");
        await submitCode(page, code);
        await onDashboard(page);
        await page.waitForLoadState("load");

        expect(errors).toEqual([]);
        expect(await clinicsNamed(d.clinicName)).toBe(1);
      });
    },
    TIMEOUT,
  );

  it(
    "T14: both steps of sign-in link to sign-up outside the form, and signing in removes a stored draft",
    async () => {
      const { staffId } = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
      const email = `${staffId}@gate.test`;
      await withPage(async (page) => {
        const link = [{ href: "/signup", "inside a form": false }];
        await page.goto(`${server.base}/signin`, { waitUntil: "load" });
        await hydrated(page, "#signin-identifier");
        expect(await plainLinks(page, SIGN_UP_LINK), "on the identifier step").toEqual(link);

        await page.evaluate(
          (draft) => sessionStorage.setItem("mada_signup", draft),
          JSON.stringify(details("t14")),
        );
        await page.locator("#signin-identifier").fill(email);
        await button(page, SEND_CODE).click();
        await page.locator("#signin-code").waitFor();
        expect(await plainLinks(page, SIGN_UP_LINK), "on the code step").toEqual(link);
        expect(await storedDraft(page), "the draft before signing in").not.toBeNull();

        await page.locator("#signin-code").fill(await codeFor(email));
        await button(page, SIGN_IN_BUTTON).click();
        await onDashboard(page);
        expect(await storedDraft(page), "the draft after signing in").toBeNull();
      });
    },
    TIMEOUT,
  );
});
