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

// T4–T10 of #272 (Terms and privacy pages), through `next start` and a real
// browser, written before the implementation, in a separate session, from the
// approved spec. PR 272-0 ships them with no app code, so all of them are red
// on main by design, until 272a merges: there is no /terms or /privacy page,
// and sign-in links to neither.
//
// One database, one `next start` and one browser serve the whole file, as in
// pg-report-print. Nothing here writes a row a later test reads. The server
// runs with an empty RAILWAY_ENVIRONMENT_NAME, which selects the log sender,
// so T9 reaches the code step without sending anything.
//
// The browser (pg-signed-out-client's D10): playwright's bundled Chromium
// headless shell, else the installed Google Chrome, else the file fails. It is
// never skipped.
//
// lib/terms.ts is imported by a computed path, so `tsc` doesn't resolve its
// exports and typecheck stays green on main.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TERMS = path.join(ROOT, "lib", "terms.ts");
const TIMEOUT = 150_000;

// The spec's Arabic strings, byte for byte.
const TERMS_TITLE = "شروط الاستخدام";
const PRIVACY_TITLE = "سياسة الخصوصية";
const PLACEHOLDER = "هذا نص مؤقّت. لم يُضَف النص المعتمد بعد.";
const VERSION_LABEL = "الإصدار: ";
const DATE_LABEL = "تاريخ الإصدار: ";
const BACK = "الرجوع إلى تسجيل الدخول";
const SEND_CODE = "إرسال الرمز";

const PAGES = [
  { path: "/terms", title: TERMS_TITLE, documentTitle: "مدى — شروط الاستخدام" },
  { path: "/privacy", title: PRIVACY_TITLE, documentTitle: "مدى — سياسة الخصوصية" },
];

let version: string;
let date: string;
let db: TestDb;
let server: Server;
let browser: Browser;
let dataDir: string;
let validCookie: string;

async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #272 test.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

/** Runs `fn` on a new signed-out page, and closes its context. */
async function withPage(
  fn: (page: Page, context: BrowserContext) => Promise<void>,
  viewport = { width: 1280, height: 900 },
): Promise<void> {
  const context = await browser.newContext({ viewport });
  context.setDefaultTimeout(10_000);
  try {
    await fn(await context.newPage(), context);
  } finally {
    await context.close();
  }
}

/** Loads a path and answers its status. */
async function open(page: Page, urlPath: string): Promise<number | undefined> {
  return (await page.goto(server.base + urlPath, { waitUntil: "load" }))?.status();
}

/** Waits until React has taken over the sign-in form, so a fill and a click reach it. */
async function hydratedSignIn(page: Page): Promise<void> {
  await page.locator("#signin-identifier").waitFor();
  await page.waitForFunction(
    () => Object.keys(document.querySelector("#signin-identifier") ?? {}).some((k) => k.startsWith("__reactProps")),
    undefined,
    { polling: 50 },
  );
}

const linkNamed = (page: Page, name: string) => page.getByRole("link", { name, exact: true });

/** How many links the sign-in page has to each of the two pages. */
const linkCounts = async (page: Page) => ({
  terms: await linkNamed(page, TERMS_TITLE).count(),
  privacy: await linkNamed(page, PRIVACY_TITLE).count(),
});

beforeAll(async () => {
  ({ TERMS_VERSION: version, TERMS_DATE: date } = (await import(/* @vite-ignore */ TERMS)) as {
    TERMS_VERSION: string;
    TERMS_DATE: string;
  });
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
  validCookie = (await signIn(server.base, db, { clinicId: "c1", role: "owner" })).cookie;
  browser = await launchBrowser();
}, 2 * SERVER_START_MS + 60_000);

afterAll(async () => {
  await browser?.close();
  await server?.stop();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  await db?.drop();
});

describe("#272 the terms and privacy pages (272-0)", () => {
  it(
    "T4: /terms and /privacy answer 200 to a visitor with no session, an unknown one and a valid one, while /dashboard still sends a signed-out visitor to /signin",
    async () => {
      const get = async (urlPath: string, cookie?: string) => {
        const res = await fetch(server.base + urlPath, {
          redirect: "manual",
          headers: cookie ? { cookie } : {},
          signal: AbortSignal.timeout(15_000),
        });
        await res.arrayBuffer();
        return res;
      };
      const cookies = [
        ["no cookie", undefined],
        ["an unknown session cookie", UNKNOWN_SESSION_COOKIE],
        ["a valid session", validCookie],
      ] as const;

      const got: Record<string, unknown> = {};
      const expected: Record<string, unknown> = {};
      for (const { path: urlPath } of PAGES) {
        for (const [label, cookie] of cookies) {
          const res = await get(urlPath, cookie);
          got[`${urlPath}, ${label}`] = {
            status: res.status,
            html: (res.headers.get("content-type") ?? "").startsWith("text/html"),
            Location: res.headers.get("location"),
          };
          expected[`${urlPath}, ${label}`] = { status: 200, html: true, Location: null };
        }
      }
      const control = await get("/dashboard");
      const location = control.headers.get("location");
      got["/dashboard, no cookie"] = {
        status: control.status,
        "Location path": location ? new URL(location, server.base).pathname : null,
      };
      expected["/dashboard, no cookie"] = { status: 307, "Location path": "/signin" };

      expect(got).toEqual(expected);
    },
    TIMEOUT,
  );

  // The one test to replace when the approved text arrives (#272): take the
  // placeholder line out and assert the approved content in its place.
  it(
    "T5: each page reads exactly its title, version, date, placeholder and way back, in Arabic right to left",
    async () => {
      await withPage(async (page) => {
        for (const { path: urlPath, title, documentTitle } of PAGES) {
          const status = await open(page, urlPath);
          const lines = (await page.locator("body").innerText())
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line !== "");
          const html = page.locator("html");

          expect(
            {
              status,
              lines,
              lang: await html.getAttribute("lang"),
              dir: await html.getAttribute("dir"),
              title: await page.title(),
            },
            urlPath,
          ).toEqual({
            status: 200,
            lines: [title, `${VERSION_LABEL}${version}`, `${DATE_LABEL}${date}`, PLACEHOLDER, BACK],
            lang: "ar",
            dir: "rtl",
            title: documentTitle,
          });
        }
      });
    },
    TIMEOUT,
  );

  it(
    "T6: each page shows the placeholder sentence if and only if the terms version is a draft",
    async () => {
      await withPage(async (page) => {
        for (const { path: urlPath } of PAGES) {
          const status = await open(page, urlPath);
          const body = await page.locator("body").innerText();

          expect({ status, placeholder: body.includes(PLACEHOLDER) }, urlPath).toEqual({
            status: 200,
            placeholder: version.startsWith("draft"),
          });
        }
      });
    },
    TIMEOUT,
  );

  it(
    "T7: the back link on each page leads to sign-in",
    async () => {
      for (const { path: urlPath } of PAGES) {
        await withPage(async (page) => {
          await open(page, urlPath);
          const back = linkNamed(page, BACK);
          expect(await back.count(), `the back link on ${urlPath}`).toBe(1);
          expect(await back.getAttribute("href"), `the back link on ${urlPath}`).toBe("/signin");

          await back.click();
          await page.waitForURL(`${server.base}/signin`);
          await page.locator("#signin-identifier").waitFor();
        });
      }
    },
    TIMEOUT,
  );

  it(
    "T8: the identifier step of sign-in links to both pages in a new tab, outside the form",
    async () => {
      await withPage(async (page) => {
        await open(page, "/signin");
        await page.locator("#signin-identifier").waitFor();

        const links = async (name: string) =>
          linkNamed(page, name).evaluateAll((elements) =>
            elements.map((el) => ({
              href: el.getAttribute("href"),
              target: el.getAttribute("target"),
              noopener: (el.getAttribute("rel") ?? "").split(/\s+/).includes("noopener"),
              "inside a form": el.closest("form") !== null,
            })),
          );
        const link = (href: string) => ({ href, target: "_blank", noopener: true, "inside a form": false });

        expect({ terms: await links(TERMS_TITLE), privacy: await links(PRIVACY_TITLE) }).toEqual({
          terms: [link("/terms")],
          privacy: [link("/privacy")],
        });
      });
    },
    TIMEOUT,
  );

  it(
    "T9: on the code step both links are still there, and each opens its page in a new tab without losing what was typed",
    async () => {
      await withPage(async (page, context) => {
        const documents: string[] = [];
        page.on("request", (request) => {
          if (request.resourceType() === "document") documents.push(new URL(request.url()).pathname);
        });
        await open(page, "/signin");
        await hydratedSignIn(page);
        await page.locator("#signin-identifier").fill("x@example.com");
        await page.getByRole("button", { name: SEND_CODE }).click();
        const code = page.locator("#signin-code");
        await code.pressSequentially("1234");

        expect(await linkCounts(page), "links on the code step").toEqual({ terms: 1, privacy: 1 });

        for (const { path: urlPath, title } of PAGES) {
          const [opened] = await Promise.all([context.waitForEvent("page"), linkNamed(page, title).click()]);
          await opened.locator("h2").waitFor();
          expect({ path: new URL(opened.url()).pathname, h2: await opened.locator("h2").innerText() }).toEqual({
            path: urlPath,
            h2: title,
          });
          await opened.close();
        }

        expect({
          path: new URL(page.url()).pathname,
          code: await code.inputValue(),
          "documents requested by the sign-in tab": documents,
        }).toEqual({
          path: "/signin",
          code: "1234",
          "documents requested by the sign-in tab": ["/signin"],
        });
      });
    },
    TIMEOUT,
  );

  it(
    "T10: at 390 by 844, sign-in and both pages don't scroll sideways",
    async () => {
      await withPage(
        async (page) => {
          const got: Record<string, unknown> = {};
          const expected: Record<string, unknown> = {};
          for (const urlPath of ["/signin", ...PAGES.map((p) => p.path)]) {
            const status = await open(page, urlPath);
            const overflow = await page.evaluate(() =>
              Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
            );
            got[urlPath] = { status, "pixels wider than the screen": overflow };
            expected[urlPath] = { status: 200, "pixels wider than the screen": 0 };
          }
          expect(got).toEqual(expected);
        },
        { width: 390, height: 844 },
      );
    },
    TIMEOUT,
  );
});
