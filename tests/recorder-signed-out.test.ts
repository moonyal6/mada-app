import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

// T12-T17 and T22-T24 of #68 (send a signed-out user to /signin on the next
// click), the recorder part (Q1 = A: keep capturing and keep the queue while
// signed out; the redirect waits until the recorder is idle with an empty
// queue, or destroyed). Written before the implementation, in a separate
// session, from the approved spec (v3). PR 68-0 ships them with no app code,
// so T12-T15 and T22-T24 are red on main by design, until 68a merges. T16
// and T17 are controls and green on main.
//
// What each red one does on main:
//  - T12: the recorder goes to phase "error" and nothing calls assign.
//  - T13, T14: a signed_out segment answer sets `offline`, and the snapshot
//    has no `signedOut`.
//  - T15, T24: `destroy()` never calls assign (the recorder takes no hold).
//    Changed by #103 (its T10 and T11): `destroy()` now keeps the hold while
//    audio is queued, keeps uploading, and the redirect waits for a later
//    signed_out answer after the queue is empty. Red on main until 103a.
//  - T22: (a) a recorder destroyed while its POST is pending still reaches
//    phase "recording"; (b) one destroyed while getUserMedia is pending
//    still sends the POST and never stops the track.
//  - T23: a signed_out answer after the error phase never calls assign.
//
// lib/voice/recorder.ts and lib/api.ts are client modules with no
// `server-only`, so they are imported directly (D11), but dynamically, after
// `vi.resetModules()` and after the globals are stubbed, and cast through
// `unknown` to local interfaces, so the typecheck stays green on main. Both
// are imported after the same reset, so the recorder and the test share one
// lib/api.ts and its hold.
//
// Stubbed globals: `window` (`{ location: { assign }, addEventListener,
// removeEventListener }`),
// `fetch` (routed by method and URL; every answer is a fresh Response),
// `navigator` (`mediaDevices.getUserMedia` resolves to a stream with one
// track whose `stop()` is a spy) and `MediaRecorder` (a fake: `start` sets
// "recording"; `stop` sets "inactive", then emits one Blob whose text is
// distinct per instance and calls `onstop`, at once or after `deferStopMs`
// of fake time; the `throwOnConstruct`-th construction throws).
//
// Fake timers fake setTimeout, setInterval and Date only, so `flush()` can
// still wait on real setImmediate turns for promise chains (Response bodies)
// between fake-timer steps.

type Snapshot = {
  phase: "idle" | "starting" | "recording" | "draining" | "stopped" | "error";
  error: string | null;
  recordingId: string | null;
  captured: number;
  pendingUpload: number;
  offline: boolean;
  /** New in #68. */
  signedOut?: boolean;
};

type Recorder = { start(): Promise<void>; stop(): void; destroy(): void };

type RecorderModule = {
  SegmentedRecorder: new (opts: {
    sessionId: string;
    segmentMs?: number;
    onChange: (s: Snapshot) => void;
  }) => Recorder;
};

type ApiErrorLike = Error & { status: number; code: string };

type ApiModule = {
  ApiError: new (status: number, code: string) => ApiErrorLike;
  apiGet: <T = unknown>(url: string) => Promise<T>;
};

type Answer = Response | Promise<Response>;

type Put = { seq: number; body: Blob; status: number | null };

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const signedOut = () => json(401, { error: "signed_out" });
const ok = () => json(200, { ok: true });

type Stream = { getTracks: () => { stop: Mock<() => void> }[] };

type Env = {
  api: ApiModule;
  rec: Recorder;
  snaps: Snapshot[];
  last: () => Snapshot;
  assign: Mock<(url: string) => void>;
  track: { stop: Mock<() => void> };
  /** POST /api/recordings calls. */
  posts: number;
  /** Segment PUTs in the order they were sent, with the status each was answered (null until then). */
  puts: Put[];
  /** The text of each Blob the fake recorders emitted, in emission order (= seq order). */
  emitted: string[];
  /** Requests the router didn't expect. */
  unexpected: string[];
  /** Answer to POST /api/recordings. */
  post: () => Answer;
  /** Answer to each segment PUT. */
  put: (seq: number) => Answer;
  /** Answer to any GET. */
  get: (url: string) => Answer;
};

type SetupOpts = {
  throwOnConstruct?: number;
  deferStopMs?: number;
  getUserMedia?: () => Promise<Stream>;
  post?: () => Answer;
  put?: (seq: number) => Answer;
  get?: (url: string) => Answer;
};

/** Stubs the globals, imports a fresh lib/api.ts and recorder, and builds a recorder for session s1. */
async function setup(opts: SetupOpts = {}): Promise<Env> {
  vi.resetModules();
  const assign = vi.fn<(url: string) => void>();
  vi.stubGlobal("window", { location: { assign }, addEventListener: vi.fn(), removeEventListener: vi.fn() });

  const track = { stop: vi.fn<() => void>() };
  const stream: Stream = { getTracks: () => [track] };
  vi.stubGlobal("navigator", {
    mediaDevices: { getUserMedia: vi.fn(opts.getUserMedia ?? (async () => stream)) },
  });

  const emitted: string[] = [];
  let constructions = 0;
  let instances = 0;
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
      constructions += 1;
      if (opts.throwOnConstruct === constructions) throw new Error("fake MediaRecorder construction failed");
      this.n = instances++;
    }
    start() {
      this.state = "recording";
    }
    stop() {
      if (this.state === "inactive") return;
      this.state = "inactive";
      const fire = () => {
        const text = `seg-${this.n}`;
        emitted.push(text);
        this.ondataavailable?.({ data: new Blob([text]) });
        this.onstop?.();
      };
      if (opts.deferStopMs) setTimeout(fire, opts.deferStopMs);
      else fire();
    }
  }
  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);

  const env = {
    snaps: [] as Snapshot[],
    assign,
    track,
    posts: 0,
    puts: [] as Put[],
    emitted,
    unexpected: [] as string[],
    post: opts.post ?? (() => json(201, { id: "rec1" })),
    put: opts.put ?? (() => ok()),
    get: opts.get ?? (() => signedOut()),
  } as Env;
  env.last = () => env.snaps[env.snaps.length - 1];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST" && url === "/api/recordings") {
        env.posts += 1;
        return env.post();
      }
      const m = /^\/api\/recordings\/rec1\/segments\/(\d+)$/.exec(url);
      if (method === "PUT" && m) {
        const entry: Put = { seq: Number(m[1]), body: init?.body as Blob, status: null };
        env.puts.push(entry);
        const res = await env.put(entry.seq);
        entry.status = res.status;
        return res;
      }
      if (method === "GET") return env.get(url);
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

/** Advances fake time in 50 ms steps, flushing between steps. */
async function advance(ms: number) {
  let left = ms;
  do {
    const step = Math.min(50, left);
    await vi.advanceTimersByTimeAsync(step);
    await flush();
    left -= step;
  } while (left > 0);
}

/** Advances in 50 ms steps until `done()` or `capMs`. */
async function advanceUntil(done: () => boolean, capMs: number) {
  for (let t = 0; t < capMs && !done(); t += 50) await advance(50);
}

const brief = (s: Snapshot | undefined) => JSON.stringify(s);
const seqs = (puts: Put[]) => puts.map((p) => p.seq);

/**
 * After destroy() with audio still queued (#103): the hold stays and the
 * uploads go on; once every segment is stored, the next signed_out answer
 * redirects once.
 */
async function keepsHoldAfterDestroy(env: Env) {
  const sent = env.puts.length;
  await advance(30_000);
  expect(env.assign, "window.location.assign calls 30 s after destroy").not.toHaveBeenCalled();
  expect(env.puts.length, "PUTs sent in the 30 s after destroy").toBeGreaterThan(sent);

  env.put = () => ok();
  const stored = () => new Set(env.puts.filter((p) => p.status === 200).map((p) => p.seq));
  await advanceUntil(() => stored().size >= env.emitted.length, 60_000);
  expect([...stored()], "segments answered 200").toEqual(env.emitted.map((_, i) => i));
  expect(env.assign, "window.location.assign calls once drained").not.toHaveBeenCalled();

  void env.api.apiGet("/api/recordings/rec1").catch(() => {});
  await advance(100);
  expect(env.assign, "a signed_out answer after the queue drained redirects").toHaveBeenCalledTimes(1);
  expect(env.assign).toHaveBeenCalledWith("/signin");
}

/**
 * T13's state: recording, segment 0 answered 200, every later PUT
 * signed_out, run until 3 segments are captured. Drives only; no assertion.
 */
async function signedOutWhileRecording(): Promise<Env> {
  const env = await setup({ put: (seq) => (seq === 0 ? ok() : signedOut()) });
  void env.rec.start().catch(() => {});
  await advanceUntil(() => (env.last()?.captured ?? 0) >= 3, 20_000);
  return env;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("#68 SegmentedRecorder while signed out (Q1 = A)", () => {
  it("T12: POST /api/recordings answered signed_out redirects once and sends no PUT", async () => {
    const env = await setup({ post: () => signedOut() });
    void env.rec.start().catch(() => {});
    await advance(3000);
    expect(env.assign, `window.location.assign calls; last snapshot ${brief(env.last())}`).toHaveBeenCalledTimes(1);
    expect(env.assign).toHaveBeenCalledWith("/signin");
    expect(seqs(env.puts), "segment PUTs").toEqual([]);
    expect(env.unexpected).toEqual([]);
  });

  it("T13: signed out mid-recording: capture goes on, the queue is kept in order, no redirect", async () => {
    const env = await signedOutWhileRecording();
    const last = env.last();
    expect(last?.captured, `captured; last snapshot ${brief(last)}`).toBeGreaterThanOrEqual(3);
    expect(env.assign, "window.location.assign calls").not.toHaveBeenCalled();
    expect(last, "the last snapshot").toMatchObject({ phase: "recording", signedOut: true, offline: false });
    expect(last.pendingUpload, `pendingUpload; last snapshot ${brief(last)}`).toBe(last.captured - 1);
    const sent = seqs(env.puts);
    expect(sent.filter((s) => s === 1).length, `PUT /segments/1 sent more than once; PUTs ${JSON.stringify(sent)}`).toBeGreaterThan(1);
    expect(sent.filter((s) => s >= 2), `PUTs for seq 2 or later; PUTs ${JSON.stringify(sent)}`).toEqual([]);
    expect(env.unexpected).toEqual([]);
  });

  it("T14: signed in again: the queue drains in seq order with each segment's own bytes; after stop the hold is gone", async () => {
    const env = await signedOutWhileRecording();
    env.put = () => ok();
    await advanceUntil(() => env.last()?.pendingUpload === 0, 60_000);

    const uploaded = () => env.puts.filter((p) => p.status === 200);
    const checkUploads = async (when: string) => {
      const captured = env.last().captured;
      expect(seqs(uploaded()), `${when}: segments answered 200, in send order; all PUTs ${JSON.stringify(seqs(env.puts))}`).toEqual(
        Array.from({ length: captured }, (_, i) => i),
      );
      for (const p of uploaded()) {
        expect(await p.body.text(), `${when}: the body of PUT /segments/${p.seq}`).toBe(env.emitted[p.seq]);
      }
    };
    await checkUploads("drained while recording");
    expect(env.last().pendingUpload, `last snapshot ${brief(env.last())}`).toBe(0);
    expect(env.last().signedOut, `signedOut once drained; last snapshot ${brief(env.last())}`).toBe(false);
    expect(env.assign, "window.location.assign calls while draining").not.toHaveBeenCalled();

    env.rec.stop();
    await advanceUntil(() => env.last()?.phase === "stopped", 10_000);
    expect(env.last().phase, `phase after stop; last snapshot ${brief(env.last())}`).toBe("stopped");
    await checkUploads("after stop");
    expect(env.assign, "window.location.assign calls after stop").not.toHaveBeenCalled();

    void env.api.apiGet("/api/recordings/rec1").catch(() => {});
    await advance(100);
    expect(env.assign, "a signed_out answer after the recorder stopped redirects").toHaveBeenCalledTimes(1);
    expect(env.assign).toHaveBeenCalledWith("/signin");
    expect(env.unexpected).toEqual([]);
  });

  it("T15: signed out with a queue: stop() drains without redirecting; destroy() keeps the hold while audio is queued", async () => {
    const env = await signedOutWhileRecording();
    expect(env.last().pendingUpload, `queued before stop; last snapshot ${brief(env.last())}`).toBeGreaterThan(0);
    env.rec.stop();
    await advance(100);
    expect(env.last().phase, `phase after stop; last snapshot ${brief(env.last())}`).toBe("draining");
    expect(env.assign, "window.location.assign calls after stop").not.toHaveBeenCalled();
    env.rec.destroy();
    await keepsHoldAfterDestroy(env);
  });

  it("T16 (negative): an upload 500 or network error is offline, not signed out; a 413 is dropped and the queue moves on", async () => {
    // A 500.
    {
      const env = await setup({ put: () => json(500, {}) });
      void env.rec.start().catch(() => {});
      await advanceUntil(() => env.puts.some((p) => p.status === 500) && env.last()?.offline === true, 5000);
      expect(env.last(), "after a 500").toMatchObject({ offline: true });
      expect(env.last().signedOut, "signedOut after a 500").toBeFalsy();
      expect(env.assign, "assign after a 500").not.toHaveBeenCalled();
      env.rec.destroy();
      vi.unstubAllGlobals();
    }
    // A fetch rejection.
    {
      const env = await setup({ put: () => Promise.reject(new TypeError("fetch failed")) });
      void env.rec.start().catch(() => {});
      await advanceUntil(() => env.puts.length > 0 && env.last()?.offline === true, 5000);
      expect(env.puts.length, "PUTs sent").toBeGreaterThan(0);
      expect(env.last(), "after a network error").toMatchObject({ offline: true });
      expect(env.last().signedOut, "signedOut after a network error").toBeFalsy();
      expect(env.assign, "assign after a network error").not.toHaveBeenCalled();
      env.rec.destroy();
      vi.unstubAllGlobals();
    }
    // A 413 on seq 0, then 200.
    {
      const env = await setup({ put: (seq) => (seq === 0 ? json(413, { error: "too_large" }) : ok()) });
      void env.rec.start().catch(() => {});
      await advanceUntil(() => env.puts.some((p) => p.seq === 1 && p.status === 200), 5000);
      expect(
        env.puts.map((p) => [p.seq, p.status]),
        "PUTs: seq 0 answered 413 once, then seq 1 answered 200",
      ).toEqual([
        [0, 413],
        [1, 200],
      ]);
      expect(env.last(), "after the 413 and the 200").toMatchObject({ pendingUpload: 0, offline: false });
      expect(env.assign, "assign after a 413").not.toHaveBeenCalled();
      expect(env.unexpected).toEqual([]);
      env.rec.destroy();
    }
  });

  it("T17 (negative): a signed_out poll in the middle of a recording rejects and doesn't redirect", async () => {
    const env = await setup();
    await env.rec.start();
    expect(env.last().phase, "recording").toBe("recording");
    let error: unknown = undefined;
    let settled = false;
    env.api.apiGet("/api/recordings/rec1").then(
      () => (settled = true),
      (e) => {
        settled = true;
        error = e;
      },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(settled, "the poll has settled").toBe(true);
    expect(error).toBeInstanceOf(env.api.ApiError);
    expect(error).toMatchObject({ status: 401, code: "signed_out" });
    expect(env.assign, "window.location.assign calls").not.toHaveBeenCalled();
    env.rec.destroy();
  });

  it("T22 (a): destroyed while POST /api/recordings is pending: no recording, no hold", async () => {
    const post = deferred<Response>();
    const env = await setup({ post: () => post.promise });
    void env.rec.start().catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(env.posts, "POST /api/recordings sent before destroy").toBe(1);
    env.rec.destroy();
    post.resolve(json(201, { id: "rec1" }));
    await advance(3000);
    expect(seqs(env.puts), "segment PUTs").toEqual([]);
    expect(env.track.stop, "the track's stop()").toHaveBeenCalled();
    expect(
      env.snaps.filter((s) => s.phase === "recording"),
      `snapshots in phase "recording"; phases ${JSON.stringify(env.snaps.map((s) => s.phase))}`,
    ).toEqual([]);
    void env.api.apiGet("/api/recordings/rec1").catch(() => {});
    await advance(100);
    expect(env.assign, "a signed_out answer after the destroyed start redirects").toHaveBeenCalledTimes(1);
    expect(env.assign).toHaveBeenCalledWith("/signin");
  });

  it("T22 (b): destroyed while getUserMedia is pending: no POST, the track is stopped", async () => {
    const gum = deferred<Stream>();
    const track = { stop: vi.fn<() => void>() };
    const env = await setup({ getUserMedia: () => gum.promise });
    void env.rec.start().catch(() => {});
    env.rec.destroy();
    gum.resolve({ getTracks: () => [track] });
    await advance(3000);
    expect(env.posts, `POST /api/recordings calls; phases ${JSON.stringify(env.snaps.map((s) => s.phase))}`).toBe(0);
    expect(track.stop, "the track's stop()").toHaveBeenCalled();
  });

  it("T23: the error phase still releases the hold once the queue drains", async () => {
    const put0 = deferred<Response>();
    const env = await setup({ throwOnConstruct: 2, put: (seq) => (seq === 0 ? put0.promise : ok()) });
    void env.rec.start().catch(() => {});
    await advanceUntil(() => env.puts.length > 0, 5000);
    await advance(50);
    expect(seqs(env.puts), "PUTs in flight").toEqual([0]);
    expect(env.last(), "while seq 0's PUT is in flight").toMatchObject({ phase: "error", pendingUpload: 1 });
    put0.resolve(ok());
    await advance(100);
    expect(env.last(), "after seq 0's PUT is answered 200").toMatchObject({ phase: "error", pendingUpload: 0 });
    void env.api.apiGet("/api/recordings/rec1").catch(() => {});
    await advance(100);
    expect(env.assign, "a signed_out answer after the error phase drained redirects").toHaveBeenCalledTimes(1);
    expect(env.assign).toHaveBeenCalledWith("/signin");
  });

  it("T24: the final segment still flushing after stop() keeps the hold", async () => {
    const put0 = deferred<Response>();
    const env = await setup({ deferStopMs: 50, put: (seq) => (seq === 0 ? put0.promise : signedOut()) });
    void env.rec.start().catch(() => {});
    await advance(1001);
    await advance(50);
    expect(seqs(env.puts), "seq 0 queued, its PUT pending").toEqual([0]);
    expect(env.puts[0].status, "seq 0's PUT still pending").toBeNull();

    env.rec.stop();
    put0.resolve(ok());
    await flush();
    await advance(50);
    expect(seqs(env.puts), "PUTs after the final segment was queued").toEqual([0, 1]);
    expect(env.puts[1].status, "the final segment's PUT answer").toBe(401);
    expect(env.assign, "window.location.assign calls").not.toHaveBeenCalled();
    expect(env.last(), "the last snapshot").toMatchObject({ signedOut: true, pendingUpload: 1 });
    env.rec.destroy();
    await keepsHoldAfterDestroy(env);
  });
});
