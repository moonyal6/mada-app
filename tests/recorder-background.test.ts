import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

// T1-T9 of #103 (leaving the voice box while a stopped recording is still
// uploading drops the queued audio), written before the implementation, in a
// separate session, from the approved spec (v2). The tests PR ships them with
// no app code, so T1-T7 and T9 are red on main by design; T8 is a control and
// green on main.
//
// The fakes follow recorder-signed-out.test.ts: `lib/api` and
// `lib/voice/recorder` are imported dynamically after `vi.resetModules()` and
// after the globals are stubbed. `window` also records the `beforeunload`
// handlers added and removed. `MediaRecorder` is a fake whose `stop` emits one
// Blob with a text of its own (empty while `emptyBlobs` is set). Every faked
// refusal answers the route's real body.

type Snapshot = {
  phase: "idle" | "starting" | "recording" | "draining" | "stopped" | "error";
  captured: number;
  pendingUpload: number;
};

type Recorder = { start(): Promise<void>; stop(): void; destroy(): void };

type RecorderModule = {
  SegmentedRecorder: new (opts: {
    sessionId: string;
    segmentMs?: number;
    onChange: (s: Snapshot) => void;
  }) => Recorder;
};

type ApiModule = {
  ApiError: new (status: number, code: string) => Error;
  apiGet: <T = unknown>(url: string) => Promise<T>;
};

type Answer = Response | Promise<Response>;

type Put = { seq: number; body: Blob; status: number | null };

type UnloadEvent = { preventDefault: Mock<() => void>; returnValue: unknown };
type UnloadHandler = (e: UnloadEvent) => unknown;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ok = () => json(200, { ok: true });
const serverError = () => json(500, {});
const signedOut = () => json(401, { error: "signed_out" });
const readOnly = () =>
  json(403, { error: "clinic_read_only", message: "لا يمكن تنفيذ هذا الإجراء لأن العيادة في وضع القراءة فقط." });

type Env = {
  api: ApiModule;
  rec: Recorder;
  snaps: Snapshot[];
  last: () => Snapshot;
  assign: Mock<(url: string) => void>;
  trackStop: Mock<() => void>;
  /** The `beforeunload` handlers registered now. */
  unload: Set<UnloadHandler>;
  /** How many `beforeunload` handlers were registered at each `assign` call. */
  unloadAtAssign: number[];
  /** Segment PUTs in the order they were sent, with the status each was answered (null if none). */
  puts: Put[];
  /** The text of each non-empty Blob the fake recorders emitted, in order (= seq order). */
  emitted: string[];
  constructions: number;
  emptyBlobs: boolean;
  unexpected: string[];
  put: (seq: number) => Answer;
};

type SetupOpts = {
  deferStopMs?: number;
  post?: () => Answer;
  put?: (seq: number) => Answer;
};

/** Stubs the globals, imports a fresh lib/api.ts and recorder, and builds a recorder for session s1. */
async function setup(opts: SetupOpts = {}): Promise<Env> {
  vi.resetModules();
  const unload = new Set<UnloadHandler>();
  const unloadAtAssign: number[] = [];
  const assign = vi.fn<(url: string) => void>(() => {
    unloadAtAssign.push(unload.size);
  });
  vi.stubGlobal("window", {
    location: { assign },
    addEventListener: vi.fn((type: string, h: UnloadHandler) => {
      if (type === "beforeunload") unload.add(h);
    }),
    removeEventListener: vi.fn((type: string, h: UnloadHandler) => {
      if (type === "beforeunload") unload.delete(h);
    }),
  });

  const trackStop = vi.fn<() => void>();
  const stream = { getTracks: () => [{ stop: trackStop }] };
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn(async () => stream) } });

  const env = {
    snaps: [] as Snapshot[],
    assign,
    trackStop,
    unload,
    unloadAtAssign,
    puts: [] as Put[],
    emitted: [] as string[],
    constructions: 0,
    emptyBlobs: false,
    unexpected: [] as string[],
    put: opts.put ?? (() => ok()),
  } as Env;
  env.last = () => env.snaps[env.snaps.length - 1];

  class FakeMediaRecorder {
    static isTypeSupported(t: string) {
      return t === "audio/webm;codecs=opus";
    }
    state: "inactive" | "recording" | "paused" = "inactive";
    ondataavailable: ((e: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    onerror: (() => void) | null = null;
    private n: number;
    constructor() {
      this.n = env.constructions++;
    }
    start() {
      this.state = "recording";
    }
    stop() {
      if (this.state === "inactive") return;
      this.state = "inactive";
      const fire = () => {
        const text = env.emptyBlobs ? "" : `seg-${this.n}`;
        if (text) env.emitted.push(text);
        this.ondataavailable?.({ data: new Blob([text]) });
        this.onstop?.();
      };
      if (opts.deferStopMs) setTimeout(fire, opts.deferStopMs);
      else fire();
    }
  }
  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST" && url === "/api/recordings") return (opts.post ?? (() => json(201, { id: "rec1" })))();
      const m = /^\/api\/recordings\/rec1\/segments\/(\d+)$/.exec(url);
      if (method === "PUT" && m) {
        const entry: Put = { seq: Number(m[1]), body: init?.body as Blob, status: null };
        env.puts.push(entry);
        const res = await env.put(entry.seq);
        entry.status = res.status;
        return res;
      }
      // Every GET is answered signed_out: the tests use one to probe the hold.
      if (method === "GET") return signedOut();
      env.unexpected.push(`${method} ${url}`);
      return json(500, { error: "unexpected" });
    }),
  );

  env.api = (await import("@/lib/api")) as unknown as ApiModule;
  const { SegmentedRecorder } = (await import("@/lib/voice/recorder")) as unknown as RecorderModule;
  env.rec = new SegmentedRecorder({ sessionId: "s1", segmentMs: 1000, onChange: (s) => env.snaps.push(s) });
  return env;
}

/** A few real event-loop turns, so promise chains (Response bodies) settle. */
async function flush() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

/** Advances fake time in `stepMs` steps, flushing between steps. */
async function advance(ms: number, stepMs = 50) {
  let left = ms;
  do {
    const step = Math.min(stepMs, left);
    await vi.advanceTimersByTimeAsync(step);
    await flush();
    left -= step;
  } while (left > 0);
}

/** Advances in 50 ms steps until `done()` or `capMs`. */
async function advanceUntil(done: () => boolean, capMs: number) {
  for (let t = 0; t < capMs && !done(); t += 50) await advance(50);
}

const pairs = (puts: Put[]) => puts.map((p) => [p.seq, p.status]);
const seqsAnswered = (puts: Put[], status: number) => puts.filter((p) => p.status === status).map((p) => p.seq);
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i);

/** Records until `n` segments are captured, then stops and lets the last one and any PUT settle. */
async function recordAndStop(env: Env, n = 3) {
  void env.rec.start().catch(() => {});
  await advanceUntil(() => (env.snaps.at(-1)?.captured ?? 0) >= n - 1, 20_000);
  env.rec.stop();
  await advance(100);
  expect(env.emitted.length, "precondition: segments captured").toBe(n);
  expect(env.puts.length, "precondition: PUTs sent before destroy").toBeGreaterThan(0);
}

/** Calls apiGet (answered signed_out) and reports whether and how it settled. */
async function probe(env: Env) {
  const out: { settled: boolean; error: unknown } = { settled: false, error: undefined };
  env.api.apiGet("/api/recordings/rec1").then(
    () => (out.settled = true),
    (e) => {
      out.settled = true;
      out.error = e;
    },
  );
  await advance(100);
  return out;
}

/** The hold is gone: a signed_out answer redirects, once. */
async function expectRedirectsNow(env: Env) {
  expect(env.assign, "window.location.assign calls before the probe").not.toHaveBeenCalled();
  await probe(env);
  expect(env.assign, "a signed_out answer after the queue emptied redirects").toHaveBeenCalledTimes(1);
  expect(env.assign).toHaveBeenCalledWith("/signin");
}

/** The hold is kept: a signed_out answer rejects and doesn't redirect. */
async function expectHeld(env: Env) {
  const got = await probe(env);
  expect(env.assign, "window.location.assign calls").not.toHaveBeenCalled();
  expect(got.settled, "the signed_out call settled").toBe(true);
  expect(got.error).toBeInstanceOf(env.api.ApiError);
  expect(got.error).toMatchObject({ status: 401, code: "signed_out" });
}

/** Every segment answered 200 once, in seq order, with its own bytes. */
async function expectAllStored(env: Env) {
  expect(seqsAnswered(env.puts, 200), "segments answered 200, in send order").toEqual(upTo(env.emitted.length));
  for (const p of env.puts.filter((x) => x.status === 200)) {
    expect(await p.body.text(), `the body of PUT /segments/${p.seq}`).toBe(env.emitted[p.seq]);
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

const LONG = 60_000;

describe("#103 SegmentedRecorder destroyed with audio still queued", () => {
  it("T1: the queue is still uploaded, in order, each segment with its own bytes", async () => {
    const env = await setup({ put: () => serverError() });
    await recordAndStop(env);
    env.rec.destroy();
    env.put = () => ok();
    await advance(60_000, 1000);
    await expectAllStored(env);
    expect(env.unexpected).toEqual([]);
  }, LONG);

  it("T2: destroy() while recording stops the mic at once, uploads the flushed segment and reports nothing more", async () => {
    const env = await setup({ deferStopMs: 50, put: () => serverError() });
    void env.rec.start().catch(() => {});
    await advance(100);
    expect(env.last().phase, "precondition: recording").toBe("recording");
    const constructed = env.constructions;

    env.rec.destroy();
    expect(env.trackStop, "the track's stop(), synchronously").toHaveBeenCalled();
    const reported = env.snaps.length;
    await advance(5000);
    env.put = () => ok();
    await advance(30_000, 1000);

    expect(env.constructions, "no new MediaRecorder after destroy").toBe(constructed);
    expect(env.emitted.length, "the open segment was flushed").toBe(1);
    await expectAllStored(env);
    expect(env.snaps.length, "onChange calls after destroy()").toBe(reported);
  }, LONG);

  it("T3: signed out: destroy() doesn't redirect, the retries go on and the queue drains", async () => {
    const env = await setup({ put: () => signedOut() });
    await recordAndStop(env);
    env.rec.destroy();
    await flush();
    expect(env.assign, "window.location.assign calls at destroy").not.toHaveBeenCalled();
    const sent = env.puts.length;
    await advance(60_000, 1000);
    expect(env.puts.length, "PUTs sent in the 60 s after destroy").toBeGreaterThan(sent);
    env.put = () => ok();
    await advance(60_000, 1000);
    await expectAllStored(env);
    expect(env.assign, "window.location.assign calls while draining").not.toHaveBeenCalled();
  }, LONG);

  it("T4: while the destroyed queue is held a signed_out call rejects; after the drain it redirects once", async () => {
    const env = await setup({ put: () => signedOut() });
    await recordAndStop(env);
    env.rec.destroy();
    await flush();
    await expectHeld(env);
    env.put = () => ok();
    await advance(60_000, 1000);
    await expectAllStored(env);
    await expectRedirectsNow(env);
  }, LONG);

  it.each([
    [400, "invalid_seq"],
    [400, "empty_body"],
    [404, "not_found"],
    [413, "too_large"],
  ])("T5: after destroy(), %i %s on seq 0 drops that segment only", async (status, error) => {
    const env = await setup({ put: () => serverError() });
    await recordAndStop(env);
    env.rec.destroy();
    const mark = env.puts.length;
    env.put = (seq) => (seq === 0 ? json(status, { error }) : ok());
    await advance(60_000, 1000);
    expect(pairs(env.puts.slice(mark)), "PUTs after destroy").toEqual([
      [0, status],
      [1, 200],
      [2, 200],
    ]);
    const done = env.puts.length;
    await advance(120_000, 1000);
    expect(env.puts.length, "PUTs in the next 120 s").toBe(done);
    await expectRedirectsNow(env);
  }, LONG);

  it("T5: signed out first, then every segment answered 404 not_found: no redirect while the queue empties", async () => {
    const env = await setup({ put: () => signedOut() });
    await recordAndStop(env);
    env.rec.destroy();
    await flush();
    expect(env.assign, "window.location.assign calls at destroy").not.toHaveBeenCalled();
    env.put = () => json(404, { error: "not_found" });
    await advance(60_000, 1000);
    expect(seqsAnswered(env.puts, 404), "segments answered 404").toEqual([0, 1, 2]);
    await expectRedirectsNow(env);
  }, LONG);

  it("T6: read-only keeps the whole queue and the hold, and uploads it all once the clinic is active", async () => {
    const env = await setup({ put: () => readOnly() });
    await recordAndStop(env);
    env.rec.destroy();
    const mark = env.puts.length;
    await advance(9 * 60_000, 1000);
    const late = env.puts.length;
    await advance(60_000, 1000);
    expect(env.puts.length, "PUTs still sent in the 10th minute after destroy").toBeGreaterThan(late);
    expect([...new Set(env.puts.slice(mark).map((p) => p.seq))], "seqs sent while read-only").toEqual([0]);
    await expectHeld(env);
    env.put = () => ok();
    await advance(60_000, 1000);
    await expectAllStored(env);
    await expectRedirectsNow(env);
  }, LONG);

  it.each<[string, () => Answer]>([
    ["500", serverError],
    ["a network error", () => Promise.reject(new TypeError("fetch failed"))],
    ["403 cross_origin", () => json(403, { error: "cross_origin" })],
    ["408", () => json(408, {})],
    ["429", () => json(429, {})],
    ["401 with another body", () => json(401, { error: "unauthorized" })],
    ["404 with no body", () => new Response(null, { status: 404 })],
    ["413 with no body", () => new Response(null, { status: 413 })],
    ["400 with another body", () => json(400, { error: "invalid_json" })],
  ])("T7: after destroy(), %s keeps the segment and retries", async (_name, answer) => {
    // A mounted recorder drops on any 413, so the queue is built on a 500 first.
    const env = await setup({ put: () => serverError() });
    await recordAndStop(env);
    env.rec.destroy();
    const mark = env.puts.length;
    env.put = () => answer();
    await advance(9 * 60_000, 1000);
    const late = env.puts.length;
    await advance(60_000, 1000);
    expect(env.puts.length, "PUTs still sent in the 10th minute after destroy").toBeGreaterThan(late);
    expect([...new Set(env.puts.slice(mark).map((p) => p.seq))], "seqs sent").toEqual([0]);
    env.put = () => ok();
    await advance(60_000, 1000);
    await expectAllStored(env);
  }, LONG);

  it("T8 (control): a mounted recorder answered 404 not_found keeps retrying seq 0 and drops nothing", async () => {
    const env = await setup({ put: () => json(404, { error: "not_found" }) });
    void env.rec.start().catch(() => {});
    await advance(60_000, 500);
    expect(env.last().captured, "captured").toBeGreaterThan(1);
    expect(env.last().pendingUpload, "nothing dropped").toBe(env.last().captured);
    expect(env.puts.length, "PUTs sent").toBeGreaterThan(1);
    expect([...new Set(env.puts.map((p) => p.seq))], "seqs sent").toEqual([0]);
    env.rec.destroy();
  }, LONG);

  it("T9: beforeunload is registered exactly while a recorder holds the redirect", async () => {
    // Nothing before start().
    {
      const env = await setup();
      expect(env.unload.size, "beforeunload handlers before start()").toBe(0);
    }
    // Nothing after a refused POST.
    {
      const env = await setup({ post: () => readOnly() });
      await env.rec.start();
      expect(env.last().phase, "precondition: the start was refused").toBe("error");
      expect(env.unload.size, "beforeunload handlers after a refused POST").toBe(0);
    }
    // Nothing after a destroyed pending start.
    {
      let answer!: (r: Response) => void;
      const env = await setup({ post: () => new Promise<Response>((r) => (answer = r)) });
      const started = env.rec.start();
      await flush();
      env.rec.destroy();
      answer(json(201, { id: "rec1" }));
      await started;
      expect(env.unload.size, "beforeunload handlers after a destroyed pending start").toBe(0);
    }
    // Present while recording and while draining after destroy(); removed once drained.
    {
      const env = await setup({ put: () => serverError() });
      void env.rec.start().catch(() => {});
      await advance(100);
      expect(env.unload.size, "beforeunload handlers while recording").toBeGreaterThan(0);
      await advance(2000);
      env.rec.stop();
      await advance(100);
      env.rec.destroy();
      await advance(100);
      expect(env.unload.size, "beforeunload handlers while draining after destroy()").toBeGreaterThan(0);
      const event: UnloadEvent = { preventDefault: vi.fn(), returnValue: undefined };
      for (const h of env.unload) h(event);
      expect(event.preventDefault, "the handler calls preventDefault").toHaveBeenCalled();
      env.put = () => ok();
      await advance(60_000, 1000);
      await expectAllStored(env);
      expect(env.unload.size, "beforeunload handlers once drained").toBe(0);
    }
    // The release that redirects finds no handler registered.
    {
      const env = await setup();
      void env.rec.start().catch(() => {});
      await advanceUntil(() => env.puts.some((p) => p.status === 200), 5000);
      expect(env.last().pendingUpload, "precondition: everything uploaded").toBe(0);
      await expectHeld(env);
      expect(env.last().pendingUpload, "precondition: still uploaded").toBe(0);
      env.emptyBlobs = true;
      env.rec.destroy();
      await advance(100);
      expect(env.assign, "window.location.assign calls at destroy").toHaveBeenCalledTimes(1);
      expect(env.unloadAtAssign, "beforeunload handlers registered at the redirect").toEqual([0]);
    }
  }, LONG);
});
