import { readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { chromium, type Browser, type BrowserContext, type Page, type Request } from "playwright";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, request, signIn, withServerOnFreshDb, type Server, type TestDb } from "./pg/harness.mjs";

// T12-T19 of #103 (leaving the voice box while a stopped recording is still
// uploading drops the queued audio), in a real browser against `next start`
// on a fresh database, written before the implementation, in a separate
// session, from the approved spec (v2). The tests PR ships them with no app
// code, so all but T18 are red on main by design.
//
// The setup is pg-session-switch-recording's: a c1 therapist, draft A on p1
// and draft B on p2, both consented, B the draft /session opens. GET /api/stt
// is faked so the mic is enabled; POST /api/recordings and the segment PUTs
// are real. PUT failures are `page.route` aborts, or a refusal with the
// route's real body; a PUT's success is never faked. Transcription has no
// key, so a stored segment ends `failed` and keeps its audio file.
//
// The browser is playwright's bundled Chromium headless shell, else the
// installed Google Chrome, with the fake media device; never skipped. Every
// wait is bounded. A fixed wait is used only to show that nothing happens.

const TIMEOUT = SERVER_START_MS + 150_000;

const SEGMENT_PUT = "**/api/recordings/*/segments/*";
const SEGMENT_PATH = /^\/api\/recordings\/[^/]+\/segments\/(\d+)$/;
const SESSION_NAV = 'a.nav-item[href="/session"]';
const P2_LINK = '.view a[href="/patients/p2"]';
const MIC = ".voice .mic";
const START = "بدء التسجيل";
const STOP = "إيقاف التسجيل";

const NOTICE = "تسجيل سابق";
const NOT_ADDED = "ما يُرفَع الآن لن يُضاف نصّه تلقائياً إلى حوار الجلسة.";
const UPLOADING = "تسجيل سابق: بانتظار رفع";
const OFFLINE = (n: string) => `تسجيل سابق: انقطع الاتصال — يُعاد الرفع تلقائياً (${n}). أبقِ هذه الصفحة مفتوحة.`;
const SIGNED_OUT = (n: string) =>
  `تسجيل سابق: انتهت جلسة الدخول — الصوت محفوظ على هذا الجهاز (${n} بانتظار الرفع). لا تغلق هذه الصفحة.`;
const REFUSED = "لا يمكن تنفيذ هذا الإجراء لأن العيادة في وضع القراءة فقط.";
const READ_ONLY = (n: string) =>
  `تسجيل سابق: ${n} من المقاطع بانتظار الرفع بعد إعادة تفعيل العيادة. أبقِ هذه الصفحة مفتوحة.`;
const LOST = (n: string) => `تعذّر حفظ ${n} من مقاطع تسجيل سابق على الخادم.`;
const SIGN_IN_LINK = 'a[href="/signin"][target="_blank"]';

async function launchBrowser(): Promise<Browser> {
  const args = ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"];
  try {
    return await chromium.launch({ args });
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome", args });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #103 tests.\n" +
          `  chromium.launch({ args }): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome", args }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

type Ctx = { db: TestDb; server: Server; defer: (cleanup: () => unknown) => void };

/** One segment PUT the page sent; `status` stays undefined when it was aborted. */
type Put = { seq: number; settled: boolean; status?: number; body?: string };

type T = {
  page: Page;
  bctx: BrowserContext;
  staffId: string;
  a: string;
  b: string;
  puts: Put[];
  dialogs: string[];
  docs: string[];
  pageErrors: string[];
};

async function createDraft(server: Server, cookie: string, patientId: string): Promise<string> {
  const res = await request(server.base, "POST", "/api/sessions", { cookie, body: { patientId } });
  expect(res.status, `POST /api/sessions ${patientId}: ${JSON.stringify(res.body).slice(0, 300)}`).toBe(201);
  return res.body.session.id as string;
}

async function setup(ctx: Ctx, init?: (page: Page) => Promise<unknown>): Promise<T> {
  const { db, server } = ctx;
  const { cookie, token, staffId } = await signIn(server.base, db, { clinicId: "c1", role: "therapist" });
  const a = await createDraft(server, cookie, "p1");
  const b = await createDraft(server, cookie, "p2");
  for (const id of [a, b]) {
    const res = await request(server.base, "POST", `/api/sessions/${id}/consent`, { cookie });
    expect(res.status, `consent ${id}: ${JSON.stringify(res.body).slice(0, 300)}`).toBe(200);
  }
  await db.query(`UPDATE sessions SET "createdAt" = '2000-01-01T00:00:00.000Z' WHERE id = $1`, [a]);
  const stt = await request(server.base, "GET", "/api/stt", { cookie });
  expect(stt.status, `GET /api/stt: ${JSON.stringify(stt.body).slice(0, 300)}`).toBe(200);
  const sttBody = { ...(stt.body as Record<string, unknown>), ready: true, reason: null };

  const browser = await launchBrowser();
  ctx.defer(() => browser.close());
  const bctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ["microphone"] });
  await bctx.addCookies([{ name: "mada_session", value: token, url: server.base }]);
  const page = await bctx.newPage();
  const t: T = { page, bctx, staffId, a, b, puts: [], dialogs: [], docs: [], pageErrors: [] };

  const byRequest = new Map<Request, Put>();
  page.on("request", (r) => {
    const p = new URL(r.url()).pathname;
    if (r.resourceType() === "document") t.docs.push(p);
    const m = SEGMENT_PATH.exec(p);
    if (!m || r.method() !== "PUT") return;
    const put: Put = { seq: Number(m[1]), settled: false };
    t.puts.push(put);
    byRequest.set(r, put);
  });
  page.on("requestfailed", (r) => {
    const put = byRequest.get(r);
    if (put) put.settled = true;
  });
  page.on("response", async (r) => {
    const put = byRequest.get(r.request());
    if (!put) return;
    put.status = r.status();
    put.body = await r.text().catch(() => "");
    put.settled = true;
  });
  // Every dialog is recorded and dismissed: a beforeunload one keeps the page.
  page.on("dialog", (d) => {
    t.dialogs.push(d.type());
    void d.dismiss().catch(() => {});
  });
  page.on("pageerror", (e) => t.pageErrors.push(e.message));
  await page.route(`${server.base}/api/stt`, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(sttBody) }),
  );
  if (init) await init(page);
  await page.goto(`${server.base}/session?id=${a}`);
  await page.locator(MIC).waitFor({ state: "visible", timeout: 15_000 });
  await page.waitForLoadState("networkidle");
  return t;
}

/** Polls `read` until `ok` or `ms` passes; returns the last value. */
async function pollFor<V>(read: () => Promise<V> | V, ok: (v: V) => boolean, ms: number): Promise<V> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v) || Date.now() > deadline) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
}

const abortPuts = (t: T) => t.page.route(SEGMENT_PUT, (route) => route.abort());
const restorePuts = (t: T) => t.page.unroute(SEGMENT_PUT);

/** Starts recording on A and returns the recording's id once the mic shows recording. */
async function startRecording(t: T): Promise<string> {
  const created = t.page.waitForResponse(
    (r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/recordings",
    { timeout: 15_000 },
  );
  await t.page.locator(MIC).click();
  const res = await created;
  expect(res.status(), "POST /api/recordings").toBe(201);
  const rid = ((await res.json()) as { id: string }).id;
  await t.page.locator(`${MIC}[aria-label="${STOP}"]`).waitFor({ state: "visible", timeout: 5000 });
  return rid;
}

async function badge(t: T, text: string, what: string) {
  await t.page
    .locator(".voice .segchips")
    .getByText(text)
    .first()
    .waitFor({ state: "visible", timeout: 20_000 })
    .catch(() => {
      throw new Error(`the voice box never showed ${what}; PUTs ${JSON.stringify(t.puts)}`);
    });
}

/**
 * Stops, and waits until the voice box shows `waiting` with `n` segments and
 * no PUT is in flight, so that the recorder is between two retries.
 */
async function stopBetweenRetries(t: T, waiting: string, n: string) {
  await t.page.locator(MIC).click();
  await t.page.locator(`${MIC}[aria-label="${START}"]`).waitFor({ state: "visible", timeout: 5000 });
  await badge(t, waiting, waiting);
  await badge(t, `(${n}`, `${n} segments waiting`);
  const settled = await pollFor(() => t.puts.length > 0 && t.puts.every((p) => p.settled), (v) => v, 10_000);
  expect(settled, `no PUT in flight; ${JSON.stringify(t.puts)}`).toBe(true);
  // Lets the page handle the last answer; the next retry is at least 2 s away.
  await t.page.waitForTimeout(500);
}

/** The wizard's second step: the voice box unmounts. */
async function leaveStep(t: T) {
  await t.page.locator(".wiz-step").nth(1).click();
  await t.page.locator(".voice").waitFor({ state: "detached", timeout: 10_000 });
}

/** Records one segment with every PUT aborted, stops and leaves the step. */
async function stoppedOfflineAndLeft(t: T): Promise<string> {
  await abortPuts(t);
  const rid = await startRecording(t);
  await t.page.waitForTimeout(2000);
  await stopBetweenRetries(t, "انقطع الاتصال", "١");
  await leaveStep(t);
  return rid;
}

/** The notice's text, whitespace collapsed; "" when there is none. */
async function noticeText(t: T): Promise<string> {
  const parts = await t.page.locator('[role="status"]').filter({ hasText: NOTICE }).allInnerTexts();
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

const noticeWith = (t: T, want: string, ms = 10_000) =>
  pollFor(() => noticeText(t), (v) => v.includes(want), ms);

const bodyText = async (t: T) => (await t.page.locator("body").innerText()).replace(/\s+/g, " ");

type Row = { rid: string; seq: number; bytes: number; status: string };

const rowsOf = async (db: TestDb, sessionId: string): Promise<Row[]> =>
  (await db.query(
    `SELECT s."recordingId" AS rid, s.seq, s.bytes, s.status
       FROM segments s JOIN recordings r ON r.id = s."recordingId"
      WHERE r."sessionId" = $1 ORDER BY s."recordingId", s.seq`,
    [sessionId],
  )) as unknown as Row[];

/**
 * Within 30 s the session's segments are stored under `rid` with these seqs,
 * and every one that still has audio has exactly its bytes on the server,
 * starting with the webm magic number.
 */
async function expectStored(ctx: Ctx, t: T, sessionId: string, rid: string, seqs: number[]) {
  const rows = await pollFor(
    () => rowsOf(ctx.db, sessionId),
    (r) => r.length >= seqs.length && r.every((x) => x.status === "done" || x.status === "failed"),
    30_000,
  );
  expect(
    rows.map((r) => [r.rid, r.seq]),
    `segments rows for ${sessionId}; PUTs ${JSON.stringify(t.puts)}`,
  ).toEqual(seqs.map((s) => [rid, s]));
  for (const r of rows) {
    expect(r.bytes, `bytes of seq ${r.seq}`).toBeGreaterThan(0);
    if (r.status === "done") continue;
    const file = await readFile(path.join(ctx.server.dataDir, "recordings", rid, `${r.seq}.webm`));
    expect(file.length, `size of ${r.seq}.webm`).toBe(r.bytes);
    expect(file.subarray(0, 4).toString("hex"), `first bytes of ${r.seq}.webm`).toBe("1a45dfa3");
  }
}

/** Reloads from inside the page and returns the dialogs it raised. */
async function reload(t: T): Promise<string[]> {
  expect(
    await t.page.evaluate(() => navigator.userActivation.hasBeenActive),
    "precondition: the page had a user gesture, so Chrome may show a beforeunload dialog",
  ).toBe(true);
  const mark = t.dialogs.length;
  const docs = t.docs.length;
  await t.page.evaluate(() => {
    (window as unknown as { __before: boolean }).__before = true;
    setTimeout(() => location.reload(), 0);
  });
  // Either a dialog (the page stays) or a new document.
  const reloaded = () =>
    t.page.evaluate(() => !(window as unknown as { __before?: boolean }).__before).catch(() => false);
  const outcome = await pollFor(
    async () => t.dialogs.length > mark || (t.docs.length > docs && (await reloaded())),
    (v) => v,
    15_000,
  );
  expect(outcome, "the reload raised a dialog or loaded a new document").toBe(true);
  return t.dialogs.slice(mark);
}

/** The founder's hand edit, as admin, in one transaction. */
async function flip(db: TestDb, clinicId: string, status: string) {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
    await client.query(`UPDATE subscriptions SET status = $1, reason = 'اختبار' WHERE clinic_id = $2`, [status, clinicId]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

describe("#103: audio still queued when the voice box unmounts (browser)", () => {
  it(
    "T12: two segments queued offline, step changed: both reach the server once back online",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        await abortPuts(t);
        const rid = await startRecording(t);
        await t.page.waitForTimeout(16_500);
        await stopBetweenRetries(t, "انقطع الاتصال", "٢");
        await leaveStep(t);
        await restorePuts(t);
        await expectStored(ctx, t, t.a, rid, [0, 1]);
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "T13: queued offline, session switched: the segment lands under A's recording, B has none",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        await abortPuts(t);
        const rid = await startRecording(t);
        await t.page.waitForTimeout(2000);
        await stopBetweenRetries(t, "انقطع الاتصال", "١");
        await t.page.locator(SESSION_NAV).click();
        await t.page.locator(P2_LINK).waitFor({ state: "visible", timeout: 15_000 });
        await restorePuts(t);
        await expectStored(ctx, t, t.a, rid, [0]);
        const ofB = await ctx.db.query(`SELECT id FROM recordings WHERE "sessionId" = $1`, [t.b]);
        expect(ofB, "recordings for B").toEqual([]);
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "T14: signed out: the notice stays over client and server navigation, and a new sign-in drains the queue",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const { page } = t;
        const rid = await startRecording(t);
        await ctx.db.query(`UPDATE auth_sessions SET revoked_at = now() WHERE staff_id = $1`, [t.staffId]);
        await page.waitForTimeout(2000);
        await stopBetweenRetries(t, "انتهت جلسة الدخول", "١");
        const docs = t.docs.length;
        await page.locator(".wiz-step").nth(1).click();
        // Proof that no redirect happens.
        await page.waitForTimeout(3000);

        const shown = async () => {
          const notice = await noticeWith(t, SIGNED_OUT("١"));
          return {
            path: new URL(page.url()).pathname,
            notice: notice.includes(SIGNED_OUT("١")),
            notAdded: notice.includes(NOT_ADDED),
            link: await page.locator(SIGN_IN_LINK, { hasText: "سجّل الدخول في نافذة جديدة" }).count(),
          };
        };
        const held = (p: string) => ({ path: p, notice: true, notAdded: true, link: 1 });

        expect(await shown(), "after the step change").toEqual(held("/session"));
        await page.locator('a.nav-item[href="/patients"]').click();
        await page.waitForURL((u) => u.pathname === "/patients", { timeout: 15_000 });
        expect(await shown(), "on /patients, a client page").toEqual(held("/patients"));
        await page.locator('a.nav-item[href="/dashboard"]').click();
        await page.waitForURL((u) => u.pathname === "/signin", { timeout: 15_000 });
        await page.locator("#signin-identifier").waitFor({ state: "visible", timeout: 15_000 });
        expect(await shown(), "on /signin after the server's redirect").toEqual(held("/signin"));
        expect(t.docs.slice(docs), "document requests since the step change").toEqual([]);
        expect(t.dialogs, "dialogs").toEqual([]);

        const again = await signIn(ctx.server.base, ctx.db, { clinicId: "c1", role: "therapist" });
        await t.bctx.addCookies([{ name: "mada_session", value: again.token, url: ctx.server.base }]);
        await expectStored(ctx, t, t.a, rid, [0]);
        expect(await pollFor(() => noticeText(t), (v) => v === "", 10_000), "the notice once drained").toBe("");
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "T15: step changed while recording offline: the mic is released, the notice says so, the segment arrives",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx, (page) =>
          page.addInitScript(() => {
            const w = window as unknown as { __tracks: MediaStreamTrack[] };
            w.__tracks = [];
            const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
            navigator.mediaDevices.getUserMedia = async (c) => {
              const stream = await real(c);
              w.__tracks.push(...stream.getTracks());
              return stream;
            };
          }),
        );
        await abortPuts(t);
        const rid = await startRecording(t);
        await t.page.waitForTimeout(2000);
        await leaveStep(t);
        const tracks = await t.page.evaluate(() =>
          (window as unknown as { __tracks: MediaStreamTrack[] }).__tracks.map((x) => x.readyState),
        );
        expect(tracks, "the microphone tracks").toEqual(["ended"]);
        const notice = await noticeWith(t, OFFLINE("١"));
        // Soft, so that the upload below is checked even when there is no notice.
        expect.soft(notice, "the offline notice").toContain(OFFLINE("١"));
        expect.soft(notice, "the offline notice").toContain(NOT_ADDED);
        await restorePuts(t);
        await expectStored(ctx, t, t.a, rid, [0]);
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "T16: read-only: the audio is kept with its own notice, and uploads once the clinic is active again",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const rid = await stoppedOfflineAndLeft(t);
        const before = await ctx.db.query(`SELECT status FROM subscriptions WHERE clinic_id = 'c1'`);
        const active = before[0].status as string;
        expect(active, "precondition: c1 isn't read-only yet").not.toBe("read_only");
        await flip(ctx.db, "c1", "read_only");
        await restorePuts(t);

        const notice = await noticeWith(t, READ_ONLY("١"), 30_000);
        expect(notice, "the read-only notice").toContain(REFUSED);
        expect(notice, "the read-only notice").toContain(READ_ONLY("١"));
        expect(notice, "the read-only notice").toContain(NOT_ADDED);
        expect(notice, "the offline text is gone").not.toContain("انقطع الاتصال");

        const refused = () => t.puts.filter((p) => p.status === 403 && p.body?.includes('"clinic_read_only"'));
        const n = (await pollFor(() => refused().length, (v) => v >= 2, 40_000)) as number;
        expect(n, `PUTs answered 403 clinic_read_only; ${JSON.stringify(t.puts)}`).toBeGreaterThanOrEqual(2);
        expect(await rowsOf(ctx.db, t.a), "segments while read-only").toEqual([]);

        await flip(ctx.db, "c1", active);
        await expectStored(ctx, t, t.a, rid, [0]);
        expect(await pollFor(() => noticeText(t), (v) => v === "", 10_000), "the notice once drained").toBe("");
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "T17: with unsent audio after leaving, a reload asks first; after the drain it doesn't",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const rid = await stoppedOfflineAndLeft(t);
        expect(await reload(t), "dialogs raised by a reload with unsent audio").toEqual(["beforeunload"]);
        await restorePuts(t);
        await expectStored(ctx, t, t.a, rid, [0]);
        expect(await pollFor(() => noticeText(t), (v) => v === "", 10_000), "the notice once drained").toBe("");
        expect(await reload(t), "dialogs raised by a reload after the drain").toEqual([]);
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "T18 (negative): online, a step change while recording shows no notice and a reload asks nothing",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const rid = await startRecording(t);
        await t.page.waitForTimeout(2000);
        await leaveStep(t);
        // Proof that no notice appears.
        await t.page.waitForTimeout(3000);
        const text = await bodyText(t);
        for (const s of [NOTICE, NOT_ADDED, UPLOADING]) expect(text, "no notice text on screen").not.toContain(s);
        await expectStored(ctx, t, t.a, rid, [0]);
        expect(await reload(t), "dialogs raised by the reload").toEqual([]);
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "T19: a segment the server refuses for good is reported as lost, and can be dismissed",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        await stoppedOfflineAndLeft(t);
        await t.page.route(SEGMENT_PUT, (route) =>
          route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "not_found" }) }),
        );
        expect(await noticeWith(t, LOST("١"), 30_000), "the lost notice").toContain(LOST("١"));
        const sent = t.puts.length;
        // Proof that nothing more is sent.
        await t.page.waitForTimeout(20_000);
        expect(t.puts.length, `PUTs in 20 s; ${JSON.stringify(t.puts)}`).toBe(sent);
        await t.page.getByRole("button", { name: "إخفاء" }).click();
        expect(await pollFor(() => noticeText(t), (v) => v === "", 5000), "the notice after إخفاء").toBe("");
        expect(await reload(t), "dialogs raised by the reload").toEqual([]);
        expect(t.pageErrors, "page errors").toEqual([]);
      }),
    TIMEOUT,
  );
});
