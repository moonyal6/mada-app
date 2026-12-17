import { chromium, type Browser, type Page } from "playwright";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, signIn, withServerOnFreshDb, type Server, type TestDb } from "./pg/harness.mjs";

// T1–T7 of #157 (the team screen's toolbar overflows at phone width), in a
// real browser against `next start` on a fresh database, written before the
// implementation, in a separate session, from the approved spec (v1). PR 157-0
// ships it with no app code, so it is red on main by design, until 157a
// merges: on main `.toolbar` has no flex-wrap, so at phone width the document
// is 393 px wide and the add button's left edge is negative (-3 px at 390,
// -33 px at 360, -73 px at 320). T2–T5 and the /staff half of T6 are red on
// main; T1, T7 and the /patients half of T6 are controls and green.
//
// One server on a fresh database per test (`withServerOnFreshDb`), c1's owner
// signed in with SQL (`signIn`), the token handed to the browser as the
// mada_session cookie. The viewport is set before navigating.
//
// The browser (pg-signed-out-client's D10): playwright's bundled Chromium
// headless shell, else the installed Google Chrome (`channel: "chrome"`), else
// the test fails with both errors and the fix. It is never skipped.

const TIMEOUT = SERVER_START_MS + 120_000;

/** Launches Chromium per D10. */
async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #157 test.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

type Ctx = { db: TestDb; server: Server; defer: (cleanup: () => unknown) => void };

/** The owner's page at `width`, with the session cookie; the viewport is set before any navigation. */
async function ownerPage({ db, server, defer }: Ctx, width: number): Promise<Page> {
  const o1 = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
  const browser = await launchBrowser();
  defer(() => browser.close());
  const ctx = await browser.newContext({ viewport: { width, height: 900 } });
  await ctx.addCookies([{ name: "mada_session", value: o1.token, url: server.base }]);
  return ctx.newPage();
}

/** Opens `route` and waits for the toolbar; on /staff also for its buttons and the seat badge, which renders after /api/staff answers. */
async function open(page: Page, ctx: Ctx, route: string) {
  await page.goto(`${ctx.server.base}${route}`);
  await page.locator(".toolbar").first().waitFor({ state: "visible", timeout: 15_000 });
  if (route === "/staff") {
    await page.locator(".toolbar button").first().waitFor({ state: "visible", timeout: 15_000 });
    await page.locator(".toolbar .badge").first().waitFor({ state: "visible", timeout: 15_000 });
  }
}

type Box = { tag: string; cls: string; text: string; left: number; right: number; top: number; bottom: number };
type Measure = { scrollWidth: number; clientWidth: number; innerWidth: number; boxes: Box[]; badges: number; buttons: number };

/** The document's widths and the boxes of `.toolbar > *`, skipping the spacer and zero-size boxes. */
function measure(page: Page): Promise<Measure> {
  return page.evaluate(() => {
    const toolbar = document.querySelector(".toolbar");
    const kids = toolbar ? [...toolbar.children] : [];
    const boxes = kids
      .filter((e) => !e.classList.contains("spacer"))
      .map((e) => ({ e, r: e.getBoundingClientRect() }))
      .filter(({ r }) => r.width > 0 && r.height > 0)
      .map(({ e, r }) => ({
        tag: e.tagName.toLowerCase(),
        cls: e.className,
        text: (e.textContent ?? "").trim(),
        left: r.left,
        right: r.right,
        top: r.top,
        bottom: r.bottom,
      }));
    return {
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      innerWidth: window.innerWidth,
      boxes,
      badges: document.querySelectorAll(".toolbar .badge").length,
      buttons: document.querySelectorAll(".toolbar button").length,
    };
  });
}

const fmt = (m: Measure) =>
  `scrollWidth ${m.scrollWidth}, clientWidth ${m.clientWidth}, innerWidth ${m.innerWidth}; boxes ${JSON.stringify(
    m.boxes.map((b) => ({ el: `${b.tag}.${b.cls}`, left: b.left, right: b.right, top: b.top, bottom: b.bottom })),
  )}`;

/** T2's check: the page does not scroll sideways. */
function expectNoScroll(m: Measure, width: number) {
  expect(m.scrollWidth, `viewport ${width}: document scrollWidth ${m.scrollWidth} > clientWidth ${m.clientWidth}; ${fmt(m)}`).toBeLessThanOrEqual(m.clientWidth);
}

/** T3's check: the badge and both buttons are in the toolbar's measured boxes and fully on screen. */
function expectOnScreen(m: Measure, width: number) {
  expect(m.badges, `viewport ${width}: the seat badge is missing from the toolbar; ${fmt(m)}`).toBe(1);
  expect(m.buttons, `viewport ${width}: the toolbar's buttons; ${fmt(m)}`).toBe(2);
  const seen = m.boxes.filter((b) => b.cls.includes("badge") || b.tag === "button");
  expect(seen.length, `viewport ${width}: badge and buttons with a visible box; ${fmt(m)}`).toBe(3);
  for (const b of seen) {
    expect(b.left, `viewport ${width}: ${b.tag}.${b.cls} "${b.text}" left edge ${b.left} < 0; ${fmt(m)}`).toBeGreaterThanOrEqual(0);
    expect(b.right, `viewport ${width}: ${b.tag}.${b.cls} "${b.text}" right edge ${b.right} > innerWidth ${m.innerWidth}; ${fmt(m)}`).toBeLessThanOrEqual(m.innerWidth);
  }
}

/** One phone width: the page does not scroll sideways, and the badge and buttons are on screen. */
function phone(width: number) {
  return withServerOnFreshDb(async (ctx) => {
    const page = await ownerPage(ctx, width);
    await open(page, ctx, "/staff");
    const m = await measure(page);
    expectNoScroll(m, width);
    expectOnScreen(m, width);
  });
}

describe("#157 the team screen's toolbar fits at phone width", () => {
  it(
    "T1: at 1440 px the two buttons share one row, the badge is on screen and the page does not scroll sideways",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const page = await ownerPage(ctx, 1440);
        await open(page, ctx, "/staff");
        const m = await measure(page);
        const buttons = m.boxes.filter((b) => b.tag === "button");
        expect(m.badges, `1440: the seat badge is missing; ${fmt(m)}`).toBe(1);
        expect(buttons.length, `1440: the toolbar's visible buttons; ${fmt(m)}`).toBe(2);
        const [a, b] = buttons;
        expect(a.top < b.bottom && b.top < a.bottom, `1440: the buttons' vertical ranges do not overlap (two rows); ${fmt(m)}`).toBe(true);
        const badge = m.boxes.find((x) => x.cls.includes("badge"));
        expect(badge, `1440: the badge has no visible box; ${fmt(m)}`).toBeDefined();
        expect(badge!.left, `1440: badge left edge ${badge!.left}; ${fmt(m)}`).toBeGreaterThanOrEqual(0);
        expect(badge!.right, `1440: badge right edge ${badge!.right} > innerWidth ${m.innerWidth}; ${fmt(m)}`).toBeLessThanOrEqual(m.innerWidth);
        expectNoScroll(m, 1440);
      }),
    TIMEOUT,
  );

  it("T2: at 390 px the page does not scroll sideways", () =>
    withServerOnFreshDb(async (ctx) => {
      const page = await ownerPage(ctx, 390);
      await open(page, ctx, "/staff");
      expectNoScroll(await measure(page), 390);
    }), TIMEOUT);

  it(
    "T3: at 390 px the badge and both buttons are fully on screen",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const page = await ownerPage(ctx, 390);
        await open(page, ctx, "/staff");
        expectOnScreen(await measure(page), 390);
      }),
    TIMEOUT,
  );

  it("T4: at 360 px the page does not scroll sideways and the badge and buttons are on screen", () => phone(360), TIMEOUT);

  it("T5: at 320 px the page does not scroll sideways and the badge and buttons are on screen", () => phone(320), TIMEOUT);

  it(
    "T6: only the team screen's toolbar wraps; /patients keeps nowrap",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const page = await ownerPage(ctx, 390);
        const wrapOf = () => page.locator(".toolbar").first().evaluate((e) => getComputedStyle(e).flexWrap);
        await open(page, ctx, "/patients");
        const patients = await wrapOf();
        await open(page, ctx, "/staff");
        const staff = await wrapOf();
        expect({ "/patients": patients, "/staff": staff }, "computed flex-wrap of the first .toolbar at 390 px").toEqual({
          "/patients": "nowrap",
          "/staff": "wrap",
        });
      }),
    TIMEOUT,
  );

  it(
    "T7: the selectors the other tests use still resolve on /staff, with exactly two buttons",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const page = await ownerPage(ctx, 1280);
        await open(page, ctx, "/staff");
        const counts = {
          ".toolbar": await page.locator(".toolbar").count(),
          ".toolbar button": await page.locator(".toolbar button").count(),
          ".view .toolbar button": await page.locator(".view .toolbar button").count(),
        };
        expect(counts, `${page.url()}`).toEqual({ ".toolbar": 1, ".toolbar button": 2, ".view .toolbar button": 2 });
      }),
    TIMEOUT,
  );
});
