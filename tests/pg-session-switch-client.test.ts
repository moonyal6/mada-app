import { chromium, type Browser, type Page } from "playwright";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, request, signIn, withServerOnFreshDb, type Server, type TestDb } from "./pg/harness.mjs";

// S1–S7 of #82 (the session wizard applies a late response to the session
// now on screen), in a real browser against `next start` on a fresh database,
// written before the implementation, in a separate session, from the approved
// spec (v2, with the approval's two corrections). PR 82-0 ships them with no
// app code.
//
// The switch: the therapist is on /session?id=A and clicks the sidebar link
// "الجلسة السريرية" (/session), which opens the most recent draft, B. Next
// keeps the wizard mounted, so a response for A that lands after the switch
// reaches B's wizard. Each test holds one of A's responses with `page.route`,
// switches, checks B is on screen, then releases it.
//
// What each does on main, where the wizard applies every response it gets:
//  - S1: A's held load GET replaces B's row: the p1 link and "نص أ" are on
//    screen. Red on main by design, at "B on screen", until 82a merges.
//  - S2: A's aborted load GET sets the missing card, which replaces B's
//    wizard: the p2 link is gone. Red on main by design, at "B on screen",
//    until 82a merges.
//  - S3: A's held reload GET (after A's 409) puts A's final row on B: the
//    textarea shows "نص أ". Red on main by design, at "B on screen", until
//    82a merges.
//  - S4: A's held autosave answers 409; the not_draft path reloads A's row
//    onto B: the textarea shows "نص أ". Red on main by design, at "B on
//    screen", until 82a merges.
//  - S5: A's held autosave answers 500; B's hint shows "تعذّر الحفظ — يُعاد
//    تلقائياً". Red on main by design, at the hint, until 82a merges.
//  - S5b: A's held autosave answers 200; B's hint shows "حُفظ تلقائياً". Red
//    on main by design, at the hint, until 82a merges.
//  - S6: a control, green on main by design: B's own edits save, and B's own
//    409 not_draft still shows the late-edits line and reloads B. After 82a it
//    fails if the guards drop the current session's responses (probes P6,
//    P10, P11).
//  - S7: finish()'s held PATCH for A answers 409; the not_draft path reloads
//    A's row (step 3) onto B: no textarea. Red on main by design, at "B on
//    screen", until 82a merges.
//
// The spec's timing note: on main, `onNotDraft` changes identity on the
// switch, which re-arms A's 800 ms autosave until B's load lands. That
// applies to S5b on main (a slow B load could add a 2nd PATCH A, so S5b
// checks the hint before the PATCH A response list, as the approval asked)
// and to S5 and S5b under probe P5. It does not apply to S5 on main, which
// fails at the hint first. The PATCH counts assume B's load lands in under
// 800 ms on a local server.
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
// `pageerror` is collected: there must be none. A MutationObserver installed
// before the page's scripts records every text the save hint and the toast
// ever show, for the "never showed" checks. Every wait on a held request is
// bounded at 10 s and fails with a named error.

const TIMEOUT = SERVER_START_MS + 120_000;
const HELD_MS = 10_000;

const LATE = "جلسة منتهية — لم تُحفظ التعديلات الأخيرة";
const SAVE_ERROR = "تعذّر الحفظ — يُعاد تلقائياً";
const SAVED = "حُفظ تلقائياً";
const FINISHED = "جلسة منتهية";
const MISSING = "الجلسة غير موجودة";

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
        "could not launch a browser for the #82 tests.\n" +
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

type Seen = { toast: string[]; hint: string[] };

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
 * sessions' requests and responses recorded, page errors collected, and the
 * hint and toast texts observed. Not navigated yet, so a test can add its
 * `page.route` first. The browser is closed in a deferred cleanup.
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
    const seen = { toast: [] as string[], hint: [] as string[] };
    (window as unknown as { __seen: typeof seen }).__seen = seen;
    const note = (list: string[], text: string) => {
      if (text && list[list.length - 1] !== text) list.push(text);
    };
    const scan = () => {
      for (const el of document.querySelectorAll(".toast[role=status]")) note(seen.toast, (el.textContent ?? "").trim());
      const hint = document.querySelectorAll(hintSel)[1];
      if (hint) note(seen.hint, (hint.textContent ?? "").trim());
    };
    new MutationObserver(scan).observe(document, { subtree: true, childList: true, characterData: true });
  }, HINT);

  return { page, cookie, a, b, aPath, bPath, events, pageErrors };
}

const seen = (page: Page) => page.evaluate(() => (window as unknown as { __seen: Seen }).__seen);
const toastOf = (page: Page) => page.locator(".toast[role=status]");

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

/** "Edit B": fill, wait for the PATCH B response, then 200, the saved hint, and SQL. */
async function editB(ctx: Ctx, t: Two, text = "نص ب ٢") {
  const { page } = t;
  const patch = page.waitForResponse(
    (r) => r.request().method() === "PATCH" && new URL(r.url()).pathname === t.bPath,
    { timeout: 15_000 },
  );
  await page.locator("textarea.tall").fill(text);
  const res = await patch;
  expect(res.status(), `Edit B: the PATCH B status; ${describeEvents(t)}`).toBe(200);
  const hint = await pollFor(() => hintText(page), (h) => h === SAVED, 5000);
  expect(hint, "Edit B: the hint").toBe(SAVED);
  expect((await sessionRow(ctx.db, t.b)).dialogue, "Edit B: B's dialogue in SQL").toBe(text);
}

describe("#82: the wizard ignores a late response for a session no longer on screen (browser)", () => {
  it(
    "S1: A's load GET, held past the switch, does not replace B",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const { page } = t;
        const hold = await holdA(t, ctx.server.base, "GET", 1);
        await page.goto(`${ctx.server.base}/session?id=${t.a}`);
        await hold.held();
        await switchToB(t);

        const response = page.waitForResponse(
          (r) => r.request().method() === "GET" && new URL(r.url()).pathname === t.aPath,
          { timeout: HELD_MS },
        );
        hold.release({ kind: "continue" });
        await response;
        await page.waitForTimeout(1500);

        await bOnScreen(t);
        expect(await page.getByText(MISSING).count(), "the missing card").toBe(0);
        expect(
          { a: requestsOf(t, "PATCH", t.aPath).length, b: requestsOf(t, "PATCH", t.bPath).length },
          `PATCH requests; ${describeEvents(t)}`,
        ).toEqual({ a: 0, b: 0 });
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "S2: A's load GET, failing after the switch, does not show the missing card on B",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const { page } = t;
        const hold = await holdA(t, ctx.server.base, "GET", 1);
        await page.goto(`${ctx.server.base}/session?id=${t.a}`);
        await hold.held();
        await switchToB(t);

        hold.release({ kind: "abort" });
        await page.waitForTimeout(1500);

        await bOnScreen(t);
        expect(await page.getByText(MISSING).count(), "the missing card").toBe(0);
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "S3: A's reload GET after A's 409, held past the switch, does not replace B",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const { page } = t;
        const hold = await holdA(t, ctx.server.base, "GET", 2);
        await openA(ctx, t);
        await finishOverHttp(ctx.server, t.cookie, t.a);

        const patch = page.waitForResponse(
          (r) => r.request().method() === "PATCH" && new URL(r.url()).pathname === t.aPath,
          { timeout: 15_000 },
        );
        await page.locator("textarea.tall").fill("نص أ متأخر");
        const res = await patch;
        expect(res.status(), `precondition: the PATCH A status; ${describeEvents(t)}`).toBe(409);
        const aHint = await pollFor(() => hintText(page), (h) => h === LATE, 5000);
        expect(aHint, "precondition: A's hint").toBe(LATE);
        await hold.held();

        await switchToB(t);
        hold.release({ kind: "continue" });
        await page.waitForTimeout(2000);

        await bOnScreen(t);
        expect(await hintText(page), "the hint").toBe("");
        expect(await hintText(page), "the hint").not.toBe(LATE);
        expect(await hintText(page), "the hint").not.toBe(FINISHED);
        await editB(ctx, t);
        expect(await sessionRow(ctx.db, t.a), "A's row in SQL").toMatchObject({ status: "final", dialogue: "نص أ" });
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "S4: A's autosave answering 409 after the switch changes nothing on B",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const { page } = t;
        const hold = await holdA(t, ctx.server.base, "PATCH", 1);
        await openA(ctx, t);
        await finishOverHttp(ctx.server, t.cookie, t.a);

        await page.locator("textarea.tall").fill("نص أ متأخر");
        await hold.held();
        await switchToB(t);

        const mark = t.events.length;
        hold.release({ kind: "continue" });
        await page.waitForTimeout(2000);

        await bOnScreen(t);
        expect(await hintText(page), "the hint").toBe("");
        const s = await seen(page);
        expect(s.hint, "hint texts ever shown").not.toContain(LATE);
        expect(s.toast, "toast texts ever shown").not.toContain(LATE);
        expect(requestsOf(t, "GET", t.aPath, mark), `GET requests of A after the release; ${describeEvents(t)}`).toEqual([]);
        expect(responseStatuses(t, "PATCH", t.aPath), `PATCH A responses; ${describeEvents(t)}`).toEqual([409]);
        await editB(ctx, t);
        expect(await sessionRow(ctx.db, t.a), "A's row in SQL").toMatchObject({ status: "final", dialogue: "نص أ" });
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "S5: A's autosave answering 500 after the switch leaves B's hint empty and is not retried",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const { page } = t;
        const hold = await holdA(t, ctx.server.base, "PATCH", 1);
        await openA(ctx, t);

        await page.locator("textarea.tall").fill("نص أ ٢");
        await hold.held();
        await switchToB(t);

        hold.release({ kind: "fulfill", status: 500, body: { error: "boom" } });
        await page.waitForTimeout(6000);

        await bOnScreen(t);
        expect(await hintText(page), "the hint").toBe("");
        expect((await seen(page)).hint, "hint texts ever shown").not.toContain(SAVE_ERROR);
        expect(
          { a: requestsOf(t, "PATCH", t.aPath).length, b: requestsOf(t, "PATCH", t.bPath).length },
          `PATCH requests; ${describeEvents(t)}`,
        ).toEqual({ a: 1, b: 0 });
        expect((await sessionRow(ctx.db, t.a)).dialogue, "A's dialogue in SQL").toBe("نص أ");
        expect((await sessionRow(ctx.db, t.b)).dialogue, "B's dialogue in SQL").toBe("نص ب");
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "S5b: A's autosave answering 200 after the switch does not show the saved hint on B",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const { page } = t;
        const hold = await holdA(t, ctx.server.base, "PATCH", 1);
        await openA(ctx, t);

        await page.locator("textarea.tall").fill("نص أ ٢");
        await hold.held();
        await switchToB(t);

        hold.release({ kind: "continue" });
        await page.waitForTimeout(2000);

        // The hint checks come before the PATCH A list (approval note 1).
        expect(await hintText(page), "the hint").toBe("");
        expect((await seen(page)).hint, "hint texts ever shown so far").not.toContain(SAVED);
        expect(responseStatuses(t, "PATCH", t.aPath), `PATCH A responses; ${describeEvents(t)}`).toEqual([200]);
        expect((await sessionRow(ctx.db, t.a)).dialogue, "A's dialogue in SQL").toBe("نص أ ٢");
        await bOnScreen(t);
        await editB(ctx, t);
        expect((await sessionRow(ctx.db, t.a)).dialogue, "A's dialogue in SQL after Edit B").toBe("نص أ ٢");
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "S6 (control): after the switch, B's own save and B's own 409 not_draft still work",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const { page } = t;
        await openA(ctx, t);
        await switchToB(t);
        await editB(ctx, t);
        expect((await sessionRow(ctx.db, t.a)).dialogue, "A's dialogue in SQL").toBe("نص أ");

        await finishOverHttp(ctx.server, t.cookie, t.b);
        const patch = page.waitForResponse(
          (r) => r.request().method() === "PATCH" && new URL(r.url()).pathname === t.bPath,
          { timeout: 15_000 },
        );
        await page.locator("textarea.tall").fill("نص ب ٣");
        await patch;
        expect(responseStatuses(t, "PATCH", t.bPath)[1], `the 2nd PATCH B status; ${describeEvents(t)}`).toBe(409);
        const hint = await pollFor(() => hintText(page), (h) => h === LATE, 5000);
        expect(hint, "the hint").toBe(LATE);
        const toast = await pollFor(() => toastOf(page).textContent(), (v) => v === LATE, 5000);
        expect(toast, "the toast").toBe(LATE);
        const reloaded = await pollFor(
          () => {
            const at = t.events.findIndex(
              (e) => e.kind === "response" && e.method === "PATCH" && e.path === t.bPath && e.status === 409,
            );
            return at >= 0 && requestsOf(t, "GET", t.bPath, at + 1).length > 0;
          },
          (v) => v,
          5000,
        );
        expect(reloaded, `a GET ${t.bPath} after the 409; ${describeEvents(t)}`).toBe(true);
        const value = await pollFor(() => page.locator("textarea.tall").inputValue(), (v) => v === "نص ب ٢", 5000);
        expect(value, "textarea.tall shows B's saved text").toBe("نص ب ٢");
        expect(await sessionRow(ctx.db, t.b), "B's row in SQL").toMatchObject({ status: "final", dialogue: "نص ب ٢" });
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "S7: finish()'s PATCH for A answering 409 after the switch changes nothing on B",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const { page } = t;
        await patchOverHttp(ctx.server, t.cookie, t.a, { step: 3 });
        const hold = await holdA(t, ctx.server.base, "PATCH", 1);
        await openA(ctx, t);
        const finishButton = page.getByRole("button", { name: "إنهاء وحفظ الجلسة", exact: true });
        await finishButton.waitFor({ state: "visible", timeout: 15_000 });
        await finishOverHttp(ctx.server, t.cookie, t.a);

        await finishButton.click();
        await hold.held();
        await switchToB(t);

        const mark = t.events.length;
        hold.release({ kind: "continue" });
        await page.waitForTimeout(2000);

        await bOnScreen(t);
        expect(await hintText(page), "the hint").toBe("");
        expect(
          requestsOf(t, "POST", `${t.aPath}/finish`),
          `POST ${t.aPath}/finish from the page; ${describeEvents(t)}`,
        ).toEqual([]);
        const s = await seen(page);
        expect(s.hint, "hint texts ever shown").not.toContain(LATE);
        expect(s.toast, "toast texts ever shown").not.toContain(LATE);
        expect(requestsOf(t, "GET", t.aPath, mark), `GET requests of A after the release; ${describeEvents(t)}`).toEqual([]);
        await editB(ctx, t);
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );
});
