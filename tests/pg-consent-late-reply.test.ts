import { readFileSync } from "node:fs";
import { chromium, type Browser, type Page, type Route } from "playwright";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { READ_ONLY_CODE, REFUSED } from "../lib/readOnly";
import { SERVER_START_MS, request, signIn, withServerOnFreshDb, type Server, type TestDb } from "./pg/harness.mjs";

// T1–T7 of #102 (a consent reply that lands after the voice box unmounts
// starts a hidden recording), written before the implementation, in a separate
// session, from the approved spec. PR 102-0 ships them with no app code. T1–T6
// run in a real browser against `next start` on a fresh database; T7 reads the
// component's source.
//
// What each does on main, where `confirmConsent` goes on after its `await`
// whether or not the box is still mounted:
//  - T1 (back navigation): red by design, at "getUserMedia calls" (1, not 0):
//    `begin()` runs on the unmounted box.
//  - T2: a control, green on main by design: released while still on the page,
//    the reply starts the recording. It fails if the guard blocks a mounted
//    box.
//  - T3 (session switch): red by design, at "getUserMedia calls" (1, not 0).
//  - T4 (step change): red by design, at "getUserMedia calls" (1, not 0).
//  - T5 (late refusal): red by design, at the toast: the `catch` toasts after
//    the unmount.
//  - T6: a control, green on main by design: the same refusal while mounted
//    toasts. It fails if the fix silences the mounted case.
//  - T7 (StrictMode, static): red by design: there is no `useLayoutEffect`
//    that sets `mountedRef` true and clears it in its cleanup.
//
// "Delivered, then nothing happened" (T1, T3, T4, T5): before the held reply is
// released, the box it was for is gone and the document was not reloaded; then
// the reply is released and the app is seen to read its body; then a fixed
// 2000 ms passes; only then is absence asserted.
//
// What is faked, and why:
//  - GET /api/stt: the harness pins transcription to openai with an empty key,
//    so the real status is `ready: false` and the mic would be disabled. The
//    route answers the real status with `ready: true, reason: null`.
//  - POST /api/sessions/<id>/consent: only the first one is held. In T1–T4 it
//    is forwarded first (`route.fetch`), so the server records the consent, and
//    only the reply is held. In T5 and T6 it is not forwarded: the held reply
//    is a 403 read-only refusal. Later consent POSTs go straight through.
// An init script counts `getUserMedia` calls, keeps their streams, and counts
// reply bodies read from a URL ending in /consent.

const TIMEOUT = SERVER_START_MS + 120_000;
const HELD_MS = 10_000;
/** How long the app gets to act on a delivered reply before absence is asserted. */
const SETTLE_MS = 2000;

const SIDEBAR = 'a.nav-item[href="/session"]';
const P1_LINK = '.view a[href="/patients/p1"]';
const P2_LINK = '.view a[href="/patients/p2"]';
const VOICE = ".voice";
const MIC = ".voice .mic";
const REC = ".voice.rec";
const MODAL = ".modal";
const STEP = ".wiz-steps .wiz-step";
const TOAST = ".toast";
const START = "بدء التسجيل";
const STOP = "إيقاف التسجيل";

type Probe = { calls: number; streams: MediaStream[]; consentReads: number };
type Marked = Window & { __probe: Probe; __marker?: number };

/** Launches Chromium with the fake microphone: the bundled one, else Google Chrome. */
async function launchBrowser(): Promise<Browser> {
  const args = ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"];
  try {
    return await chromium.launch({ args });
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome", args });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #102 tests.\n" +
          `  chromium.launch({ args }): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome", args }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

type Ctx = { db: TestDb; server: Server; defer: (cleanup: () => unknown) => void };

/** The first consent POST: whether it is held, and how to let it go. */
type Hold = { held: () => Promise<void>; release: () => void };

type Setup = {
  page: Page;
  cookie: string;
  /** Draft A, on p1. */
  a: string;
  hold: Hold;
  /** The status of each POST /api/recordings, undefined until it answers. */
  posts: { status?: number }[];
  pageErrors: string[];
};

async function createDraft(server: Server, cookie: string, patientId: string): Promise<string> {
  const res = await request(server.base, "POST", "/api/sessions", { cookie, body: { patientId } });
  expect(res.status, `POST /api/sessions ${patientId}: ${JSON.stringify(res.body).slice(0, 300)}`).toBe(201);
  return res.body.session.id as string;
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

/** Polls `read` until `ok` or `ms` passes; returns the last value. */
async function pollFor<T>(read: () => Promise<T> | T, ok: (v: T) => boolean, ms: number): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v) || Date.now() > deadline) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * The common setup: a c1 therapist signed in with SQL; draft A on p1 made over
 * HTTP with no consent; and a signed-in page with the microphone granted, the
 * probes installed, /api/stt faked, the first consent POST held (forwarded to
 * the server, or answered with the read-only refusal), and the recording POSTs
 * and page errors collected. Not navigated yet. The browser is closed in a
 * deferred cleanup.
 */
async function setup(ctx: Ctx, reply: "server" | "refusal"): Promise<Setup> {
  const { db, server } = ctx;
  const { cookie, token } = await signIn(server.base, db, { clinicId: "c1", role: "therapist" });
  const a = await createDraft(server, cookie, "p1");
  const stt = await request(server.base, "GET", "/api/stt", { cookie });
  expect(stt.status, `GET /api/stt: ${JSON.stringify(stt.body).slice(0, 300)}`).toBe(200);
  const sttBody = { ...(stt.body as Record<string, unknown>), ready: true, reason: null };

  const browser = await launchBrowser();
  ctx.defer(() => browser.close());
  const bctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ["microphone"] });
  await bctx.addCookies([{ name: "mada_session", value: token, url: server.base }]);
  await bctx.addInitScript(() => {
    const probe: Probe = { calls: 0, streams: [], consentReads: 0 };
    (window as unknown as Marked).__probe = probe;
    const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      probe.calls += 1;
      const stream = await getUserMedia(constraints);
      probe.streams.push(stream);
      return stream;
    };
    const json = Response.prototype.json;
    Response.prototype.json = async function (this: Response) {
      const body = await json.call(this);
      if (this.url.endsWith("/consent")) probe.consentReads += 1;
      return body;
    };
  });
  const page = await bctx.newPage();

  const posts: Setup["posts"] = [];
  const byRequest = new Map<unknown, Setup["posts"][number]>();
  page.on("request", (r) => {
    if (r.method() !== "POST" || new URL(r.url()).pathname !== "/api/recordings") return;
    const post: Setup["posts"][number] = {};
    posts.push(post);
    byRequest.set(r, post);
  });
  page.on("response", (r) => {
    const post = byRequest.get(r.request());
    if (post) post.status = r.status();
  });
  const pageErrors: string[] = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));

  await page.route(`${server.base}/api/stt`, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(sttBody) }),
  );

  let onHeld!: () => void;
  const heldP = new Promise<void>((r) => (onHeld = r));
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let taken = false;
  await page.route(/\/api\/sessions\/[^/]+\/consent$/, async (route: Route) => {
    if (route.request().method() !== "POST" || taken) {
      await route.continue();
      return;
    }
    taken = true;
    if (reply === "refusal") {
      onHeld();
      await released;
      await route.fulfill({
        status: 403,
        contentType: "application/json",
        body: JSON.stringify({ error: READ_ONLY_CODE }),
      });
      return;
    }
    const response = await route.fetch();
    onHeld();
    await released;
    await route.fulfill({ response });
  });
  const hold: Hold = {
    held: () => within(heldP, HELD_MS, "the consent POST to be held"),
    release: () => release(),
  };

  return { page, cookie, a, hold, posts, pageErrors };
}

const probeOf = (page: Page) =>
  page.evaluate(() => {
    const p = (window as unknown as Marked).__probe;
    return {
      calls: p.calls,
      consentReads: p.consentReads,
      live: p.streams.flatMap((s) => s.getTracks()).filter((t) => t.readyState === "live").length,
    };
  });

const mark = (page: Page) =>
  page.evaluate(() => {
    (window as unknown as Marked).__marker = 1;
  });
const marker = (page: Page) => page.evaluate(() => (window as unknown as Marked).__marker ?? null);

async function consentAtOf(db: TestDb, id: string): Promise<unknown> {
  const rows = await db.query(`SELECT "consentAt" FROM sessions WHERE id = $1`, [id]);
  expect(rows.length, `sessions row ${id}`).toBe(1);
  return rows[0].consentAt;
}

/** Waits for the wizard's step 0, with its idle mic, to settle. */
async function wizardReady(page: Page) {
  await page.locator(MIC).waitFor({ state: "visible", timeout: 15_000 });
  await page.waitForLoadState("networkidle");
  expect(await page.locator(MIC).getAttribute("aria-label"), "precondition: the mic's aria-label").toBe(START);
  expect(await page.locator(MIC).isEnabled(), "precondition: the mic is enabled").toBe(true);
}

/** Opens /session?id=A. */
async function openA(ctx: Ctx, t: Setup) {
  await t.page.goto(`${ctx.server.base}/session?id=${t.a}`);
  await wizardReady(t.page);
}

/** /patients/p1, then the sidebar link to /session (a client-side navigation). */
async function openFromPatient(ctx: Ctx, t: Setup) {
  await t.page.goto(`${ctx.server.base}/patients/p1`);
  await t.page.waitForLoadState("networkidle");
  await t.page.locator(SIDEBAR).click();
  await wizardReady(t.page);
}

/** Mic, tick the box, confirm; returns once the consent reply is held. */
async function confirmHeld(t: Setup) {
  const { page } = t;
  await page.locator(MIC).click();
  await confirm(page);
  await t.hold.held();
  expect(await page.locator(MODAL).count(), "precondition: the consent dialog is open while held").toBe(1);
  expect((await probeOf(page)).calls, "precondition: no getUserMedia call while held").toBe(0);
}

async function confirm(page: Page) {
  await page.locator(MODAL).waitFor({ state: "visible", timeout: 5000 });
  await page.locator(`${MODAL} input[type="checkbox"]`).check();
  await page.locator(MODAL).getByRole("button", { name: START }).click();
}

/** Releases the held reply, sees the app read it, then gives it time to act. */
async function deliver(t: Setup) {
  t.hold.release();
  const reads = await pollFor(
    async () => (await probeOf(t.page)).consentReads,
    (n) => n >= 1,
    10_000,
  );
  expect(reads, "delivered: the app read the consent reply").toBe(1);
  await t.page.waitForTimeout(SETTLE_MS);
}

/** Back from /session to /patients/p1 with the reply held; the box is gone, the document is the same. */
async function goBackWhileHeld(t: Setup) {
  const { page } = t;
  await mark(page);
  await page.goBack();
  await page.locator(VOICE).waitFor({ state: "detached", timeout: 15_000 });
  expect(new URL(page.url()).pathname, "before release: the path after goBack").toBe("/patients/p1");
  expect(await page.locator(MODAL).count(), "before release: no consent dialog").toBe(0);
  expect(await marker(page), "before release: the document was not reloaded").toBe(1);
}

/** The mic is recording: one call, one live track, one POST answered 201. */
async function recordingStarted(t: Setup, label: string) {
  const { page } = t;
  const state = await pollFor(
    async () => ({
      calls: (await probeOf(page)).calls,
      live: (await probeOf(page)).live,
      posts: t.posts.map((p) => p.status),
      aria: await page.locator(MIC).getAttribute("aria-label"),
      rec: await page.locator(REC).count(),
      modal: await page.locator(MODAL).count(),
    }),
    (s) => s.calls === 1 && s.live === 1 && s.posts[0] === 201 && s.aria === STOP && s.rec === 1 && s.modal === 0,
    5000,
  );
  expect(state, label).toEqual({ calls: 1, live: 1, posts: [201], aria: STOP, rec: 1, modal: 0 });
}

/** The source of VoiceBox.tsx has a layout effect that sets `mountedRef` true and its cleanup sets it false. */
function hasMountedLayoutEffect(source: string): boolean {
  const file = ts.createSourceFile("VoiceBox.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const sets = (node: ts.Node, value: ts.SyntaxKind): boolean => {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      node.left.getText() === "mountedRef.current" &&
      node.right.kind === value
    ) {
      return true;
    }
    // A nested function's assignments don't run when this one does.
    if (ts.isFunctionLike(node)) return false;
    return ts.forEachChild(node, (child) => sets(child, value) || undefined) ?? false;
  };
  const isMountedEffect = (node: ts.Node): boolean => {
    if (!ts.isCallExpression(node) || node.expression.getText() !== "useLayoutEffect") return false;
    const effect = node.arguments[0];
    if (!effect || !(ts.isArrowFunction(effect) || ts.isFunctionExpression(effect))) return false;
    if (!ts.isBlock(effect.body)) return false;
    const statements = effect.body.statements;
    const setsTrue = statements.some((s) => sets(s, ts.SyntaxKind.TrueKeyword));
    const cleanupSetsFalse = statements.some((s) => {
      if (!ts.isReturnStatement(s) || !s.expression) return false;
      const cleanup = s.expression;
      if (!(ts.isArrowFunction(cleanup) || ts.isFunctionExpression(cleanup))) return false;
      return sets(cleanup.body, ts.SyntaxKind.FalseKeyword);
    });
    return setsTrue && cleanupSetsFalse;
  };
  const find = (node: ts.Node): boolean =>
    isMountedEffect(node) || (ts.forEachChild(node, (child) => find(child) || undefined) ?? false);
  return find(file);
}

describe("#102: a consent reply that lands after the voice box unmounts does nothing (browser)", () => {
  it(
    "T1: after back navigation, the late reply starts nothing, and the mic records on return",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx, "server");
        const { page } = t;
        await openFromPatient(ctx, t);
        await confirmHeld(t);
        await goBackWhileHeld(t);
        await deliver(t);

        const probe = await probeOf(page);
        expect(probe.calls, "getUserMedia calls").toBe(0);
        expect(t.posts.length, "POST /api/recordings requests").toBe(0);
        expect(probe.live, "live tracks").toBe(0);
        const rows = await ctx.db.query(`SELECT count(*)::int AS n FROM recordings`);
        expect(rows[0].n, "rows in recordings").toBe(0);
        expect(t.pageErrors, "page errors").toEqual([]);
        expect(await consentAtOf(ctx.db, t.a), "A's consentAt in SQL").toBeTruthy();

        await page.goForward();
        await wizardReady(page);
        await page.locator(MIC).click();
        expect(await page.locator(MODAL).count(), "on return: no consent dialog").toBe(0);
        await recordingStarted(t, "on return: one tap records");
      }),
    TIMEOUT,
  );

  it(
    "T2 (control): a held reply released while still on the page starts the recording",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx, "server");
        await openA(ctx, t);
        await confirmHeld(t);
        t.hold.release();
        await recordingStarted(t, "released while mounted: recording");
      }),
    TIMEOUT,
  );

  it(
    "T3: after a session switch, the late reply starts nothing and leaves B unconsented",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx, "server");
        const { page } = t;
        const b = await createDraft(ctx.server, t.cookie, "p2");
        await ctx.db.query(`UPDATE sessions SET "createdAt" = '2000-01-01T00:00:00.000Z' WHERE id = $1`, [t.a]);
        const top = await ctx.db.query(
          `SELECT id FROM sessions WHERE clinic_id='c1' AND status='draft' ORDER BY "createdAt" COLLATE "C" DESC LIMIT 1`,
        );
        expect(
          top.map((r) => r.id),
          `precondition: B (${b}) is the top draft, not A (${t.a})`,
        ).toEqual([b]);

        await openA(ctx, t);
        expect(await page.locator(P1_LINK).count(), "precondition (A open): the p1 link").toBe(1);
        await confirmHeld(t);

        await mark(page);
        await page.locator(VOICE).evaluate((el) => el.setAttribute("data-test-box", "a"));
        // The modal's scrim covers the sidebar.
        await page.locator(SIDEBAR).dispatchEvent("click");
        await page.locator(P2_LINK).waitFor({ state: "visible", timeout: 15_000 });
        await wizardReady(page);
        expect(await page.locator('[data-test-box="a"]').count(), "before release: A's box is gone").toBe(0);
        expect(await page.locator(P1_LINK).count(), "before release: A's row is off screen").toBe(0);
        expect(await page.locator(MODAL).count(), "before release: no consent dialog").toBe(0);
        expect(await marker(page), "before release: the document was not reloaded").toBe(1);
        await deliver(t);

        const probe = await probeOf(page);
        expect(probe.calls, "getUserMedia calls").toBe(0);
        expect(t.posts.length, "POST /api/recordings requests").toBe(0);
        expect(probe.live, "live tracks").toBe(0);

        await page.locator(MIC).click();
        const dialogs = await pollFor(
          () => page.locator(MODAL).count(),
          (n) => n === 1,
          5000,
        );
        expect(dialogs, "B's mic: B's consent dialog is shown").toBe(1);
        expect(await consentAtOf(ctx.db, b), "B's consentAt in SQL").toBeNull();
        expect((await probeOf(page)).calls, "B's mic: getUserMedia calls").toBe(0);
        expect(t.posts.length, "B's mic: POST /api/recordings requests").toBe(0);
      }),
    TIMEOUT,
  );

  it(
    "T4: after a step change, the late reply starts nothing, and consenting again records",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx, "server");
        const { page } = t;
        await openA(ctx, t);
        await confirmHeld(t);
        const consentAt = await consentAtOf(ctx.db, t.a);
        expect(consentAt, "precondition: the server recorded the consent").toBeTruthy();

        await mark(page);
        // The modal's scrim covers the steps.
        await page.locator(STEP).nth(1).dispatchEvent("click");
        await page.locator(VOICE).waitFor({ state: "detached", timeout: 15_000 });
        expect(await page.locator(MODAL).count(), "before release: no consent dialog").toBe(0);
        expect(await marker(page), "before release: the document was not reloaded").toBe(1);
        await deliver(t);

        const probe = await probeOf(page);
        expect(probe.calls, "getUserMedia calls").toBe(0);
        expect(t.posts.length, "POST /api/recordings requests").toBe(0);
        expect(probe.live, "live tracks").toBe(0);

        await page.locator(STEP).nth(0).click();
        await wizardReady(page);
        await page.locator(MIC).click();
        const dialogs = await pollFor(
          () => page.locator(MODAL).count(),
          (n) => n === 1,
          5000,
        );
        expect(dialogs, "back on step 1: the consent dialog is shown").toBe(1);
        await confirm(page);
        await recordingStarted(t, "after confirming again: recording");
        expect(await consentAtOf(ctx.db, t.a), "A's consentAt in SQL is unchanged").toEqual(consentAt);
      }),
    TIMEOUT,
  );

  it(
    "T5: a refusal that lands after the box is gone is silent",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx, "refusal");
        const { page } = t;
        await openFromPatient(ctx, t);
        await confirmHeld(t);
        await goBackWhileHeld(t);
        await deliver(t);

        expect((await probeOf(page)).calls, "getUserMedia calls").toBe(0);
        expect(await page.locator(TOAST).count(), `${TOAST} count`).toBe(1);
        expect(await page.locator(TOAST).textContent(), "the toast's text").not.toBe(REFUSED);
      }),
    TIMEOUT,
  );

  it(
    "T6 (control): the same refusal while mounted toasts and closes the dialog",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx, "refusal");
        const { page } = t;
        await openA(ctx, t);
        await confirmHeld(t);
        t.hold.release();

        const toast = await pollFor(
          () => page.locator(TOAST).textContent(),
          (v) => v === REFUSED,
          5000,
        );
        expect(toast, "the toast's text").toBe(REFUSED);
        const dialogs = await pollFor(
          () => page.locator(MODAL).count(),
          (n) => n === 0,
          5000,
        );
        expect(dialogs, "the consent dialog is closed").toBe(0);
        expect((await probeOf(page)).calls, "getUserMedia calls").toBe(0);
      }),
    TIMEOUT,
  );
});

describe("#102: the mounted ref survives StrictMode (static)", () => {
  it("T7: VoiceBox sets mountedRef in a layout effect's body and clears it in its cleanup", () => {
    const source = readFileSync(new URL("../components/session/VoiceBox.tsx", import.meta.url), "utf8");
    expect(
      hasMountedLayoutEffect(source),
      "a useLayoutEffect that sets mountedRef.current = true and returns a cleanup that sets it false",
    ).toBe(true);
  });
});
