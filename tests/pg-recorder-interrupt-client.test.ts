import { readFile } from "node:fs/promises";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, request, signIn, withServerOnFreshDb, type Server, type TestDb } from "./pg/harness.mjs";

// B1-B13 of #279 (recording survives interruptions on tablets and phones), in
// a real browser against `next start` on a fresh database, written before the
// implementation, in a separate session, from the approved spec (v2 and its
// amendments). The tests PR ships them with no app code, so all but B5 and B6
// are red on main by design.
//
// The setup and the GET /api/stt fake are pg-session-switch-recording's. An
// init script keeps the microphone tracks and the MediaRecorder instances and
// counts getUserMedia calls; B8, B11 and B12 replace MediaRecorder with a
// fake. In B7 and B11-B13 the recordings GET is faked too. POST
// /api/recordings and the segment PUTs are always real: a PUT's success is
// never faked. Transcription has no key, so a stored segment ends `failed` and
// keeps its audio file.
//
// The browser is playwright's bundled Chromium headless shell, else the
// installed Google Chrome, with the fake media device; never skipped. Every
// wait is bounded. A fixed wait is used only to let audio be recorded, or to
// show that nothing happens.

const TIMEOUT = SERVER_START_MS + 120_000;

const SEGMENT_PUT = "**/api/recordings/*/segments/*";
const RECORDING_GET = /\/api\/recordings\/[^/]+$/;
const MIC = ".voice .mic";
const MIC_LABEL = ".voice .vt b";
const REC = ".voice.rec";
const TEXTAREA = "textarea.tall";
const START = "بدء التسجيل";
const STOP = "إيقاف التسجيل";
const INTERRUPTED = "انقطع التسجيل — لا يُسجَّل شيء الآن";
const WAITING = "بانتظار الصوت من الميكروفون…";

/** Markers that are in neither seeded dialogue ("نص أ", "نص ب"). */
const A1 = "مقطع أ ١";
const B1 = "مقطع ب ١";

type Seg = { seq: number; status: string; text: string; error: string; provider: string; note: string };
const done = (seq: number, text: string): Seg => ({ seq, status: "done", text, error: "", provider: "OpenAI", note: "" });
const failed = (seq: number): Seg => ({ seq, status: "failed", text: "", error: "تعذّر", provider: "OpenAI", note: "" });

async function launchBrowser(): Promise<Browser> {
  const args = ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"];
  try {
    return await chromium.launch({ args });
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome", args });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #279 tests.\n" +
          `  chromium.launch({ args }): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome", args }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

type Ctx = { db: TestDb; server: Server; defer: (cleanup: () => unknown) => void };

type Probe = {
  __tracks: MediaStreamTrack[];
  __recs: MediaRecorder[];
  __gum: number;
  /** When the fake recorder delivered its `stop` (B12). */
  __stopDelivered?: number;
  __locks: { released: boolean }[];
  __lockRequests: string[];
};

type T = {
  page: Page;
  a: string;
  /** Recording ids, in the order the mic started them. */
  rids: string[];
  /** Node time of each recordings GET. */
  gets: number[];
  /** Segment PUTs answered 200, as paths. */
  stored: string[];
  /** When set, answers the recordings GET; null lets it through to the server. */
  fake: ((rid: string) => Seg[] | Promise<Seg[]>) | null;
};

/** How the fake MediaRecorder behaves. */
type FakeOpts = { emits: boolean; stopMs: number };

/** Keeps the tracks and the recorders, and counts getUserMedia calls. */
function keepInstances() {
  const w = window as unknown as Probe;
  w.__tracks = [];
  w.__recs = [];
  w.__gum = 0;
  const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (c) => {
    w.__gum += 1;
    const stream = await real(c);
    w.__tracks.push(...stream.getTracks());
    return stream;
  };
  const Real = window.MediaRecorder;
  window.MediaRecorder = class extends Real {
    constructor(stream: MediaStream, options?: MediaRecorderOptions) {
      super(stream, options);
      w.__recs.push(this);
    }
  };
}

/** Replaces MediaRecorder with one that reports `recording` and emits only what `opts` says. */
function fakeRecorder(opts: FakeOpts) {
  const w = window as unknown as Probe;
  class Fake extends EventTarget {
    static isTypeSupported(type: string) {
      return type === "audio/webm;codecs=opus";
    }
    state = "inactive";
    mimeType = "audio/webm;codecs=opus";
    ondataavailable: ((e: Event) => void) | null = null;
    onstart: ((e: Event) => void) | null = null;
    onstop: ((e: Event) => void) | null = null;
    onerror: ((e: Event) => void) | null = null;
    onpause: ((e: Event) => void) | null = null;
    timer = 0;
    constructor() {
      super();
      w.__recs.push(this as unknown as MediaRecorder);
    }
    fire(type: "dataavailable" | "stop", extra: object = {}) {
      const event = Object.assign(new Event(type), extra);
      this.dispatchEvent(event);
      this[`on${type}`]?.call(this, event);
    }
    chunk() {
      this.fire("dataavailable", { data: new Blob([new Uint8Array(200).fill(1)], { type: this.mimeType }) });
    }
    start() {
      this.state = "recording";
      if (opts.emits) this.timer = window.setInterval(() => this.chunk(), 1000);
    }
    stop() {
      if (this.state === "inactive") return;
      this.state = "inactive";
      window.clearInterval(this.timer);
      window.setTimeout(() => {
        if (opts.emits) this.chunk();
        w.__stopDelivered = Date.now();
        this.fire("stop");
      }, opts.stopMs);
    }
  }
  window.MediaRecorder = Fake as unknown as typeof MediaRecorder;
}

/** Replaces navigator.wakeLock with one that records its requests and sentinels. */
function fakeWakeLock() {
  const w = window as unknown as Probe;
  w.__locks = [];
  w.__lockRequests = [];
  Object.defineProperty(navigator, "wakeLock", {
    configurable: true,
    value: {
      request: async (type: string) => {
        w.__lockRequests.push(type);
        const sentinel = Object.assign(new EventTarget(), {
          released: false,
          release: async () => {
            sentinel.released = true;
            sentinel.dispatchEvent(new Event("release"));
          },
        });
        w.__locks.push(sentinel);
        return sentinel;
      },
    },
  });
}

async function createDraft(server: Server, cookie: string, patientId: string): Promise<string> {
  const res = await request(server.base, "POST", "/api/sessions", { cookie, body: { patientId } });
  expect(res.status, `POST /api/sessions ${patientId}: ${JSON.stringify(res.body).slice(0, 300)}`).toBe(201);
  return res.body.session.id as string;
}

type SetupOpts = {
  viewport?: { width: number; height: number };
  recorder?: FakeOpts;
  wakeLock?: boolean;
  /** B10: every provider available, so the picker's long reasons don't overflow the box (#81 owns that). */
  shortProviders?: boolean;
};

/** A c1 therapist on /session?id=A: draft A on p1 ("نص أ"), consented. */
async function setup(ctx: Ctx, opts: SetupOpts = {}): Promise<T> {
  const { db, server } = ctx;
  const { cookie, token } = await signIn(server.base, db, { clinicId: "c1", role: "therapist" });
  const a = await createDraft(server, cookie, "p1");
  const patched = await request(server.base, "PATCH", `/api/sessions/${a}`, { cookie, body: { dialogue: "نص أ" } });
  expect(patched.status, `PATCH A: ${JSON.stringify(patched.body).slice(0, 300)}`).toBe(200);
  const consent = await request(server.base, "POST", `/api/sessions/${a}/consent`, { cookie });
  expect(consent.status, `consent A: ${JSON.stringify(consent.body).slice(0, 300)}`).toBe(200);
  const stt = await request(server.base, "GET", "/api/stt", { cookie });
  expect(stt.status, `GET /api/stt: ${JSON.stringify(stt.body).slice(0, 300)}`).toBe(200);
  const sttBody = { ...(stt.body as Record<string, unknown>), ready: true, reason: null } as Record<string, unknown>;
  if (opts.shortProviders) {
    sttBody.providers = (sttBody.providers as object[]).map((p) => ({ ...p, available: true, reason: null }));
  }

  const browser = await launchBrowser();
  ctx.defer(() => browser.close());
  const bctx = await browser.newContext({
    viewport: opts.viewport ?? { width: 1280, height: 900 },
    permissions: ["microphone"],
  });
  await bctx.addCookies([{ name: "mada_session", value: token, url: server.base }]);
  const page = await bctx.newPage();
  const t: T = { page, a, rids: [], gets: [], stored: [], fake: null };

  page.on("response", (r) => {
    const p = new URL(r.url()).pathname;
    if (r.request().method() === "PUT" && r.status() === 200 && p.startsWith("/api/recordings/")) t.stored.push(p);
  });
  await page.route(`${server.base}/api/stt`, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(sttBody) }),
  );
  await page.route(RECORDING_GET, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    t.gets.push(Date.now());
    if (!t.fake) return route.continue();
    const id = new URL(route.request().url()).pathname.split("/").pop() as string;
    const segments = await t.fake(id);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ id, sessionId: a, segments }),
    });
  });
  await page.addInitScript(keepInstances);
  if (opts.recorder) await page.addInitScript(fakeRecorder, opts.recorder);
  if (opts.wakeLock) await page.addInitScript(fakeWakeLock);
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

/** Clicks the mic; returns the new recording's id once the mic offers to stop. */
async function startRecording(t: T): Promise<string> {
  const created = t.page.waitForResponse(
    (r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/recordings",
    { timeout: 15_000 },
  );
  await t.page.locator(MIC).click();
  const res = await created;
  expect(res.status(), "POST /api/recordings").toBe(201);
  const rid = ((await res.json()) as { id: string }).id;
  t.rids.push(rid);
  await t.page.locator(`${MIC}[aria-label="${STOP}"]`).waitFor({ state: "visible", timeout: 5000 });
  return rid;
}

/** Waits for `.voice.rec`, then records for `ms` more. */
async function recordFor(t: T, ms: number) {
  await t.page.locator(REC).waitFor({ state: "visible", timeout: 10_000 });
  await t.page.waitForTimeout(ms);
}

/** The microphone dies: the real track stops and `ended` is dispatched. */
const endTrack = (t: T): Promise<number> =>
  t.page.evaluate(() => {
    const track = (window as unknown as Probe).__tracks.at(-1) as MediaStreamTrack;
    const at = Date.now();
    track.stop();
    track.dispatchEvent(new Event("ended"));
    return at;
  });

const message = (t: T) => t.page.locator(MIC_LABEL).filter({ hasText: INTERRUPTED });

async function expectMessage(t: T, ms = 10_000) {
  await expect
    .poll(async () => ((await t.page.locator(MIC_LABEL).textContent()) ?? "").trim(), {
      message: "message visible",
      timeout: ms,
      interval: 100,
    })
    .toBe(INTERRUPTED);
}

/** From now on, notes whether the message ever appears, even for a moment. */
const watchForMessage = (t: T) =>
  t.page.evaluate((text) => {
    const w = window as unknown as { __sawMessage: boolean };
    w.__sawMessage = false;
    new MutationObserver(() => {
      if (document.body.textContent?.includes(text)) w.__sawMessage = true;
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  }, INTERRUPTED);

const sawMessage = (t: T) => t.page.evaluate(() => (window as unknown as { __sawMessage: boolean }).__sawMessage);

type Row = { rid: string; seq: number; bytes: number; status: string };

const rowsOf = async (db: TestDb, sessionId: string): Promise<Row[]> =>
  (await db.query(
    `SELECT s."recordingId" AS rid, s.seq, s.bytes, s.status
       FROM segments s JOIN recordings r ON r.id = s."recordingId"
      WHERE r."sessionId" = $1 ORDER BY s."recordingId", s.seq`,
    [sessionId],
  )) as unknown as Row[];

const recordingsOf = async (db: TestDb, sessionId: string): Promise<string[]> =>
  (await db.query(`SELECT id FROM recordings WHERE "sessionId" = $1`, [sessionId])).map((r) => r.id as string);

const dialogue = (t: T) => t.page.locator(TEXTAREA).inputValue();

const times = (text: string, part: string) => text.split(part).length - 1;

describe("#279: a recording that is interrupted (browser)", () => {
  it(
    "B1: the track ends: message, mic idle, and the audio before it is stored and decodes",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        await startRecording(t);
        await recordFor(t, 4000);
        await endTrack(t);

        await expectMessage(t);
        expect(await t.page.locator(REC).count(), ".voice.rec count").toBe(0);
        expect(await t.page.locator(MIC).getAttribute("aria-label"), "the mic's aria-label").toBe(START);

        const rows = await pollFor(
          () => rowsOf(ctx.db, t.a),
          (r) => r.length > 0 && r[0].bytes > 0 && r[0].status === "failed",
          15_000,
        );
        expect(rows.map((r) => [r.rid, r.seq, r.status]), "segments rows").toEqual([[t.rids[0], 0, "failed"]]);
        expect(rows[0].bytes, "bytes").toBeGreaterThan(0);
        const file = await readFile(path.join(ctx.server.dataDir, "recordings", t.rids[0], "0.webm"));
        expect(file.length, "size of 0.webm").toBe(rows[0].bytes);
        expect(file.subarray(0, 4).toString("hex"), "first bytes of 0.webm").toBe("1a45dfa3");
        const seconds = await t.page.evaluate(async (base64) => {
          const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
          const audio = new OfflineAudioContext(1, 1, 48_000);
          return (await audio.decodeAudioData(bytes.buffer)).duration;
        }, file.toString("base64"));
        expect(seconds, "decoded seconds").toBeGreaterThanOrEqual(2);

        await t.page.waitForTimeout(20_000);
        expect(await recordingsOf(ctx.db, t.a), "recordings after 20 s").toEqual([t.rids[0]]);
        expect(await t.page.evaluate(() => (window as unknown as Probe).__gum), "getUserMedia calls").toBe(1);
      }),
    TIMEOUT,
  );

  it(
    "B2: the recorder stops by itself: one tap starts a second recording in the same session",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const first = await startRecording(t);
        await recordFor(t, 2000);
        await t.page.evaluate(() => (window as unknown as Probe).__recs.at(-1)?.stop());
        await expectMessage(t);

        const second = await startRecording(t);
        expect(second, "a second recording").not.toBe(first);
        await recordFor(t, 2000);
        expect(await message(t).count(), "the message after the tap").toBe(0);
        await t.page.locator(MIC).click();

        const rows = await pollFor(() => rowsOf(ctx.db, t.a), (r) => new Set(r.map((x) => x.rid)).size >= 2, 20_000);
        expect([...new Set(rows.map((r) => r.rid))].sort(), "recordings with segments").toEqual([first, second].sort());
        expect((await recordingsOf(ctx.db, t.a)).sort(), "A's recordings").toEqual([first, second].sort());
      }),
    TIMEOUT,
  );

  it(
    "B3: a short mute leaves recording and comes back with no message; a long one shows it",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        await startRecording(t);
        await recordFor(t, 1500);

        const blip = await t.page.evaluate(async (text) => {
          const track = (window as unknown as Probe).__tracks.at(-1) as MediaStreamTrack;
          let added = false;
          const seen = new MutationObserver(() => {
            if (document.body.textContent?.includes(text)) added = true;
          });
          seen.observe(document.body, { subtree: true, childList: true, characterData: true });
          const until = (want: boolean, what: string) =>
            new Promise<void>((resolve, reject) => {
              const check = () => (document.querySelector(".voice.rec") !== null) === want;
              const observer = new MutationObserver(() => {
                if (check()) settle();
              });
              const timer = setTimeout(() => {
                observer.disconnect();
                reject(new Error(`timed out: ${what}`));
              }, 5000);
              const settle = () => {
                clearTimeout(timer);
                observer.disconnect();
                resolve();
              };
              observer.observe(document.body, { subtree: true, childList: true, attributes: true });
              if (check()) settle();
            });
          const start = performance.now();
          track.dispatchEvent(new Event("mute"));
          await until(false, ".voice.rec removed");
          const gone = performance.now() - start;
          track.dispatchEvent(new Event("unmute"));
          await until(true, ".voice.rec back");
          await new Promise((r) => setTimeout(r, 3000));
          seen.disconnect();
          return { gone, added, rec: document.querySelector(".voice.rec") !== null };
        }, INTERRUPTED);
        expect(blip.gone, "ms until .voice.rec was removed").toBeLessThan(500);
        expect(blip.added, "the message was added during the blip").toBe(false);
        expect(blip.rec, ".voice.rec 3 s after unmute").toBe(true);

        const took = await t.page.evaluate(async (text) => {
          const track = (window as unknown as Probe).__tracks.at(-1) as MediaStreamTrack;
          const start = performance.now();
          track.dispatchEvent(new Event("mute"));
          while (!document.querySelector(".voice .vt b")?.textContent?.includes(text)) {
            if (performance.now() - start > 8000) break;
            await new Promise((r) => setTimeout(r, 50));
          }
          return performance.now() - start;
        }, INTERRUPTED);
        expect(took, "ms until the message").toBeLessThan(4000);
      }),
    TIMEOUT,
  );

  it(
    "B4: the clock jumps 60 s and the page becomes visible: message",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        await startRecording(t);
        await recordFor(t, 2000);
        await t.page.evaluate(() => {
          const real = Date.now.bind(Date);
          Date.now = () => real() + 60_000;
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await expectMessage(t, 5000);
      }),
    TIMEOUT,
  );

  it(
    "B5 (control): a hidden page keeps recording and stores seq 0",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const rid = await startRecording(t);
        await recordFor(t, 1000);
        await watchForMessage(t);
        await t.page.evaluate(() => {
          Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
          Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await t.page.waitForTimeout(20_000);

        expect(await t.page.locator(REC).count(), ".voice.rec count").toBe(1);
        expect(await sawMessage(t), "the message appeared").toBe(false);
        const rows = await pollFor(() => rowsOf(ctx.db, t.a), (r) => r.length > 0, 10_000);
        expect(rows.map((r) => [r.rid, r.seq]), "segments rows").toContainEqual([rid, 0]);
      }),
    TIMEOUT,
  );

  it(
    "B6 (control): a normal stop shows no message, then or after the drain",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        const rid = await startRecording(t);
        await recordFor(t, 3000);
        await watchForMessage(t);
        await t.page.locator(MIC).click();
        await t.page.locator(`${MIC}[aria-label="${START}"]`).waitFor({ state: "visible", timeout: 5000 });
        const rows = await pollFor(() => rowsOf(ctx.db, t.a), (r) => r.length > 0, 15_000);
        expect(rows.map((r) => [r.rid, r.seq]), "segments rows").toEqual([[rid, 0]]);
        await t.page.waitForTimeout(10_000);
        expect(await sawMessage(t), "the message appeared").toBe(false);
      }),
    TIMEOUT,
  );

  it(
    "B7: resumed while the first recording is still queued: its text comes first",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        // The first recording lists only what is really stored; the second is done from the start.
        t.fake = async (id) => {
          if (id === t.rids[1]) return [done(0, B1)];
          const rows = await ctx.db.query(`SELECT seq FROM segments WHERE "recordingId" = $1 ORDER BY seq`, [id]);
          return rows.map((r) => done(r.seq as number, A1));
        };
        await t.page.route(SEGMENT_PUT, (route) => route.abort());
        await startRecording(t);
        await recordFor(t, 3000);
        await endTrack(t);
        await expectMessage(t);
        await startRecording(t);
        await recordFor(t, 6000);
        expect(await dialogue(t), "the textarea while the first is queued").not.toContain(B1);

        await t.page.unroute(SEGMENT_PUT);
        const value = await pollFor(() => dialogue(t), (v) => v.endsWith(`${A1}\n${B1}`), 40_000);
        expect(value, "the textarea").toBe(`نص أ\n${A1}\n${B1}`);
        expect(await t.page.locator(REC).count(), ".voice.rec count").toBe(1);
        expect(await message(t).count(), "the message").toBe(0);
      }),
    TIMEOUT,
  );

  it(
    "B8: a recorder that never emits: never shown as recording, then the message",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx, { recorder: { emits: false, stopMs: 0 } });
        await startRecording(t);
        expect(await t.page.locator(REC).count(), ".voice.rec count").toBe(0);
        expect(((await t.page.locator(MIC_LABEL).textContent()) ?? "").trim(), "the label").toBe(WAITING);
        await expectMessage(t, 12_000);
      }),
    TIMEOUT,
  );

  it(
    "B9: the screen is kept awake while recording and released when the track ends",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx, { wakeLock: true });
        await startRecording(t);
        await recordFor(t, 2000);
        const locks = () =>
          t.page.evaluate(() => {
            const w = window as unknown as Probe;
            return { requests: w.__lockRequests, released: w.__locks.map((l) => l.released) };
          });
        const held = await pollFor(locks, (l) => l.requests.length > 0, 5000);
        expect(held.requests.length, "request count").toBe(1);
        expect(held, "held while recording").toEqual({ requests: ["screen"], released: [false] });

        await endTrack(t);
        const after = await pollFor(locks, (l) => l.released[0] === true, 5000);
        expect(after, "after ended").toEqual({ requests: ["screen"], released: [true] });
      }),
    TIMEOUT,
  );

  it(
    "B10: at 375 px the interrupted state does not overflow",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx, { viewport: { width: 375, height: 667 }, shortProviders: true });
        const width = () => t.page.evaluate(() => document.documentElement.scrollWidth);
        const before = await width();
        await startRecording(t);
        await recordFor(t, 2000);
        await endTrack(t);
        await expectMessage(t);
        expect(await message(t).isVisible(), "the message is visible").toBe(true);
        const box = await t.page.locator(".voice").evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
        expect(box.scroll, `.voice scrollWidth (clientWidth ${box.client})`).toBeLessThanOrEqual(box.client + 1);
        expect(await width(), "document scrollWidth").toBeLessThanOrEqual(before);
      }),
    TIMEOUT,
  );

  it(
    "B11: a recording that captured nothing has its text added exactly once",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx, { recorder: { emits: false, stopMs: 0 } });
        t.fake = () => [done(0, A1)];
        await startRecording(t);
        const gets = await pollFor(() => t.gets.length, (n) => n >= 2, 10_000);
        expect(gets, "GETs before the interruption").toBeGreaterThanOrEqual(2);
        expect(await message(t).count(), "precondition: not interrupted yet").toBe(0);

        await expectMessage(t, 12_000);
        await t.page.waitForTimeout(6000);
        expect(times(await dialogue(t), A1), "times the text is in the textarea").toBe(1);
      }),
    TIMEOUT,
  );

  it(
    "B12: a poll while the last chunk is still on its way loses no text",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx, { recorder: { emits: true, stopMs: 1900 } });
        // Nothing is listed until the real PUT was answered.
        t.fake = () => (t.stored.length > 0 ? [done(0, A1)] : []);
        await startRecording(t);
        await recordFor(t, 0);
        const seen = t.gets.length;
        const polled = await pollFor(() => t.gets.length, (n) => n > seen, 10_000);
        expect(polled, "a GET while recording").toBeGreaterThan(seen);
        await t.page.waitForTimeout(1000);
        const endedAt = await endTrack(t);

        await expectMessage(t);
        const deliveredAt = await pollFor(
          () => t.page.evaluate(() => (window as unknown as Probe).__stopDelivered ?? 0),
          (v) => v > 0,
          5000,
        );
        expect(deliveredAt, "the recorder's stop was delivered").toBeGreaterThan(0);
        expect(
          t.gets.filter((at) => at > endedAt && at < deliveredAt).length,
          `GETs between ended (${endedAt}) and the recorder's stop (${deliveredAt}); ${t.gets.join(", ")}`,
        ).toBeGreaterThan(0);
        const value = await pollFor(() => dialogue(t), (v) => v.includes(A1), 15_000);
        expect(times(value, A1), "the text in the textarea").toBe(1);
      }),
    TIMEOUT,
  );

  it(
    "B13: a failed earlier segment does not hold newer text",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const t = await setup(ctx);
        let first: Seg = failed(0);
        t.fake = (id) => (id === t.rids[0] ? [first] : id === t.rids[1] ? [done(0, B1)] : []);
        await startRecording(t);
        await recordFor(t, 2000);
        await endTrack(t);
        await expectMessage(t);
        await startRecording(t);

        const newer = await pollFor(() => dialogue(t), (v) => v.includes(B1), 10_000);
        expect(newer, "the textarea while the first is failed").toBe(`نص أ\n${B1}`);
        first = done(0, A1);
        const both = await pollFor(() => dialogue(t), (v) => v.includes(A1), 10_000);
        expect(both, "the textarea once the first is done").toBe(`نص أ\n${B1}\n${A1}`);
      }),
    TIMEOUT,
  );
});
