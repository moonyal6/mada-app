import { chromium, type Browser, type Page } from "playwright";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, request, signIn, withServerOnFreshDb, type Server, type TestDb } from "./pg/harness.mjs";

// T1–T3 of #84 (the late-edits message can show twice when finish and an
// autosave both get not_draft), in a real browser against `next start` on a
// fresh database, written before the implementation, in a separate session,
// from the approved spec (with the approval's two notes). PR 84-0 ships them
// with no app code.
//
// The wizard's `onNotDraft` (a save answered 409 not_draft) sets the late-edits
// hint, shows the toast and reloads the row. #82's guard only checks that the
// 409 is for the session on screen, so a second 409 for that same session runs
// it again. Each of T1 and T2 holds A's 1st PATCH (an autosave) with
// `page.route`, lets a second save get 409 first, waits for the toast to hide,
// then releases the held PATCH, which also answers 409.
//
// What each does on main:
//  - T1: finish()'s PATCH and a held autosave both get not_draft. Red on main
//    by design, at "toast shows" (the toast is shown twice and A is reloaded
//    twice), until 84a merges.
//  - T2: two autosaves both get not_draft. Red on main by design, at "toast
//    shows" (the toast is shown twice and A is reloaded twice), until 84a
//    merges.
//  - T3: a control, green on main by design: A's 409 and then, after a switch
//    to B, B's own 409 each show the toast once and reload. After 84a it fails
//    if the once-guard is not keyed by session (probe P3).
//
// The toast is a single `.toast[role=status]` element, "latest message wins",
// shown for 2.2 s. A second toast with the same text changes no text, so a
// MutationObserver installed before the page's scripts also watches the
// element's class and records the text each time it gains `show` (`shows`).
// Every release waits for the toast to hide first, so a repeat shows up as a
// second class change.
//
// Each test starts its own server on a fresh database (the harness's
// `withServerOnFreshDb`), signs a new c1 therapist in with SQL (`signIn`),
// creates draft A on p1 and draft B on p2 over HTTP, and moves A's
// "createdAt" back to 2000 as admin so B is the draft /session opens (checked
// in SQL). The seed has no sessions. Rows are read as admin with `db.query`.
//
// The browser: playwright's bundled Chromium headless shell, else the
// installed Google Chrome (`channel: "chrome"`), else the test fails with
// both errors and the fix. It is never skipped.
//
// Every request and response on /api/sessions/<A or B> and their /finish is
// recorded in order, with its method (and the response's status), and every
// `pageerror` is collected: there must be none. Every wait on a held request
// is bounded at 10 s and fails with a named error. Each wait for a response
// is set up before the action that triggers it.

const TIMEOUT = SERVER_START_MS + 120_000;
const HELD_MS = 10_000;

const LATE = "جلسة منتهية — لم تُحفظ التعديلات الأخيرة";

/** The two spans in the wizard's top bar: index 0 the therapist, index 1 the save hint. */
const HINT = ".view > div.no-print:first-child > span.meta";
const SIDEBAR = 'a.nav-item[href="/session"]';
const P1_LINK = '.view a[href="/patients/p1"]';
const P2_LINK = '.view a[href="/patients/p2"]';

/** Launches Chromium: the bundled one, else Google Chrome. */
async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #84 tests.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

type Ctx = { db: TestDb; server: Server; defer: (cleanup: () => unknown) => void };

/** One recorded request or response on a session's own paths. */
type Ev = { kind: "request" | "response"; method: string; path: string; status?: number; t: number };

type Seen = { toast: string[]; hint: string[]; shows: string[] };

type Two = {
  page: Page;
  cookie: string;
  a: string;
  b: string;
  aPath: string;
  bPath: string;
  events: Ev[];
  pageErrors: string[];
};

/** A PATCH over HTTP that must answer 200. */
async function patchOverHttp(server: Server, cookie: string, id: string, body: unknown) {
  const res = await request(server.base, "PATCH", `/api/sessions/${id}`, { cookie, body });
  expect(res.status, `PATCH /api/sessions/${id} ${JSON.stringify(body)}: ${JSON.stringify(res.body).slice(0, 300)}`).toBe(200);
}

/** A /finish over HTTP that must answer 200 with a final session. */
async function finishOverHttp(server: Server, cookie: string, id: string) {
  const res = await request(server.base, "POST", `/api/sessions/${id}/finish`, { cookie });
  expect(
    { status: res.status, sessionStatus: res.body?.session?.status },
    `POST /api/sessions/${id}/finish: ${JSON.stringify(res.body).slice(0, 300)}`,
  ).toEqual({ status: 200, sessionStatus: "final" });
}

async function createDraft(server: Server, cookie: string, patientId: string): Promise<string> {
  const res = await request(server.base, "POST", "/api/sessions", { cookie, body: { patientId } });
  expect(res.status, `POST /api/sessions ${patientId}: ${JSON.stringify(res.body).slice(0, 300)}`).toBe(201);
  return res.body.session.id as string;
}

/**
 * The common setup: a c1 therapist signed in with SQL; draft A on p1 and
 * draft B on p2 made over HTTP with their dialogues; A's "createdAt" moved
 * back so B is the top draft (checked in SQL); and a signed-in page with both
 * sessions' requests and responses recorded, page errors collected, the hint
 * and toast texts observed, and each time the toast gains `show` recorded.
 * Not navigated yet, so a test can add its `page.route` first. The browser is
 * closed in a deferred cleanup.
 */
async function setup(ctx: Ctx): Promise<Two> {
  const { db, server } = ctx;
  const { cookie, token } = await signIn(server.base, db, { clinicId: "c1", role: "therapist" });
  const a = await createDraft(server, cookie, "p1");
  const b = await createDraft(server, cookie, "p2");
  await patchOverHttp(server, cookie, a, { dialogue: "نص أ" });
  await patchOverHttp(server, cookie, b, { dialogue: "نص ب" });
  await db.query(`UPDATE sessions SET "createdAt" = '2000-01-01T00:00:00.000Z' WHERE id = $1`, [a]);
  const top = await db.query(
    `SELECT id FROM sessions WHERE clinic_id='c1' AND status='draft' ORDER BY "createdAt" COLLATE "C" DESC LIMIT 1`,
  );
  expect(
    top.map((r) => r.id),
    `precondition: B (${b}) is the top draft, not A (${a})`,
  ).toEqual([b]);

  const browser = await launchBrowser();
  ctx.defer(() => browser.close());
  const bctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await bctx.addCookies([{ name: "mada_session", value: token, url: server.base }]);
  const page = await bctx.newPage();

  const aPath = `/api/sessions/${a}`;
  const bPath = `/api/sessions/${b}`;
  const watched = new Set([aPath, `${aPath}/finish`, bPath, `${bPath}/finish`]);
  const events: Ev[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (watched.has(path)) events.push({ kind: "request", method: r.method(), path, t: Date.now() });
  });
  page.on("response", (r) => {
    const path = new URL(r.url()).pathname;
    if (watched.has(path)) {
      events.push({ kind: "response", method: r.request().method(), path, status: r.status(), t: Date.now() });
    }
  });
  const pageErrors: string[] = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));

  await page.addInitScript((hintSel: string) => {
    const seen = { toast: [] as string[], hint: [] as string[], shows: [] as string[] };
    (window as unknown as { __seen: typeof seen }).__seen = seen;
    const note = (list: string[], text: string) => {
      if (text && list[list.length - 1] !== text) list.push(text);
    };
    // Toast elements that had the class `show` on the previous scan.
    const shown = new WeakSet<Element>();
    const scan = () => {
      for (const el of document.querySelectorAll(".toast[role=status]")) {
        const text = (el.textContent ?? "").trim();
        note(seen.toast, text);
        if (el.classList.contains("show")) {
          if (!shown.has(el)) {
            shown.add(el);
            seen.shows.push(text);
          }
        } else {
          shown.delete(el);
        }
      }
      const hint = document.querySelectorAll(hintSel)[1];
      if (hint) note(seen.hint, (hint.textContent ?? "").trim());
    };
    new MutationObserver(scan).observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["class"],
    });
  }, HINT);

  return { page, cookie, a, b, aPath, bPath, events, pageErrors };
}

const seen = (page: Page) => page.evaluate(() => (window as unknown as { __seen: Seen }).__seen);
const toastOf = (page: Page) => page.locator(".toast[role=status]");

/** The toast's class is exactly "toast" (hidden), polled for 5 s. */
async function toastHidden(page: Page, when: string) {
  const c = await pollFor(() => toastOf(page).getAttribute("class"), (v) => v === "toast", 5000);
  expect(c, `precondition (${when}): the toast is hidden`).toBe("toast");
}

/** The save hint's trimmed text; a marker string when the wizard's top bar isn't there. */
async function hintText(page: Page): Promise<string> {
  const n = await page.locator(HINT).count();
  if (n !== 2) return `<${HINT} count ${n}, not 2>`;
  return ((await page.locator(HINT).nth(1).textContent()) ?? "").trim();
}

/** Precondition once a wizard shows: two spans, the first the therapist's. */
async function hintPrecondition(page: Page, when: string) {
  expect(await page.locator(HINT).count(), `precondition (${when}): ${HINT} count`).toBe(2);
  expect(
    ((await page.locator(HINT).nth(0).textContent()) ?? "").trim().startsWith("المعالج:"),
    `precondition (${when}): ${HINT} nth(0) starts with "المعالج:"`,
  ).toBe(true);
}

const describeEvents = (t: Two) =>
  JSON.stringify(t.events.map((e) => `${e.kind} ${e.method} ${e.path}${e.status === undefined ? "" : ` ${e.status}`}`));
const requestsOf = (t: Two, method: string, path: string, from = 0) =>
  t.events.slice(from).filter((e) => e.kind === "request" && e.method === method && e.path === path);
const responseStatuses = (t: Two, method: string, path: string) =>
  t.events.filter((e) => e.kind === "response" && e.method === method && e.path === path).map((e) => e.status);

/** Polls `read` until `ok` or `ms` passes; returns the last value. */
async function pollFor<T>(read: () => Promise<T> | T, ok: (v: T) => boolean, ms: number): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v) || Date.now() > deadline) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** `p`, or a named error after `ms`. */
async function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms / 1000} s waiting for ${what}`)), ms);
  });
  try {
    return await Promise.race([p, limit]);
  } finally {
    clearTimeout(timer);
  }
}

async function sessionRow(db: TestDb, id: string) {
  const rows = await db.query(`SELECT status, step, dialogue FROM sessions WHERE id = $1`, [id]);
  expect(rows.length, `sessions row ${id}`).toBe(1);
  return rows[0];
}

type Release = { kind: "continue" } | { kind: "abort" } | { kind: "fulfill"; status: number; body: unknown };

/**
 * One `page.route` on A's own URL. It counts requests by method, holds the
 * `nth` request of `method` until the test releases it, and continues the
 * rest. `held` resolves when the held request reaches the route.
 */
async function holdA(t: Two, base: string, method: string, nth: number) {
  let onHeld!: () => void;
  const heldP = new Promise<void>((r) => (onHeld = r));
  let onRelease!: (how: Release) => void;
  const released = new Promise<Release>((r) => (onRelease = r));
  const counts: Record<string, number> = {};
  await t.page.route(`${base}${t.aPath}`, async (route) => {
    const m = route.request().method();
    counts[m] = (counts[m] ?? 0) + 1;
    if (m !== method || counts[m] !== nth) {
      await route.continue();
      return;
    }
    onHeld();
    const how = await released;
    if (how.kind === "continue") await route.continue();
    else if (how.kind === "abort") await route.abort("failed");
    else await route.fulfill({ status: how.status, contentType: "application/json", body: JSON.stringify(how.body) });
  });
  const label = `A's ${method} #${nth} to reach the route`;
  return {
    counts,
    held: () => within(heldP, HELD_MS, label),
    release: (how: Release) => onRelease(how),
  };
}

/** Opens /session?id=A and waits for the wizard to settle. */
async function openA(ctx: Ctx, t: Two) {
  await t.page.goto(`${ctx.server.base}/session?id=${t.a}`);
  await t.page.locator("textarea.tall, .wiz-steps").first().waitFor({ state: "visible", timeout: 15_000 });
  await t.page.waitForLoadState("networkidle");
  await hintPrecondition(t.page, "A open");
}

/** "B on screen": the path, then the patient links, then the textarea count, then its value. */
async function bOnScreen(t: Two, dialogue = "نص ب") {
  const { page } = t;
  const u = new URL(page.url());
  expect({ path: u.pathname, search: u.search }, "B on screen: the path and location.search").toEqual({
    path: "/session",
    search: "",
  });
  expect(
    { p2: await page.locator(P2_LINK).count(), p1: await page.locator(P1_LINK).count() },
    "B on screen: the patient links (p2 is B's, p1 is A's)",
  ).toEqual({ p2: 1, p1: 0 });
  expect(await page.locator("textarea.tall").count(), "B on screen: textarea.tall count").toBe(1);
  expect(await page.locator("textarea.tall").inputValue(), "B on screen: textarea.tall value").toBe(dialogue);
}

/** Clicks the sidebar link and waits for B's wizard. */
async function switchToB(t: Two) {
  await t.page.locator(SIDEBAR).click();
  await t.page.locator(P2_LINK).waitFor({ state: "visible", timeout: 15_000 });
  await bOnScreen(t);
  await hintPrecondition(t.page, "B open");
}

/** A wait for the next PATCH response on `path`, set up before the action that sends it. */
const nextPatch = (page: Page, path: string, timeout: number) =>
  page.waitForResponse((r) => r.request().method() === "PATCH" && new URL(r.url()).pathname === path, { timeout });

describe("#84: the late-edits message shows once per session when two saves get not_draft (browser)", () => {
  it(
    "T1: finish and a held autosave both get not_draft: one toast, one reload",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const { page } = t;
        await patchOverHttp(ctx.server, t.cookie, t.a, { step: 2 });
        const hold = await holdA(t, ctx.server.base, "PATCH", 1);

        await page.goto(`${ctx.server.base}/session?id=${t.a}`);
        const next = page.getByRole("button", { name: "التالي", exact: true });
        await next.waitFor({ state: "visible", timeout: 15_000 });
        await page.waitForLoadState("networkidle");
        await hintPrecondition(page, "A open at step 2");

        await next.click();
        const finishButton = page.getByRole("button", { name: "إنهاء وحفظ الجلسة", exact: true });
        await finishButton.waitFor({ state: "visible", timeout: 5000 });
        // The autosave PATCH for step 3 reaches the route and is held.
        await hold.held();

        await finishOverHttp(ctx.server, t.cookie, t.a);

        const finishPatch = nextPatch(page, t.aPath, 15_000);
        await finishButton.click();
        const fres = await finishPatch;
        expect(fres.status(), `precondition: finish()'s PATCH A status; ${describeEvents(t)}`).toBe(409);

        const hint = await pollFor(() => hintText(page), (h) => h === LATE, 5000);
        expect(hint, "precondition: the hint").toBe(LATE);
        const gets = await pollFor(() => requestsOf(t, "GET", t.aPath).length, (n) => n === 2, 5000);
        expect(gets, `precondition: GET A requests (the load and one reload); ${describeEvents(t)}`).toBe(2);
        expect((await seen(page)).shows, "precondition: toast shows").toEqual([LATE]);
        await toastHidden(page, "before the release");

        const mark = t.events.length;
        const heldPatch = nextPatch(page, t.aPath, HELD_MS);
        hold.release({ kind: "continue" });
        const hres = await heldPatch;
        expect(hres.status(), `precondition: the held PATCH A status; ${describeEvents(t)}`).toBe(409);
        await page.waitForTimeout(2000);

        expect(responseStatuses(t, "PATCH", t.aPath), `(a) PATCH A responses; ${describeEvents(t)}`).toEqual([409, 409]);
        expect((await seen(page)).shows, "(b) toast shows").toEqual([LATE]);
        expect(requestsOf(t, "GET", t.aPath).length, `(c) GET A requests in total; ${describeEvents(t)}`).toBe(2);
        expect(requestsOf(t, "GET", t.aPath, mark), `(c) GET A requests after the release; ${describeEvents(t)}`).toEqual([]);
        expect(await hintText(page), "(d) the hint").toBe(LATE);
        expect(await finishButton.count(), "(e) the finish button count").toBe(0);
        expect(
          requestsOf(t, "POST", `${t.aPath}/finish`),
          `(f) POST ${t.aPath}/finish from the page; ${describeEvents(t)}`,
        ).toEqual([]);
        expect(await sessionRow(ctx.db, t.a), "(g) A's row in SQL").toEqual({ status: "final", step: 2, dialogue: "نص أ" });
        expect(t.pageErrors, "(h) page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "T2: two autosaves both get not_draft: one toast, one reload",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const { page } = t;
        const hold = await holdA(t, ctx.server.base, "PATCH", 1);
        await openA(ctx, t);

        await page.locator("textarea.tall").fill("نص أ ١");
        await hold.held();

        await finishOverHttp(ctx.server, t.cookie, t.a);

        const second = nextPatch(page, t.aPath, 15_000);
        await page.locator("textarea.tall").fill("نص أ ٢");
        const sres = await second;
        expect(sres.status(), `precondition: the 2nd PATCH A status; ${describeEvents(t)}`).toBe(409);

        const hint = await pollFor(() => hintText(page), (h) => h === LATE, 5000);
        expect(hint, "precondition: the hint").toBe(LATE);
        const value = await pollFor(() => page.locator("textarea.tall").inputValue(), (v) => v === "نص أ", 5000);
        expect(value, "precondition: textarea.tall shows A's saved text").toBe("نص أ");
        const gets = await pollFor(() => requestsOf(t, "GET", t.aPath).length, (n) => n === 2, 5000);
        expect(gets, `precondition: GET A requests (the load and one reload); ${describeEvents(t)}`).toBe(2);
        expect((await seen(page)).shows, "precondition: toast shows").toEqual([LATE]);
        await toastHidden(page, "before the release");

        const mark = t.events.length;
        const heldPatch = nextPatch(page, t.aPath, HELD_MS);
        hold.release({ kind: "continue" });
        const hres = await heldPatch;
        expect(hres.status(), `precondition: the held PATCH A status; ${describeEvents(t)}`).toBe(409);
        await page.waitForTimeout(2000);

        expect(responseStatuses(t, "PATCH", t.aPath), `(a) PATCH A responses; ${describeEvents(t)}`).toEqual([409, 409]);
        expect((await seen(page)).shows, "(b) toast shows").toEqual([LATE]);
        expect(requestsOf(t, "GET", t.aPath).length, `(c) GET A requests in total; ${describeEvents(t)}`).toBe(2);
        expect(requestsOf(t, "GET", t.aPath, mark), `(c) GET A requests after the release; ${describeEvents(t)}`).toEqual([]);
        expect(await hintText(page), "(d) the hint").toBe(LATE);
        expect(await page.locator("textarea.tall").inputValue(), "(e) textarea.tall").toBe("نص أ");
        expect(await sessionRow(ctx.db, t.a), "(f) A's row in SQL").toMatchObject({ status: "final", dialogue: "نص أ" });
        expect(t.pageErrors, "(g) page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "T3 (control): A's not_draft and then B's own not_draft each show the toast and reload",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const { page } = t;
        await openA(ctx, t);
        await finishOverHttp(ctx.server, t.cookie, t.a);

        const aPatch = nextPatch(page, t.aPath, 15_000);
        await page.locator("textarea.tall").fill("نص أ متأخر");
        const ares = await aPatch;
        expect(ares.status(), `precondition: the PATCH A status; ${describeEvents(t)}`).toBe(409);

        const aHint = await pollFor(() => hintText(page), (h) => h === LATE, 5000);
        expect(aHint, "precondition: A's hint").toBe(LATE);
        const gets = await pollFor(() => requestsOf(t, "GET", t.aPath).length, (n) => n === 2, 5000);
        expect(gets, `precondition: GET A requests (the load and one reload); ${describeEvents(t)}`).toBe(2);
        await toastHidden(page, "after A's not_draft");
        expect((await seen(page)).shows, "precondition: toast shows").toEqual([LATE]);

        await switchToB(t);

        await finishOverHttp(ctx.server, t.cookie, t.b);
        const bPatch = nextPatch(page, t.bPath, 15_000);
        await page.locator("textarea.tall").fill("نص ب ٣");
        const bres = await bPatch;
        expect(bres.status(), `precondition: the PATCH B status; ${describeEvents(t)}`).toBe(409);

        const shows = await pollFor(
          async () => (await seen(page)).shows,
          (v) => v.length === 2 && v[0] === LATE && v[1] === LATE,
          5000,
        );
        expect(shows, "(a) toast shows").toEqual([LATE, LATE]);
        const bHint = await pollFor(() => hintText(page), (h) => h === LATE, 5000);
        expect(bHint, "(b) B's hint").toBe(LATE);
        const value = await pollFor(() => page.locator("textarea.tall").inputValue(), (v) => v === "نص ب", 5000);
        expect(value, "(c) textarea.tall shows B's saved text").toBe("نص ب");
        expect(
          requestsOf(t, "GET", t.bPath).length,
          `(d) GET B requests (the load and one reload); ${describeEvents(t)}`,
        ).toBe(2);
        expect(await sessionRow(ctx.db, t.b), "(e) B's row in SQL").toMatchObject({ status: "final", dialogue: "نص ب" });
        expect(t.pageErrors, "(f) page errors").toEqual([]);
      }),
    TIMEOUT,
  );
});
