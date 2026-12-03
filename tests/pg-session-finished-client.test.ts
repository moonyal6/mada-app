import { chromium, type Browser, type Page } from "playwright";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, request, signIn, withServerOnFreshDb, type Server, type TestDb } from "./pg/harness.mjs";

// T7–T10 of #27 row 63 (the session wizard when its save gets 409
// not_draft), in a real browser against `next start` on a fresh database,
// written before the implementation, in a separate session, from the approved
// spec (v1, with the approval's corrections). PR 27-0 ships them with no app
// code.
//
// What each does on main, where PATCH on a finished session answers 200 with
// the row unchanged and the wizard knows nothing of not_draft:
//  - T7: the autosave PATCH answers 200, not 409, and the hint says
//    "حُفظ تلقائياً". Red on main by design, until 27a merges.
//  - T8: finish()'s PATCH answers 200, not 409; the page then POSTs /finish
//    and navigates to /patients/p1 with the success toast. Red on main by
//    design, until 27a merges.
//  - T9 (a) and (b): pass on main by design. Every failed save is retried
//    after 4 s; after 27a they fail if the wizard stops retrying on every
//    error, or on any 409 (probe P5).
//  - T10: the debounced autosave fires during the delayed /finish, so there
//    are 2 PATCHes, not 1. Red on main by design, until 27a merges.
//
// Each test starts its own server on a fresh database (the harness's
// `withServerOnFreshDb`), signs a new c1 therapist in with SQL (`signIn`),
// creates the draft session over HTTP, and hands the token to the browser as
// the mada_session cookie. The seed puts p1–p3 in c1. Rows are read as admin
// with `db.query`.
//
// The browser: playwright's bundled Chromium headless shell, else the
// installed Google Chrome (`channel: "chrome"`), else the test fails with
// both errors and the fix. It is never skipped.
//
// Every request and response whose path is /api/sessions/<id> or
// /api/sessions/<id>/finish is recorded in order, with its method (and the
// response's status), and every `pageerror` is collected: there must be none.
// A MutationObserver installed before the page's scripts records every text
// the toast and the `span.meta` elements ever show, for the "never shows"
// checks. `page.route` is used only in T9 and T10, as the spec says.

const TIMEOUT = SERVER_START_MS + 120_000;

const LATE = "جلسة منتهية — لم تُحفظ التعديلات الأخيرة";
const SAVE_ERROR = "تعذّر الحفظ — يُعاد تلقائياً";
const SAVED = "حُفظ تلقائياً";
const FINISHED_OK = "حُفظت الجلسة وأُنشئت فاتورتها";
const FINISH_FAILED = "تعذّر حفظ الجلسة";

/** Launches Chromium: the bundled one, else Google Chrome. */
async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #27 tests.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

type Ctx = { db: TestDb; server: Server; defer: (cleanup: () => unknown) => void };

/** One recorded request or response on the session's own paths. */
type Ev = { kind: "request" | "response"; method: string; path: string; status?: number; t: number };

type Seen = { toast: string[]; hint: string[] };

type Wizard = {
  page: Page;
  cookie: string;
  id: string;
  sessionPath: string;
  events: Ev[];
  pageErrors: string[];
};

/** A c1 therapist, signed in with SQL, and a new draft session on p1 made over HTTP. */
async function draftFor({ db, server }: Ctx): Promise<{ cookie: string; token: string; id: string }> {
  const { cookie, token } = await signIn(server.base, db, { clinicId: "c1", role: "therapist" });
  const res = await request(server.base, "POST", "/api/sessions", { cookie, body: { patientId: "p1" } });
  expect(res.status, `POST /api/sessions: ${JSON.stringify(res.body).slice(0, 300)}`).toBe(201);
  return { cookie, token, id: res.body.session.id as string };
}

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

/**
 * A signed-in browser page for the session, with the session's requests and
 * responses recorded, page errors collected, and the toast and hint texts
 * observed. Not navigated yet, so a test can add its `page.route` first. The
 * browser is closed in a deferred cleanup.
 */
async function openWizard(ctx: Ctx, token: string, cookie: string, id: string): Promise<Wizard> {
  const browser = await launchBrowser();
  ctx.defer(() => browser.close());
  const bctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await bctx.addCookies([{ name: "mada_session", value: token, url: ctx.server.base }]);
  const page = await bctx.newPage();

  const sessionPath = `/api/sessions/${id}`;
  const watched = new Set([sessionPath, `${sessionPath}/finish`]);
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

  await page.addInitScript(() => {
    const seen = { toast: [] as string[], hint: [] as string[] };
    (window as unknown as { __seen: typeof seen }).__seen = seen;
    const note = (list: string[], text: string) => {
      if (text && list[list.length - 1] !== text) list.push(text);
    };
    const scan = () => {
      for (const el of document.querySelectorAll(".toast[role=status]")) note(seen.toast, (el.textContent ?? "").trim());
      for (const el of document.querySelectorAll("span.meta")) note(seen.hint, (el.textContent ?? "").trim());
    };
    new MutationObserver(scan).observe(document, { subtree: true, childList: true, characterData: true });
  });

  return { page, cookie, id, sessionPath, events, pageErrors };
}

/** Opens /session?id=<id> and waits for the wizard to settle. */
async function load(ctx: Ctx, w: Wizard) {
  await w.page.goto(`${ctx.server.base}/session?id=${w.id}`);
  await w.page.locator("textarea.tall, .wiz-steps").first().waitFor({ state: "visible", timeout: 15_000 });
  await w.page.waitForLoadState("networkidle");
}

const seen = (page: Page) => page.evaluate(() => (window as unknown as { __seen: Seen }).__seen);
const pathOf = (page: Page) => new URL(page.url()).pathname;
const toastOf = (page: Page) => page.locator(".toast[role=status]");
const hintWith = (page: Page, text: string) => page.locator("span.meta", { hasText: text });

const patchRequests = (w: Wizard) =>
  w.events.filter((e) => e.kind === "request" && e.method === "PATCH" && e.path === w.sessionPath);
const patchResponses = (w: Wizard) =>
  w.events.filter((e) => e.kind === "response" && e.method === "PATCH" && e.path === w.sessionPath);
const describeEvents = (w: Wizard) =>
  JSON.stringify(w.events.map((e) => `${e.kind} ${e.method} ${e.path}${e.status === undefined ? "" : ` ${e.status}`}`));

/** Polls `read` until `ok` or `ms` passes; returns the last value. */
async function pollFor<T>(read: () => Promise<T> | T, ok: (v: T) => boolean, ms: number): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v) || Date.now() > deadline) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function sessionRow(db: TestDb, id: string) {
  const rows = await db.query(`SELECT status, step, dialogue FROM sessions WHERE id = $1`, [id]);
  expect(rows.length, `sessions row ${id}`).toBe(1);
  return rows[0];
}

async function invoiceCount(db: TestDb): Promise<number> {
  const [{ n }] = await db.query(`SELECT count(*)::int AS n FROM invoices`);
  return n as number;
}

describe("#27 row 63: the wizard when a save gets 409 not_draft (browser)", () => {
  it(
    "T7: an autosave that gets 409 not_draft stops, reloads the session, and shows it as finished with the late-edits line",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const { cookie, token, id } = await draftFor(ctx);
        const w = await openWizard(ctx, token, cookie, id);
        const { page } = w;
        await load(ctx, w);
        await page.locator("textarea.tall").waitFor({ state: "visible", timeout: 15_000 });
        expect(patchRequests(w).length, `PATCHes before any edit; ${describeEvents(w)}`).toBe(0);

        await finishOverHttp(ctx.server, cookie, id);

        const patchResponse = page.waitForResponse(
          (r) => r.request().method() === "PATCH" && new URL(r.url()).pathname === w.sessionPath,
          { timeout: 15_000 },
        );
        await page.locator("textarea.tall").fill("نص بعد الإنهاء");
        const res = await patchResponse;
        const json = await res.json().catch(() => null);
        expect({ status: res.status(), json }, `the autosave PATCH; ${describeEvents(w)}`).toEqual({
          status: 409,
          json: { error: "not_draft" },
        });

        const toast = await pollFor(() => toastOf(page).textContent(), (t) => t === LATE, 5000);
        expect(toast, "the toast").toBe(LATE);
        await hintWith(page, LATE).waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
        expect(await hintWith(page, LATE).count(), `the hint shows "${LATE}"; seen ${JSON.stringify(await seen(page))}`).toBe(1);

        const reloaded = await pollFor(
          () => {
            const at = w.events.findIndex((e) => e.kind === "response" && e.method === "PATCH" && e.status === 409);
            return at >= 0 && w.events.slice(at + 1).some((e) => e.kind === "request" && e.method === "GET" && e.path === w.sessionPath);
          },
          (v) => v,
          5000,
        );
        expect(reloaded, `a GET ${w.sessionPath} after the 409; ${describeEvents(w)}`).toBe(true);
        const value = await pollFor(() => page.locator("textarea.tall").inputValue(), (v) => v === "", 5000);
        expect(value, "textarea.tall shows the server's text").toBe("");

        await page.locator("textarea.tall").fill("نص ثانٍ");
        await page.waitForTimeout(9000);
        expect(patchRequests(w).length, `PATCHes in total; ${describeEvents(w)}`).toBe(1);
        expect(await hintWith(page, LATE).count(), "the hint still shows the late-edits line").toBe(1);
        const s = await seen(page);
        expect(s.hint, "hint texts ever shown").not.toContain(SAVE_ERROR);
        expect(await sessionRow(ctx.db, id), "the row in SQL").toMatchObject({ dialogue: "", status: "final" });
        expect(w.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "T8: when finish()'s own PATCH gets 409 not_draft, the page sends no /finish, stays, and shows the late-edits line",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const { cookie, token, id } = await draftFor(ctx);
        await patchOverHttp(ctx.server, cookie, id, { step: 3 });
        const w = await openWizard(ctx, token, cookie, id);
        const { page } = w;
        await load(ctx, w);
        const finishButton = page.getByRole("button", { name: "إنهاء وحفظ الجلسة", exact: true });
        await finishButton.waitFor({ state: "visible", timeout: 15_000 });

        const invoicesBefore = await invoiceCount(ctx.db);
        await finishOverHttp(ctx.server, cookie, id);

        const patchResponse = page.waitForResponse(
          (r) => r.request().method() === "PATCH" && new URL(r.url()).pathname === w.sessionPath,
          { timeout: 15_000 },
        );
        await finishButton.click();
        const res = await patchResponse;
        const json = await res.json().catch(() => null);
        expect({ status: res.status(), json }, `finish()'s PATCH; ${describeEvents(w)}`).toEqual({
          status: 409,
          json: { error: "not_draft" },
        });

        await page.waitForTimeout(3000);
        const finishPosts = w.events.filter((e) => e.kind === "request" && e.method === "POST" && e.path === `${w.sessionPath}/finish`);
        expect(finishPosts, `POST ${w.sessionPath}/finish from the page; ${describeEvents(w)}`).toEqual([]);
        expect(pathOf(page), "path 3 s after the click").toBe("/session");
        expect(await toastOf(page).textContent(), "the toast").toBe(LATE);
        expect(await hintWith(page, LATE).count(), `the hint shows "${LATE}"`).toBe(1);
        const s = await seen(page);
        expect(s.toast, "toast texts ever shown").not.toContain(FINISHED_OK);
        expect(s.toast, "toast texts ever shown").not.toContain(FINISH_FAILED);
        expect(await finishButton.count(), "the finish button is gone").toBe(0);
        expect(await invoiceCount(ctx.db), "invoices: exactly the one the HTTP finish added").toBe(invoicesBefore + 1);
        expect(w.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  for (const c of [
    { label: "a", status: 500, body: { error: "boom" } },
    { label: "b", status: 409, body: { error: "consent_required" } },
  ] as const) {
    it(
      `T9 (${c.label}): a first save answering ${c.status} ${c.body.error} is retried after 4 s and lands`,
      () =>
        withServerOnFreshDb(async (ctx) => {
          const { cookie, token, id } = await draftFor(ctx);
          const w = await openWizard(ctx, token, cookie, id);
          const { page } = w;
          let patches = 0;
          await page.route(`${ctx.server.base}${w.sessionPath}`, async (route) => {
            if (route.request().method() === "PATCH" && patches++ === 0) {
              await route.fulfill({ status: c.status, contentType: "application/json", body: JSON.stringify(c.body) });
            } else {
              await route.continue();
            }
          });
          await load(ctx, w);
          await page.locator("textarea.tall").waitFor({ state: "visible", timeout: 15_000 });

          const filledAt = Date.now();
          await page.locator("textarea.tall").fill("نص");
          await hintWith(page, SAVE_ERROR).waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
          expect(await hintWith(page, SAVE_ERROR).count(), `the hint "${SAVE_ERROR}"; ${describeEvents(w)}`).toBe(1);

          await page.waitForTimeout(Math.max(0, filledAt + 9000 - Date.now()));
          expect(
            { requests: patchRequests(w).length, statuses: patchResponses(w).map((e) => e.status) },
            `PATCHes within 9 s of the edit; ${describeEvents(w)}`,
          ).toEqual({ requests: 2, statuses: [c.status, 200] });
          expect(await hintWith(page, SAVED).count(), `the hint "${SAVED}"`).toBe(1);
          const s = await seen(page);
          expect(s.toast, "toast texts ever shown").not.toContain(LATE);
          expect((await sessionRow(ctx.db, id)).dialogue, "dialogue in SQL").toBe("نص");
          expect(w.pageErrors, "page errors").toEqual([]);
        }),
      TIMEOUT,
    );
  }

  it(
    "T10: this tab's own finish, with an autosave pending, sends exactly one PATCH and never sees a 409",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const { cookie, token, id } = await draftFor(ctx);
        await patchOverHttp(ctx.server, cookie, id, { step: 2 });
        const w = await openWizard(ctx, token, cookie, id);
        const { page } = w;
        await page.route(`${ctx.server.base}${w.sessionPath}/finish`, async (route) => {
          await new Promise((r) => setTimeout(r, 1500));
          await route.continue();
        });
        await load(ctx, w);
        const next = page.getByRole("button", { name: "التالي", exact: true });
        await next.waitFor({ state: "visible", timeout: 15_000 });
        const invoicesBefore = await invoiceCount(ctx.db);

        await next.click();
        const finishButton = page.getByRole("button", { name: "إنهاء وحفظ الجلسة", exact: true });
        await finishButton.waitFor({ state: "visible", timeout: 5000 });
        expect(
          patchRequests(w).length,
          `precondition: no PATCH between the "التالي" click and the finish click; ${describeEvents(w)}`,
        ).toBe(0);
        await finishButton.click();

        await page.waitForURL((u) => u.pathname === "/patients/p1", { timeout: 15_000, waitUntil: "commit" }).catch(() => {});
        expect(pathOf(page), `path after the finish; ${describeEvents(w)}`).toBe("/patients/p1");
        const toast = await pollFor(() => toastOf(page).textContent(), (t) => t === FINISHED_OK, 5000);
        expect(toast, "the toast").toBe(FINISHED_OK);
        expect(patchRequests(w).length, `PATCHes; ${describeEvents(w)}`).toBe(1);
        await page.waitForTimeout(3000);
        expect(
          { requests: patchRequests(w).length, statuses: patchResponses(w).map((e) => e.status) },
          `PATCHes 3 s later; ${describeEvents(w)}`,
        ).toEqual({ requests: 1, statuses: [200] });
        expect(
          w.events.filter((e) => e.kind === "response" && e.status === 409),
          `responses with status 409; ${describeEvents(w)}`,
        ).toEqual([]);
        expect(await sessionRow(ctx.db, id), "the row in SQL").toMatchObject({ step: 3, status: "final" });
        expect(await invoiceCount(ctx.db), "invoices: exactly one added").toBe(invoicesBefore + 1);
        expect(w.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );
});
