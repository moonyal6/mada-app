import { chromium, type Browser, type Page } from "playwright";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, request, signIn, withServerOnFreshDb, type Server, type TestDb } from "./pg/harness.mjs";

// R1–R5 of #96 (a recording's transcript for one session is saved into
// another after a session switch), in a real browser against `next start` on
// a fresh database, written before the implementation, in a separate session,
// from the approved spec (v3, with the approval's notes). PR 96-0 ships them
// with no app code.
//
// The switch is #82's: the therapist is on /session?id=A and clicks the
// sidebar link "الجلسة السريرية" (/session), which opens the most recent
// draft, B. Next keeps the wizard mounted, and with both sessions on step 0
// StepAssess and VoiceBox stay mounted too, so A's VoiceBox poll keeps
// fetching A's recording and appends its next segment to whatever row is on
// screen. Each test starts a recording on A (or B), feeds it transcript
// segments, switches, and checks B's screen and SQL row.
//
// What each does on main, where the poll appends every segment to the row on
// screen:
//  - R1 (running): A's recording is still running at the switch; A's next
//    segment "مقطع أ ٢" lands in B's textarea. Red on main by design, at a1,
//    until 96a merges.
//  - R2 (only transcription pending): A's recording was stopped before the
//    switch, but a segment was still being transcribed; it lands in B's
//    textarea. Red on main by design, at a1, until 96a merges.
//  - R3 (poll reply in flight): A's poll GET is held across the switch and
//    released with A's next segment; it lands in B's textarea. Red on main by
//    design, at a1, until 96a merges.
//  - R4: a control, green on main by design: B's own recording, started after
//    the switch, still reaches B's dialogue and SQL row. After 96a it fails if
//    the guard drops the current session's transcript (probes P3, P5).
//  - R5: a control, green on main by design: A's segment that arrives after
//    the click but before B's row lands still goes to A's row, which is still
//    on screen. After 96a it fails if the guard compares with the live id
//    instead of the row on screen (probes P4, P5).
//
// R1 a6 checks that the switch stopped A's recorder through its unmount
// teardown: `destroy()` flushes the open segment 0, so its PUT is sent after
// the click and answered 200. Segment 0 starts only after the POST
// /api/recordings 201 (`start()` → `beginSegment()`), so its 15 s rotation
// cannot send a PUT before t201 + 15 s. a6 accepts only a seq 0 PUT sent at
// or after the click and before t201 + 14 s, so the PUT it finds can only be
// the `destroy()` flush; a recorder that kept running would be caught by that
// window and by a4 (its mic still says "إيقاف التسجيل"). The pre-switch
// preconditions make the window meaningful: no PUT was sent yet (segment 0
// was still open at the click) and the click comes within 10 s of t201. If
// setup is ever too slow, R1 fails at that precondition with an explicit
// message rather than passing. After t201 + 17 s, a6 also checks that exactly
// one PUT reached A's recording and that SQL holds seq 0 only.
//
// R4 and R5 assert nothing about PUTs or `segments`: their recordings run
// long enough that a 15 s rotation may upload seq 0, and in R5 the unmount
// when B's row lands may also flush a segment.
//
// Two things are faked with `page.route`, and why:
//  - GET /api/stt: the harness pins transcription to openai with an empty
//    key, so the real status is `ready: false` and the mic would be disabled.
//    The route answers the real status (one HTTP GET in setup) with
//    `ready: true, reason: null`.
//  - GET /api/recordings/<id>: the real PUT stores the segment, but with no
//    key it never reaches OpenAI, so there is no real transcript to poll. The
//    route answers `{ id, sessionId, segments }` from the test's own list,
//    and can hold one GET until the test releases it with a segments list.
//    It never reaches the server.
// Everything else is real: the recorder (MediaRecorder on Chrome's fake
// microphone), consent (POST /api/sessions/<id>/consent over HTTP in setup),
// POST /api/recordings and the segment PUTs.
//
// Each test starts its own server on a fresh database (the harness's
// `withServerOnFreshDb`), signs a new c1 therapist in with SQL (`signIn`),
// creates draft A on p1 ("نص أ") and draft B on p2 ("نص ب") over HTTP, gives
// both consent, and moves A's "createdAt" back to 2000 as admin so B is the
// draft /session opens (checked in SQL). Rows are read as admin with
// `db.query`.
//
// The browser: playwright's bundled Chromium headless shell, else the
// installed Google Chrome (`channel: "chrome"`), both with the fake media
// device and fake permission UI, else the test fails with both errors. It is
// never skipped. The context grants the microphone.
//
// Every request on /api/sessions/<A or B> and /api/recordings/** is recorded
// in order with its method, path, request time, and response status and time
// (and the seq of a segment PUT). Every `pageerror` is collected: there must
// be none. Every wait is bounded and fails with a named error.

const TIMEOUT = SERVER_START_MS + 120_000;
const HELD_MS = 10_000;

const SIDEBAR = 'a.nav-item[href="/session"]';
const P1_LINK = '.view a[href="/patients/p1"]';
const P2_LINK = '.view a[href="/patients/p2"]';
/** The wizard's top bar: index 0 the therapist, index 1 the save hint. */
const HINT = ".view > div.no-print:first-child > span.meta";

const MIC = ".voice .mic";
const MIC_LABEL = ".voice .vt b";
const REC = ".voice.rec";
const START = "بدء التسجيل";
const STOP = "إيقاف التسجيل";
const IDLE = "اضغط لبدء التوثيق الصوتي";

const A1 = "مقطع أ ١";
const A2 = "مقطع أ ٢";
const B1 = "مقطع ب ١";

type Seg = { seq: number; status: string; text: string; error: string; provider: string; note: string };
const done = (n: number, text: string): Seg => ({ seq: n, status: "done", text, error: "", provider: "OpenAI", note: "" });
const pending = (n: number): Seg => ({ seq: n, status: "transcribing", text: "", error: "", provider: "OpenAI", note: "" });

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
        "could not launch a browser for the #96 tests.\n" +
          `  chromium.launch({ args }): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome", args }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

type Ctx = { db: TestDb; server: Server; defer: (cleanup: () => unknown) => void };

/** One request on a watched path, with its response once it comes. */
type Call = { method: string; path: string; seq?: number; tReq: number; status?: number; tRes?: number };

/** A held GET of a recording, released by the test with a segments list. */
type RecHold = { onHeld: () => void; released: Promise<Seg[]>; taken: boolean };

type Two = {
  page: Page;
  cookie: string;
  a: string;
  b: string;
  aPath: string;
  bPath: string;
  calls: Call[];
  pageErrors: string[];
  /** What the faked GET /api/recordings/<id> answers, by recording id. */
  segs: Record<string, Seg[]>;
  /** The session each recording was started on, by recording id. */
  sessionOf: Record<string, string>;
  hold: RecHold | null;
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

async function consentOverHttp(server: Server, cookie: string, id: string) {
  const res = await request(server.base, "POST", `/api/sessions/${id}/consent`, { cookie });
  expect(res.status, `POST /api/sessions/${id}/consent: ${JSON.stringify(res.body).slice(0, 300)}`).toBe(200);
}

/**
 * The common setup: a c1 therapist signed in with SQL; draft A on p1 and
 * draft B on p2 made over HTTP with their dialogues and consent; A's
 * "createdAt" moved back so B is the top draft (checked in SQL); and a
 * signed-in page with the microphone granted, /api/stt and the recordings GET
 * faked, the watched requests recorded and page errors collected. Not
 * navigated yet, so a test can add its own `page.route` first. The browser is
 * closed in a deferred cleanup.
 */
async function setup(ctx: Ctx): Promise<Two> {
  const { db, server } = ctx;
  const { cookie, token } = await signIn(server.base, db, { clinicId: "c1", role: "therapist" });
  const a = await createDraft(server, cookie, "p1");
  const b = await createDraft(server, cookie, "p2");
  await patchOverHttp(server, cookie, a, { dialogue: "نص أ" });
  await patchOverHttp(server, cookie, b, { dialogue: "نص ب" });
  await consentOverHttp(server, cookie, a);
  await consentOverHttp(server, cookie, b);
  await db.query(`UPDATE sessions SET "createdAt" = '2000-01-01T00:00:00.000Z' WHERE id = $1`, [a]);
  const top = await db.query(
    `SELECT id FROM sessions WHERE clinic_id='c1' AND status='draft' ORDER BY "createdAt" COLLATE "C" DESC LIMIT 1`,
  );
  expect(
    top.map((r) => r.id),
    `precondition: B (${b}) is the top draft, not A (${a})`,
  ).toEqual([b]);
  const stt = await request(server.base, "GET", "/api/stt", { cookie });
  expect(stt.status, `GET /api/stt: ${JSON.stringify(stt.body).slice(0, 300)}`).toBe(200);
  const sttBody = { ...(stt.body as Record<string, unknown>), ready: true, reason: null };

  const browser = await launchBrowser();
  ctx.defer(() => browser.close());
  const bctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ["microphone"] });
  await bctx.addCookies([{ name: "mada_session", value: token, url: server.base }]);
  const page = await bctx.newPage();

  const aPath = `/api/sessions/${a}`;
  const bPath = `/api/sessions/${b}`;
  const t: Two = {
    page,
    cookie,
    a,
    b,
    aPath,
    bPath,
    calls: [],
    pageErrors: [],
    segs: {},
    sessionOf: {},
    hold: null,
  };

  const watched = (path: string) => path === aPath || path === bPath || path.startsWith("/api/recordings");
  const byRequest = new Map<unknown, Call>();
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (!watched(path)) return;
    const m = /^\/api\/recordings\/[^/]+\/segments\/(\d+)$/.exec(path);
    const call: Call = { method: r.method(), path, tReq: Date.now() };
    if (m) call.seq = Number(m[1]);
    t.calls.push(call);
    byRequest.set(r, call);
  });
  page.on("response", (r) => {
    const call = byRequest.get(r.request());
    if (call) {
      call.status = r.status();
      call.tRes = Date.now();
    }
  });
  page.on("pageerror", (e) => t.pageErrors.push(e.message));

  await page.route(`${server.base}/api/stt`, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(sttBody) }),
  );
  await page.route(/\/api\/recordings\/[^/]+$/, async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    const id = new URL(route.request().url()).pathname.split("/").pop() as string;
    const hold = t.hold;
    if (hold && !hold.taken) {
      hold.taken = true;
      hold.onHeld();
      const segments = await hold.released;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "x-test-held": "1" },
        body: JSON.stringify({ id, sessionId: t.sessionOf[id] ?? "", segments }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ id, sessionId: t.sessionOf[id] ?? "", segments: t.segs[id] ?? [] }),
    });
  });

  return t;
}

const describeCalls = (t: Two) =>
  JSON.stringify(
    t.calls.map((c) => `${c.method} ${c.path} @${c.tReq}${c.status === undefined ? "" : ` → ${c.status} @${c.tRes}`}`),
  );
const requestsOf = (t: Two, method: string, path: string, from = 0) =>
  t.calls.slice(from).filter((c) => c.method === method && c.path === path);
const putsTo = (t: Two, rid: string) =>
  t.calls.filter((c) => c.method === "PUT" && c.path.startsWith(`/api/recordings/${rid}/segments/`));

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

/**
 * Holds the `nth` GET of `path` (a session's own URL) until the test
 * releases it, and continues the rest. `held` resolves when the held request
 * reaches the route.
 */
async function holdSessionGet(t: Two, base: string, path: string, nth: number) {
  let onHeld!: () => void;
  const heldP = new Promise<void>((r) => (onHeld = r));
  let onRelease!: () => void;
  const released = new Promise<void>((r) => (onRelease = r));
  let count = 0;
  await t.page.route(`${base}${path}`, async (route) => {
    if (route.request().method() !== "GET" || ++count !== nth) {
      await route.continue();
      return;
    }
    onHeld();
    await released;
    await route.continue();
  });
  return {
    held: () => within(heldP, HELD_MS, `GET ${path} #${nth} to reach the route`),
    release: () => onRelease(),
  };
}

/** Arms the recordings-GET hold: the next GET of any recording is held until released with a list. */
function armRecordingHold(t: Two) {
  let onHeld!: () => void;
  const heldP = new Promise<void>((r) => (onHeld = r));
  let onRelease!: (segments: Seg[]) => void;
  const released = new Promise<Seg[]>((r) => (onRelease = r));
  t.hold = { onHeld, released, taken: false };
  return {
    held: () => within(heldP, HELD_MS, "a GET /api/recordings/<id> to reach the route"),
    release: (segments: Seg[]) => onRelease(segments),
  };
}

/** Opens /session?id=A and waits for the wizard to settle. */
async function openA(ctx: Ctx, t: Two) {
  await t.page.goto(`${ctx.server.base}/session?id=${t.a}`);
  await t.page.locator("textarea.tall, .wiz-steps").first().waitFor({ state: "visible", timeout: 15_000 });
  await t.page.waitForLoadState("networkidle");
  expect(await t.page.locator(P1_LINK).count(), "precondition (A open): the p1 link").toBe(1);
  expect(await t.page.locator(HINT).count(), `precondition (A open): ${HINT} count`).toBe(2);
}

/** "B on screen": the path, then the patient links, then the textarea count, then its value. */
async function bOnScreen(t: Two, label: string, dialogue = "نص ب") {
  const { page } = t;
  const u = new URL(page.url());
  expect({ path: u.pathname, search: u.search }, `${label}: the path and location.search`).toEqual({
    path: "/session",
    search: "",
  });
  expect(
    { p2: await page.locator(P2_LINK).count(), p1: await page.locator(P1_LINK).count() },
    `${label}: the patient links (p2 is B's, p1 is A's)`,
  ).toEqual({ p2: 1, p1: 0 });
  expect(await page.locator("textarea.tall").count(), `${label}: textarea.tall count`).toBe(1);
  expect(await page.locator("textarea.tall").inputValue(), `${label}: textarea.tall value`).toBe(dialogue);
}

/** Clicks the sidebar link and waits for B's wizard. Returns the click time and the time B was on screen. */
async function switchToB(t: Two) {
  const tClick = Date.now();
  await t.page.locator(SIDEBAR).click();
  await t.page.locator(P2_LINK).waitFor({ state: "visible", timeout: 15_000 });
  await bOnScreen(t, "B on screen");
  expect(await t.page.locator(HINT).count(), `precondition (B open): ${HINT} count`).toBe(2);
  return { tClick, tSwitch: Date.now() };
}

/** The mic's state: counts, then aria-label, `.voice.rec` count and the status label. */
async function micState(page: Page) {
  const mics = await page.locator(MIC).count();
  return {
    mics,
    aria: mics === 1 ? await page.locator(MIC).getAttribute("aria-label") : `<${MIC} count ${mics}>`,
    rec: await page.locator(REC).count(),
    label: mics === 1 ? ((await page.locator(MIC_LABEL).textContent()) ?? "").trim() : "",
  };
}

/**
 * "Start on X": the mic is enabled and idle; click it; POST /api/recordings
 * answers 201 (its response time is t201); SQL says the recording is X's; the
 * mic shows recording within 5 s.
 */
async function startOn(ctx: Ctx, t: Two, sessionId: string, who: string) {
  const { page } = t;
  expect(await page.locator(MIC).count(), `precondition (start on ${who}): ${MIC} count`).toBe(1);
  expect(await page.locator(MIC).isEnabled(), `precondition (start on ${who}): the mic is enabled`).toBe(true);
  expect(await page.locator(MIC).getAttribute("aria-label"), `precondition (start on ${who}): the mic's aria-label`).toBe(
    START,
  );
  const created = page.waitForResponse(
    (r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/recordings",
    { timeout: 15_000 },
  );
  await page.locator(MIC).click();
  const res = await created;
  expect(res.status(), `start on ${who}: POST /api/recordings status; ${describeCalls(t)}`).toBe(201);
  const rid = ((await res.json()) as { id: string }).id;
  t.sessionOf[rid] = sessionId;
  const post = t.calls.filter((c) => c.method === "POST" && c.path === "/api/recordings" && c.status === 201).pop();
  const t201 = post?.tRes ?? Date.now();
  const rows = await ctx.db.query(`SELECT "sessionId" FROM recordings WHERE id = $1`, [rid]);
  expect(rows.map((r) => r.sessionId), `start on ${who}: recordings."sessionId" for ${rid}`).toEqual([sessionId]);
  const state = await pollFor(
    () => micState(page),
    (s) => s.aria === STOP && s.rec === 1,
    5000,
  );
  expect({ aria: state.aria, rec: state.rec }, `start on ${who}: the mic is recording`).toEqual({ aria: STOP, rec: 1 });
  return { rid, t201 };
}

/** Waits up to `ms` for a PATCH of `path` after call index `from` that answered 200. */
async function patch200(t: Two, path: string, from: number, ms: number, what: string) {
  const ok = await pollFor(
    () => requestsOf(t, "PATCH", path, from).some((c) => c.status === 200),
    (v) => v,
    ms,
  );
  expect(ok, `${what}: a PATCH ${path} answered 200; ${describeCalls(t)}`).toBe(true);
}

/** P-A: the fake path works. A's first segment reaches A's textarea, its autosave and SQL. */
async function pA(ctx: Ctx, t: Two, rid: string) {
  const { page } = t;
  const want = `نص أ\n${A1}`;
  const mark = t.calls.length;
  t.segs[rid] = [done(0, A1)];
  const value = await pollFor(() => page.locator("textarea.tall").inputValue(), (v) => v === want, 8000);
  expect(value, "precondition (P-A): A's textarea.tall").toBe(want);
  await patch200(t, t.aPath, mark, 5000, "precondition (P-A)");
  const row = await pollFor(() => sessionRow(ctx.db, t.a), (r) => r.dialogue === want, 5000);
  expect(row.dialogue, "precondition (P-A): A's dialogue in SQL").toBe(want);
}

/** a1–a3, shared by R1–R3. */
async function bUntouched(ctx: Ctx, t: Two) {
  await bOnScreen(t, "a1: B on screen");
  expect(requestsOf(t, "PATCH", t.bPath).length, `a2: PATCH B requests; ${describeCalls(t)}`).toBe(0);
  expect((await sessionRow(ctx.db, t.b)).dialogue, "a2: B's dialogue in SQL").toBe("نص ب");
  expect((await sessionRow(ctx.db, t.a)).dialogue, "a3: A's dialogue in SQL").toBe(`نص أ\n${A1}`);
}

const getsAfter = (t: Two, rid: string, after: number) =>
  requestsOf(t, "GET", `/api/recordings/${rid}`).filter((c) => c.tReq > after);

describe("#96: a recording's transcript is applied only to its own session after a switch (browser)", () => {
  it(
    "R1: A's running recording stops at the switch, and its next segment never reaches B",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const { page } = t;
        await openA(ctx, t);
        const { rid, t201 } = await startOn(ctx, t, t.a, "A");
        await pA(ctx, t, rid);
        t.segs[rid] = [done(0, A1), pending(1)];

        expect(putsTo(t, rid), `precondition (i): no PUT to ${rid} before the switch; ${describeCalls(t)}`).toEqual([]);
        const sinceStart = Date.now() - t201;
        expect(sinceStart < 10_000, `precondition (ii): now − t201 < 10 s (was ${sinceStart} ms)`).toBe(true);

        const { tClick, tSwitch } = await switchToB(t);
        t.segs[rid] = [done(0, A1), done(1, A2)];
        await page.waitForTimeout(6000);

        await bUntouched(ctx, t);
        const mic = await micState(page);
        expect(mic.mics, `a4: ${MIC} count`).toBe(1);
        expect({ aria: mic.aria, rec: mic.rec, label: mic.label }, "a4: B's mic is idle").toEqual({
          aria: START,
          rec: 0,
          label: IDLE,
        });
        expect(getsAfter(t, rid, tSwitch + 1000), `a5: GETs of ${rid} after tSwitch + 1 s; ${describeCalls(t)}`).toEqual([]);

        const seg0 = `/api/recordings/${rid}/segments/0`;
        const flushed = await pollFor(
          () => requestsOf(t, "PUT", seg0).find((c) => c.status !== undefined),
          (c) => c !== undefined,
          10_000,
        );
        expect(flushed, `a6: a PUT ${seg0} with a response; ${describeCalls(t)}`).toBeDefined();
        const put = flushed as Call;
        expect(
          { atOrAfterClick: put.tReq >= tClick, beforeRotation: put.tReq < t201 + 14_000, status: put.status },
          `a6: the seq 0 PUT is the destroy() flush (tClick ${tClick}, t201 ${t201}, sent ${put.tReq})`,
        ).toEqual({ atOrAfterClick: true, beforeRotation: true, status: 200 });
        const wait = t201 + 17_000 - Date.now();
        if (wait > 0) await page.waitForTimeout(wait);
        expect(
          putsTo(t, rid).map((c) => c.seq),
          `a6: PUTs to ${rid} by t201 + 17 s; ${describeCalls(t)}`,
        ).toEqual([0]);
        const stored = await ctx.db.query(`SELECT seq FROM segments WHERE "recordingId" = $1 ORDER BY seq`, [rid]);
        expect(stored.map((r) => r.seq), `a6: segments in SQL for ${rid}`).toEqual([0]);
        const recs = await ctx.db.query(`SELECT "sessionId" FROM recordings WHERE id = $1`, [rid]);
        expect(recs.map((r) => r.sessionId), `a6: ${rid}'s session`).toEqual([t.a]);
        const ofB = await ctx.db.query(`SELECT count(*)::int AS n FROM recordings WHERE "sessionId" = $1`, [t.b]);
        expect(ofB[0].n, "a6: recordings for B").toBe(0);
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "R2: A's stopped recording with a segment still transcribing never reaches B",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const { page } = t;
        await openA(ctx, t);
        const { rid } = await startOn(ctx, t, t.a, "A");
        await pA(ctx, t, rid);
        t.segs[rid] = [done(0, A1), pending(1)];

        await page.locator(MIC).click();
        const seg0 = `/api/recordings/${rid}/segments/0`;
        const put = await pollFor(
          () => requestsOf(t, "PUT", seg0).find((c) => c.status !== undefined),
          (c) => c !== undefined,
          5000,
        );
        expect(put?.status, `precondition: PUT ${seg0} after the stop; ${describeCalls(t)}`).toBe(200);
        const stopped = await pollFor(
          () => micState(page),
          (s) => s.aria === START,
          5000,
        );
        expect(stopped.aria, "precondition: the mic's aria-label after the stop").toBe(START);
        const polled = await pollFor(
          () => getsAfter(t, rid, (put as Call).tRes as number).length,
          (n) => n > 0,
          5000,
        );
        expect(polled, `precondition: a GET of ${rid} after the PUT; ${describeCalls(t)}`).toBeGreaterThan(0);

        const { tSwitch } = await switchToB(t);
        t.segs[rid] = [done(0, A1), done(1, A2), pending(2)];
        await page.waitForTimeout(6000);

        await bUntouched(ctx, t);
        expect(getsAfter(t, rid, tSwitch + 1000), `a4: GETs of ${rid} after tSwitch + 1 s; ${describeCalls(t)}`).toEqual([]);
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "R3: A's poll reply held across the switch never reaches B",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const { page } = t;
        await openA(ctx, t);
        const { rid } = await startOn(ctx, t, t.a, "A");
        await pA(ctx, t, rid);
        t.segs[rid] = [done(0, A1), pending(1)];

        const hold = armRecordingHold(t);
        await hold.held();
        await switchToB(t);

        const heldResponse = page.waitForResponse(
          (r) =>
            r.request().method() === "GET" &&
            new URL(r.url()).pathname === `/api/recordings/${rid}` &&
            r.headers()["x-test-held"] === "1",
          { timeout: HELD_MS },
        );
        hold.release([done(0, A1), done(1, A2)]);
        await heldResponse;
        await page.waitForTimeout(3000);

        await bUntouched(ctx, t);
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "R4 (control): after the switch, B's own recording reaches B's dialogue",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const { page } = t;
        await openA(ctx, t);
        await switchToB(t);
        const { rid } = await startOn(ctx, t, t.b, "B");
        const want = `نص ب\n${B1}`;
        const mark = t.calls.length;
        t.segs[rid] = [done(0, B1)];

        const value = await pollFor(() => page.locator("textarea.tall").inputValue(), (v) => v === want, 8000);
        expect(value, "B's textarea.tall").toBe(want);
        await patch200(t, t.bPath, mark, 5000, "B's autosave");
        const row = await pollFor(() => sessionRow(ctx.db, t.b), (r) => r.dialogue === want, 5000);
        expect(row.dialogue, "B's dialogue in SQL").toBe(want);
        expect((await sessionRow(ctx.db, t.a)).dialogue, "A's dialogue in SQL").toBe("نص أ");
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "R5 (control): A's segment that arrives before B's row lands still goes to A",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const { page } = t;
        const holdB = await holdSessionGet(t, ctx.server.base, t.bPath, 1);
        await openA(ctx, t);
        const { rid } = await startOn(ctx, t, t.a, "A");
        await pA(ctx, t, rid);

        await page.locator(SIDEBAR).click();
        await holdB.held();
        const mark = t.calls.length;
        t.segs[rid] = [done(0, A1), done(1, A2)];

        expect(await page.locator(P1_LINK).count(), "precondition: A's p1 link while B's GET is held").toBe(1);
        const want = `نص أ\n${A1}\n${A2}`;
        const value = await pollFor(() => page.locator("textarea.tall").inputValue(), (v) => v === want, 8000);
        expect(value, "A's textarea.tall while B's GET is held").toBe(want);
        await patch200(t, t.aPath, mark, 5000, "A's autosave while B's GET is held");
        const row = await pollFor(() => sessionRow(ctx.db, t.a), (r) => r.dialogue === want, 5000);
        expect(row.dialogue, "A's dialogue in SQL").toBe(want);

        holdB.release();
        await page.locator(P2_LINK).waitFor({ state: "visible", timeout: 15_000 });
        await bOnScreen(t, "B on screen");
        expect((await sessionRow(ctx.db, t.b)).dialogue, "B's dialogue in SQL").toBe("نص ب");
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );
});
