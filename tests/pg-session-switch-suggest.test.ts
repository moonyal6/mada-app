import { chromium, type Browser, type Page } from "playwright";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, request, signIn, withServerOnFreshDb, type Server, type TestDb } from "./pg/harness.mjs";

// T1–T5 of #97 (a late suggestion for one session is saved as another
// session's suggestedDx after a switch), in a real browser against
// `next start` on a fresh database, written before the implementation, in a
// separate session, from the approved spec (v3, with the approvals' notes).
// PR 97-0 ships them with no app code.
//
// The switch is #82's: the therapist is on /session?id=A and clicks the
// sidebar link "الجلسة السريرية" (/session), which opens the most recent
// draft, B. Next keeps the wizard mounted, and with both sessions on step 0
// StepAssess stays mounted too, so its suggestion panel, spinner and error
// line carry over to B, and a late suggest reply for A calls
// `update({ suggestedDx })` on whatever row is on screen.
//
// What each does on main, where StepAssess is not keyed by session and the
// suggest reply is applied to the row on screen:
//  - T1: A's suggest reply, held past the switch and released with A's
//    impressions, is saved into B's row. Red on main by design, at a1 (SQL B
//    "suggestedDx" holds A's impressions), until 97a merges.
//  - T2: A's suggest request, held past the switch and then let through to
//    the real server's 502, shows A's error line on B. Red on main by design,
//    at a1 (the error line), until 97a merges.
//  - T3: a panel A's suggest filled before the switch is still shown on B.
//    Red on main by design, at a1 (the panel on B), until 97a merges.
//  - T4: a control, green on main by design and on 97a: B's own suggestion,
//    asked for after the switch, reaches B's panel, B's SQL row and B's
//    step 1 chips. After 97a it fails if the guard drops the current
//    session's suggestion (probes P4, P6).
//  - T5: A's suggest reply that lands after the click but before B's row
//    lands. Red on main by design, at a3, until 97a merges: A's panel, set
//    while A's row was still on screen, stays on B in the unkeyed StepAssess
//    (both rows are on step 0, so React reuses the instance). Its a1/a2 (A's
//    panel on A's screen, PATCH A 200, SQL A = A's impressions) pass on main.
//    It is also an over-guard control for 97a: under P5/P6 it fails at a2.
//
// POST /api/sessions/<id>/suggest is faked with `page.route`, and why: the
// harness pins `ANTHROPIC_API_KEY=""`, so the real route answers 502
// `not_configured`, and tests must never call a real model. T1, T3, T4 and T5
// fulfil it with a fixed reply. T2 is the exception: it holds the request and
// then lets it `continue` to the real server, which answers that real 502.
// Everything else is real: the page loads, the autosave PATCH and the rows,
// read as admin with SQL. "suggestedDx" is a text column holding JSON, so it
// is compared parsed.
//
// Each test starts its own server on a fresh database (the harness's
// `withServerOnFreshDb`), signs a new c1 therapist in with SQL (`signIn`),
// creates draft A on p1 ("نص أ") and draft B on p2 ("نص ب") over HTTP, and
// moves A's "createdAt" back to 2000 as admin so B is the draft /session
// opens (checked in SQL, with both rows' "suggestedDx" `[]`).
//
// The browser: playwright's bundled Chromium headless shell, else the
// installed Google Chrome (`channel: "chrome"`), else the test fails with
// both errors and the fix. It is never skipped.
//
// Every request and response on /api/sessions/<A or B>, their /finish and
// their /suggest is recorded in order, with its method (and the response's
// status), and every `pageerror` is collected: there must be none. Every
// wait on a held request is bounded at 10 s and fails with a named error;
// every positive on-screen check after an action polls for up to 5 s, and an
// expected PATCH is polled from the event list, then checked with `expect`.

const TIMEOUT = SERVER_START_MS + 120_000;
const HELD_MS = 10_000;

const ASSESS_A = "ملخّص أ";
const IMP_A = ["انطباع أ ١", "انطباع أ ٢"];
const ASSESS_B = "ملخّص ب";
const IMP_B = ["انطباع ب ١"];

/** The two spans in the wizard's top bar: index 0 the therapist, index 1 the save hint. */
const HINT = ".view > div.no-print:first-child > span.meta";
const SIDEBAR = 'a.nav-item[href="/session"]';
const P1_LINK = '.view a[href="/patients/p1"]';
const P2_LINK = '.view a[href="/patients/p2"]';

const SUGGEST_BTN = (p: Page) => p.locator(".view button", { hasText: "اقتراح ملخّص وانطباع من الحوار" });
const SPINNER = (p: Page) => p.locator(".view .status-line", { hasText: "جارٍ التحليل" });
const ERR = (p: Page) => p.locator(".view .status-line", { hasText: "تعذّر توليد الاقتراح" });
/** Class plus text: `getByText("اقتراح للمراجعة")` matches 2 elements. */
const PANEL = (p: Page) => p.locator(".view .reflib", { hasText: "اقتراح للمراجعة" });
const SUGG_CHIPS = (p: Page) => p.locator(".view .chips-label", { hasText: "اقتراح من حوار الجلسة" });
/** StepPlan's other chips label, "تشخيصات شائعة:": proof that step 1 has rendered. */
const STEP1_LABEL = (p: Page) => p.locator(".view .chips-label", { hasText: "تشخيصات شائعة" });
const NEXT = (p: Page) => p.locator(".view button", { hasText: "التالي" });
const INSERT = (p: Page) => p.locator("button", { hasText: "إدراج في ملخّص التقييم" });

/** Launches Chromium: the bundled one, else Google Chrome. */
async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #97 tests.\n" +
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

async function createDraft(server: Server, cookie: string, patientId: string): Promise<string> {
  const res = await request(server.base, "POST", "/api/sessions", { cookie, body: { patientId } });
  expect(res.status, `POST /api/sessions ${patientId}: ${JSON.stringify(res.body).slice(0, 300)}`).toBe(201);
  return res.body.session.id as string;
}

/** A session's row: status, step, dialogue and "suggestedDx" parsed from its JSON text. */
async function sessionRow(db: TestDb, id: string) {
  const rows = await db.query(`SELECT status, step, dialogue, "suggestedDx" FROM sessions WHERE id = $1`, [id]);
  expect(rows.length, `sessions row ${id}`).toBe(1);
  const r = rows[0];
  return { status: r.status, step: r.step, dialogue: r.dialogue, suggestedDx: JSON.parse(r.suggestedDx as string) as unknown };
}

/**
 * The common setup: a c1 therapist signed in with SQL; draft A on p1 and
 * draft B on p2 made over HTTP with their dialogues; A's "createdAt" moved
 * back so B is the top draft (checked in SQL), and both rows' "suggestedDx"
 * `[]`; and a signed-in page with both sessions' requests and responses
 * recorded and page errors collected. Not navigated yet, so a test can add its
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
  expect(
    { a: (await sessionRow(db, a)).suggestedDx, b: (await sessionRow(db, b)).suggestedDx },
    'precondition: "suggestedDx" of A and B in SQL',
  ).toEqual({ a: [], b: [] });

  const browser = await launchBrowser();
  ctx.defer(() => browser.close());
  const bctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await bctx.addCookies([{ name: "mada_session", value: token, url: server.base }]);
  const page = await bctx.newPage();

  const aPath = `/api/sessions/${a}`;
  const bPath = `/api/sessions/${b}`;
  const watched = new Set([aPath, `${aPath}/finish`, `${aPath}/suggest`, bPath, `${bPath}/finish`, `${bPath}/suggest`]);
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

  return { page, cookie, a, b, aPath, bPath, events, pageErrors };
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

/**
 * An expected PATCH: polls the event list for up to 5 s for a PATCH `path`
 * response after event index `from`, then expects it to exist with status 200.
 */
async function patch200(t: Two, path: string, from: number, label: string) {
  const found = await pollFor(
    () => t.events.slice(from).find((e) => e.kind === "response" && e.method === "PATCH" && e.path === path),
    (e) => e !== undefined,
    5000,
  );
  expect(found?.status, `${label}: a PATCH ${path} response after event ${from}, status; ${describeEvents(t)}`).toBe(200);
}

type Release = { kind: "continue" } | { kind: "abort" } | { kind: "fulfill"; status: number; body: unknown };

/**
 * One `page.route` on `path` (a session's own URL or its /suggest). It holds
 * the `nth` request of `method` until the test releases it, and continues the
 * rest. `held` resolves when the held request reaches the route; `body` is
 * that request's post data. Releasing before the request arrives answers it at
 * once.
 */
async function hold(t: Two, base: string, path: string, method: string, nth: number) {
  let onHeld!: () => void;
  const heldP = new Promise<void>((r) => (onHeld = r));
  let onRelease!: (how: Release) => void;
  const released = new Promise<Release>((r) => (onRelease = r));
  let count = 0;
  let body: string | null = null;
  await t.page.route(`${base}${path}`, async (route) => {
    if (route.request().method() !== method || ++count !== nth) {
      await route.continue();
      return;
    }
    body = route.request().postData();
    onHeld();
    const how = await released;
    if (how.kind === "continue") await route.continue();
    else if (how.kind === "abort") await route.abort("failed");
    else await route.fulfill({ status: how.status, contentType: "application/json", body: JSON.stringify(how.body) });
  });
  const label = `${method} ${path} #${nth} to reach the route`;
  return {
    held: () => within(heldP, HELD_MS, label),
    release: (how: Release) => onRelease(how),
    body: () => body,
  };
}

const fulfilA = (): Release => ({ kind: "fulfill", status: 200, body: { assessment: ASSESS_A, impressions: IMP_A } });
const fulfilB = (): Release => ({ kind: "fulfill", status: 200, body: { assessment: ASSESS_B, impressions: IMP_B } });

/** Waits for the response to the suggest POST on `path` (`page.waitForResponse`, bounded at 10 s). */
const suggestResponse = (t: Two, path: string) =>
  t.page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === path, {
    timeout: HELD_MS,
  });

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

/** The panel's count and, when there is exactly one, its text. */
async function panelState(page: Page) {
  const n = await PANEL(page).count();
  return { n, text: n === 1 ? ((await PANEL(page).textContent()) ?? "") : "" };
}

/** Polls 5 s until the panel shows once with `assessment`, then checks the count before the text. */
async function panelShows(page: Page, assessment: string, label: string) {
  const s = await pollFor(() => panelState(page), (v) => v.n === 1 && v.text.includes(assessment), 5000);
  expect(s.n, `${label}: PANEL count`).toBe(1);
  expect(s.text, `${label}: PANEL text`).toContain(assessment);
}

const viewText = async (page: Page) => (await page.locator(".view").textContent()) ?? "";

/**
 * T1 and T2 up to the release: hold A's suggest POST #1, open A, click the
 * suggest button, wait for the held request and check its body and A's
 * spinner, switch, record the spinner and the button's disabled state while
 * the reply is still held, and mark the event index.
 */
async function heldAcrossSwitch(ctx: Ctx, t: Two) {
  const { page } = t;
  const h = await hold(t, ctx.server.base, `${t.aPath}/suggest`, "POST", 1);
  await openA(ctx, t);
  await SUGGEST_BTN(page).click();
  await h.held();
  const sent = h.body();
  expect(sent === null ? null : (JSON.parse(sent) as unknown), "precondition: the held suggest body").toEqual({
    dialogue: "نص أ",
  });
  const spinning = await pollFor(() => SPINNER(page).count(), (n) => n === 1, 5000);
  expect(spinning, "precondition: SPINNER count on A while the reply is held").toBe(1);

  await switchToB(t);
  const spinHeld = await SPINNER(page).count();
  const btns = await SUGGEST_BTN(page).count();
  const btnHeld: boolean | string = btns === 1 ? await SUGGEST_BTN(page).isDisabled() : `<SUGGEST_BTN count ${btns}>`;
  const mark = t.events.length;
  return { h, spinHeld, btnHeld, mark };
}

describe("#97: a suggestion is applied only to the session it was made for (browser)", () => {
  it(
    "T1: A's suggest reply, held past the switch, is not saved into B or shown on B",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const { page } = t;
        const { h, spinHeld, btnHeld, mark } = await heldAcrossSwitch(ctx, t);

        const response = suggestResponse(t, `${t.aPath}/suggest`);
        h.release(fulfilA());
        await response;
        await page.waitForTimeout(3000);

        const b = await sessionRow(ctx.db, t.b);
        expect({ suggestedDx: b.suggestedDx, dialogue: b.dialogue }, 'a1: B\'s "suggestedDx" and dialogue in SQL').toEqual({
          suggestedDx: [],
          dialogue: "نص ب",
        });
        expect(requestsOf(t, "PATCH", t.bPath, mark), `a2: PATCH B requests after the mark; ${describeEvents(t)}`).toEqual([]);
        expect(await PANEL(page).count(), "a3: PANEL count on B").toBe(0);
        expect(await viewText(page), `a3: .view text has no "${ASSESS_A}"`).not.toContain(ASSESS_A);
        expect(await ERR(page).count(), "a3: ERR count on B").toBe(0);
        expect({ spinHeld, btnHeld }, "a4: B's SPINNER count and SUGGEST_BTN disabled while A's reply was held").toEqual({
          spinHeld: 0,
          btnHeld: false,
        });
        expect((await sessionRow(ctx.db, t.a)).suggestedDx, 'a5: A\'s "suggestedDx" in SQL').toEqual([]);

        const mark2 = t.events.length;
        await NEXT(page).click();
        const step1 = await pollFor(() => STEP1_LABEL(page).count(), (n) => n === 1, 5000);
        expect(step1, 'a6: step 1 has rendered (.view .chips-label "تشخيصات شائعة" count)').toBe(1);
        expect(await SUGG_CHIPS(page).count(), "a6: SUGG_CHIPS count on B").toBe(0);
        expect(await page.locator(".view .chip-btn", { hasText: IMP_A[0] }).count(), `a6: .chip-btn "${IMP_A[0]}" count`).toBe(0);
        await patch200(t, t.bPath, mark2, "a6");
        expect((await sessionRow(ctx.db, t.b)).suggestedDx, 'a6: B\'s "suggestedDx" in SQL after the PATCH').toEqual([]);
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "T2: A's suggest error, held past the switch, does not show on B",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const { page } = t;
        const { h, mark } = await heldAcrossSwitch(ctx, t);

        const response = suggestResponse(t, `${t.aPath}/suggest`);
        h.release({ kind: "continue" });
        const res = await response;
        expect(res.status(), `precondition: the real suggest response status; ${describeEvents(t)}`).toBe(502);
        await page.waitForTimeout(2000);

        expect(await ERR(page).count(), "a1: ERR count on B").toBe(0);
        expect(await SPINNER(page).count(), "a2: SPINNER count on B").toBe(0);
        const btns = await pollFor(() => SUGGEST_BTN(page).count(), (n) => n === 1, 5000);
        expect(btns, "a2: SUGGEST_BTN count on B").toBe(1);
        const enabled = await pollFor(() => SUGGEST_BTN(page).isEnabled(), (v) => v, 5000);
        expect(enabled, "a2: SUGGEST_BTN enabled on B").toBe(true);
        expect(requestsOf(t, "PATCH", t.bPath, mark), `a3: PATCH B requests after the mark; ${describeEvents(t)}`).toEqual([]);
        const b = await sessionRow(ctx.db, t.b);
        expect({ suggestedDx: b.suggestedDx, dialogue: b.dialogue }, "a3: B's row in SQL").toEqual({
          suggestedDx: [],
          dialogue: "نص ب",
        });
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "T3: a panel A's suggest filled before the switch does not show on B",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const { page } = t;
        const h = await hold(t, ctx.server.base, `${t.aPath}/suggest`, "POST", 1);
        h.release(fulfilA());
        await openA(ctx, t);
        const mark = t.events.length;
        await SUGGEST_BTN(page).click();

        await panelShows(page, ASSESS_A, "precondition: A's panel");
        await patch200(t, t.aPath, mark, "precondition: A's autosave");
        const a = await pollFor(
          () => sessionRow(ctx.db, t.a),
          (r) => JSON.stringify(r.suggestedDx) === JSON.stringify(IMP_A),
          5000,
        );
        expect(a.suggestedDx, 'precondition: A\'s "suggestedDx" in SQL').toEqual(IMP_A);

        await switchToB(t);

        expect(await PANEL(page).count(), "a1: PANEL count on B").toBe(0);
        expect(await viewText(page), `a1: .view text has no "${ASSESS_A}"`).not.toContain(ASSESS_A);
        expect(await INSERT(page).count(), 'a2: buttons with "إدراج في ملخّص التقييم"').toBe(0);
        expect(
          { b: (await sessionRow(ctx.db, t.b)).suggestedDx, a: (await sessionRow(ctx.db, t.a)).suggestedDx },
          'a3: "suggestedDx" of B and A in SQL',
        ).toEqual({ b: [], a: IMP_A });
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "T4 (control): after the switch, B's own suggestion reaches B",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const { page } = t;
        await openA(ctx, t);
        await switchToB(t);
        const h = await hold(t, ctx.server.base, `${t.bPath}/suggest`, "POST", 1);
        h.release(fulfilB());
        const mark = t.events.length;
        await SUGGEST_BTN(page).click();

        await panelShows(page, ASSESS_B, "a1: B's panel");
        await patch200(t, t.bPath, mark, "a2: B's autosave");
        const b = await pollFor(
          () => sessionRow(ctx.db, t.b),
          (r) => JSON.stringify(r.suggestedDx) === JSON.stringify(IMP_B),
          5000,
        );
        expect(b.suggestedDx, 'a2: B\'s "suggestedDx" in SQL').toEqual(IMP_B);

        await NEXT(page).click();
        const chips = await pollFor(() => SUGG_CHIPS(page).count(), (n) => n === 1, 5000);
        expect(chips, "a3: SUGG_CHIPS count on B").toBe(1);
        expect(await page.locator(".view .chip-btn", { hasText: IMP_B[0] }).count(), `a3: .chip-btn "${IMP_B[0]}" count`).toBe(1);
        expect((await sessionRow(ctx.db, t.a)).suggestedDx, 'a4: A\'s "suggestedDx" in SQL').toEqual([]);
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "T5: A's suggest reply that lands before B's row goes to A, and its panel does not stay on B",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const { page } = t;
        const holdB = await hold(t, ctx.server.base, t.bPath, "GET", 1);
        const holdA = await hold(t, ctx.server.base, `${t.aPath}/suggest`, "POST", 1);
        await openA(ctx, t);
        await SUGGEST_BTN(page).click();
        await holdA.held();

        await page.locator(SIDEBAR).click();
        await holdB.held();
        expect(await page.locator(P1_LINK).count(), "precondition: A's p1 link while B's GET is held").toBe(1);
        expect(await page.locator("textarea.tall").inputValue(), "precondition: textarea.tall while B's GET is held").toBe(
          "نص أ",
        );

        const mark = t.events.length;
        const response = suggestResponse(t, `${t.aPath}/suggest`);
        holdA.release(fulfilA());
        await response;

        await panelShows(page, ASSESS_A, "a1: A's panel while B's GET is held");
        await patch200(t, t.aPath, mark, "a2: A's autosave while B's GET is held");
        expect((await sessionRow(ctx.db, t.a)).suggestedDx, 'a2: A\'s "suggestedDx" in SQL').toEqual(IMP_A);

        holdB.release({ kind: "continue" });
        await page.locator(P2_LINK).waitFor({ state: "visible", timeout: 15_000 });
        await bOnScreen(t);
        expect(await PANEL(page).count(), "a3: PANEL count on B").toBe(0);
        await page.waitForTimeout(2000);
        expect((await sessionRow(ctx.db, t.b)).suggestedDx, 'a3: B\'s "suggestedDx" in SQL').toEqual([]);
        expect(requestsOf(t, "PATCH", t.bPath), `a3: PATCH B requests; ${describeEvents(t)}`).toEqual([]);
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );
});
