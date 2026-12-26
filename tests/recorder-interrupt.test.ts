import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

// T1-T14 of #279 (recording survives interruptions on tablets and phones),
// written before the implementation, in a separate session, from the approved
// spec (v2 and its amendments). The tests PR ships them with no app code, so
// they are red on main by design, except the controls T8, T9, T12 and T14.
//
// As in recorder-signed-out.test.ts, `lib/api` and `lib/voice/recorder` are
// imported dynamically after `vi.resetModules()` and after the globals are
// stubbed. The fakes:
//  - `MediaRecorder` records the `start` argument and emits chunks only on
//    command. `stop()` answers at once, later, never, or throws. Its events
//    reach both the `on*` property and `addEventListener` listeners.
//  - the track does the same for `ended`, `mute` and `unmute`, and has
//    `readyState` and `muted`.
//  - `document` (with `visibilityState`) and `window` keep their listeners.
//  - `navigator.wakeLock` hands out fake sentinels.
// Fake timers fake setTimeout, setInterval and Date only, so `vi.setSystemTime`
// moves the clock without running any timer.

type Snapshot = {
  phase: string;
  error: string | null;
  captured: number;
  pendingUpload: number;
  /** New in #279. */
  capturing?: boolean;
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

type Put = { seq: number; body: Blob };

/** How `stop()` answers: at once, after that many ms, never, or by throwing. */
type StopMode = "now" | "never" | "throw" | number;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ok = () => json(200, { ok: true });
const serverError = () => json(500, {});
const signedOut = () => json(401, { error: "signed_out" });

type Listener = (e: unknown) => unknown;

/** Listeners by type; `dispatch` calls the `on<type>` property and then each listener. */
class Target {
  listeners = new Map<string, Set<Listener>>();
  addEventListener(type: string, h: Listener) {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    set.add(h);
  }
  removeEventListener(type: string, h: Listener) {
    this.listeners.get(type)?.delete(h);
  }
  dispatch(type: string, extra: Record<string, unknown> = {}) {
    const event = { type, target: this, ...extra };
    const prop = (this as unknown as Record<string, unknown>)[`on${type}`];
    if (typeof prop === "function") prop.call(this, event);
    for (const h of [...(this.listeners.get(type) ?? [])]) h.call(this, event);
  }
  count(type: string) {
    return this.listeners.get(type)?.size ?? 0;
  }
  /** "type" once per registered listener. */
  all(): string[] {
    return [...this.listeners].flatMap(([type, set]) => [...set].map(() => type)).sort();
  }
}

class Track extends Target {
  kind = "audio";
  readyState: "live" | "ended" = "live";
  muted = false;
  onended: Listener | null = null;
  onmute: Listener | null = null;
  onunmute: Listener | null = null;
  /** A script's own stop() ends the track without any event. */
  stop: Mock<() => void> = vi.fn(() => {
    this.readyState = "ended";
  });
  end() {
    this.readyState = "ended";
    this.dispatch("ended");
  }
  mute() {
    this.muted = true;
    this.dispatch("mute");
  }
  unmute() {
    this.muted = false;
    this.dispatch("unmute");
  }
}

class Sentinel extends Target {
  released = false;
  onrelease: Listener | null = null;
  release: Mock<() => Promise<void>> = vi.fn(async () => {
    this.drop();
  });
  /** The browser releasing the lock, as it does when the page is hidden. */
  drop() {
    if (this.released) return;
    this.released = true;
    this.dispatch("release");
  }
}

class Page extends Target {
  visibilityState: "visible" | "hidden" = "visible";
  get hidden() {
    return this.visibilityState === "hidden";
  }
}

type FakeRecorder = Target & {
  state: "inactive" | "recording" | "paused";
  startArgs: unknown[];
  stopCalls: number;
  /** One `dataavailable` with these bytes. */
  emit(text: string): void;
  /** The last `dataavailable` (with the env's tail) and `stop`. */
  deliver(): void;
};

type Env = {
  api: ApiModule;
  rec: Recorder;
  snaps: Snapshot[];
  last: () => Snapshot;
  assign: Mock<(url: string) => void>;
  track: Track;
  doc: Page;
  win: Target;
  /** The window listeners registered by the imports alone. */
  winAtImport: string[];
  getUserMedia: Mock<() => Promise<unknown>>;
  /** Every MediaRecorder built. */
  recorders: FakeRecorder[];
  current: () => FakeRecorder;
  stopMode: StopMode;
  /** The bytes of the chunk a stop delivers; "" for a silent one. */
  tail: string;
  locks: Sentinel[];
  wakeRequest: Mock<(type: string) => Promise<Sentinel>>;
  puts: Put[];
  put: () => Answer;
  unexpected: string[];
};

type SetupOpts = {
  segmentMs?: number;
  stopMode?: StopMode;
  tail?: string;
  throwOnConstruct?: number;
  /** getUserMedia and the POST each take this long. */
  slowStartMs?: number;
  wakeLock?: "fake" | "absent" | "rejects";
  put?: () => Answer;
};

/** Stubs the globals, imports a fresh lib/api.ts and recorder, and builds a recorder for session s1. */
async function setup(opts: SetupOpts = {}): Promise<Env> {
  vi.resetModules();
  const env = {
    snaps: [] as Snapshot[],
    assign: vi.fn<(url: string) => void>(),
    track: new Track(),
    doc: new Page(),
    win: new Target(),
    recorders: [] as FakeRecorder[],
    stopMode: opts.stopMode ?? "now",
    tail: opts.tail ?? "",
    locks: [] as Sentinel[],
    puts: [] as Put[],
    put: opts.put ?? (() => ok()),
    unexpected: [] as string[],
  } as Env;
  env.last = () => env.snaps[env.snaps.length - 1];
  env.current = () => env.recorders[env.recorders.length - 1];

  vi.stubGlobal(
    "window",
    Object.assign(env.win, { location: { assign: env.assign } }),
  );
  vi.stubGlobal("document", env.doc);

  const stream = { getTracks: () => [env.track], getAudioTracks: () => [env.track] };
  const later = <V>(value: () => V) =>
    opts.slowStartMs
      ? new Promise<V>((resolve) => setTimeout(() => resolve(value()), opts.slowStartMs))
      : Promise.resolve(value());
  env.getUserMedia = vi.fn(() => later(() => stream));

  env.wakeRequest = vi.fn(async (type: string) => {
    if (opts.wakeLock === "rejects") throw new Error(`NotAllowedError: ${type}`);
    const sentinel = new Sentinel();
    env.locks.push(sentinel);
    return sentinel;
  });
  vi.stubGlobal("navigator", {
    mediaDevices: { getUserMedia: env.getUserMedia },
    ...(opts.wakeLock === "absent" ? {} : { wakeLock: { request: env.wakeRequest } }),
  });

  let constructions = 0;
  class FakeMediaRecorder extends Target {
    static isTypeSupported(t: string) {
      return t === "audio/webm;codecs=opus";
    }
    state: "inactive" | "recording" | "paused" = "inactive";
    startArgs: unknown[] = [];
    stopCalls = 0;
    ondataavailable: Listener | null = null;
    onstop: Listener | null = null;
    onerror: Listener | null = null;
    onpause: Listener | null = null;
    constructor() {
      super();
      constructions += 1;
      if (opts.throwOnConstruct === constructions) throw new Error("fake MediaRecorder construction failed");
      env.recorders.push(this);
    }
    start(timeslice?: number) {
      this.startArgs.push(timeslice);
      this.state = "recording";
    }
    stop() {
      this.stopCalls += 1;
      if (this.state === "inactive") return;
      if (env.stopMode === "throw") throw new Error("InvalidStateError");
      this.state = "inactive";
      if (env.stopMode === "never") return;
      if (env.stopMode === "now") this.deliver();
      else setTimeout(() => this.deliver(), env.stopMode);
    }
    emit(text: string) {
      this.dispatch("dataavailable", { data: new Blob([text]) });
    }
    deliver() {
      this.emit(env.tail);
      this.dispatch("stop");
    }
  }
  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST" && url === "/api/recordings") return later(() => json(201, { id: "rec1" }));
      const m = /^\/api\/recordings\/rec1\/segments\/(\d+)$/.exec(url);
      if (method === "PUT" && m) {
        env.puts.push({ seq: Number(m[1]), body: init?.body as Blob });
        return env.put();
      }
      // Every GET is answered signed_out: the tests use one to probe the hold.
      if (method === "GET") return signedOut();
      env.unexpected.push(`${method} ${url}`);
      return json(500, { error: "unexpected" });
    }),
  );

  env.api = (await import("@/lib/api")) as unknown as ApiModule;
  const { SegmentedRecorder } = (await import("@/lib/voice/recorder")) as unknown as RecorderModule;
  env.winAtImport = env.win.all();
  env.rec = new SegmentedRecorder({
    sessionId: "s1",
    segmentMs: opts.segmentMs ?? 600_000,
    onChange: (s) => env.snaps.push(s),
  });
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

/** Starts, without advancing any timer. */
async function begin(env: Env) {
  void env.rec.start().catch(() => {});
  await flush();
  await flush();
  expect(env.recorders.length, "precondition: one MediaRecorder").toBe(1);
  expect(env.last().phase, "precondition: recording").toBe("recording");
}

async function chunk(env: Env, text: string) {
  env.current().emit(text);
  await flush();
}

/** `seconds` of recording with one chunk a second; returns the chunks' bytes joined. */
async function talk(env: Env, seconds: number): Promise<string> {
  let sent = "";
  for (let i = 0; i < seconds; i++) {
    await advance(1000, 1000);
    await chunk(env, ".");
    sent += ".";
  }
  return sent;
}

/** Moves the clock without running any timer. */
const jump = (ms: number) => vi.setSystemTime(Date.now() + ms);

const bodies = (env: Env) => Promise.all(env.puts.map(async (p) => [p.seq, await p.body.text()]));

const sawInterrupted = (env: Env) => env.snaps.some((s) => s.phase === "interrupted");

/**
 * "Interrupted": phase `interrupted`, `capturing` false, the track stopped, no
 * second MediaRecorder or getUserMedia after 60 s, and the chunks uploaded
 * once, joined, under seq 0 (or nothing, when `body` is "").
 */
async function expectInterrupted(env: Env, body: string) {
  expect(env.last().phase, "phase").toBe("interrupted");
  expect(env.last().capturing, "capturing").toBe(false);
  expect(env.track.stop, "track.stop").toHaveBeenCalled();
  await advance(60_000, 1000);
  expect(env.recorders.length, "MediaRecorders built after 60 s").toBe(1);
  expect(env.getUserMedia, "getUserMedia calls after 60 s").toHaveBeenCalledTimes(1);
  expect(env.last().phase, "phase after 60 s").toBe("interrupted");
  expect(await bodies(env), "segment PUTs [seq, body]").toEqual(body ? [[0, body]] : []);
  expect(env.unexpected).toEqual([]);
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

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

const LONG = 60_000;

describe("#279 SegmentedRecorder interrupted", () => {
  it("T1: capturing is false until data arrives, stays true across a rotation; start gets 1000", async () => {
    const env = await setup();
    await begin(env);
    expect(env.last().capturing, "capturing with no data").toBe(false);
    await chunk(env, "a");
    expect(env.last().capturing, "capturing after the first chunk").toBe(true);
    const mark = env.snaps.length;
    await talk(env, 602);
    expect(env.recorders.length, "precondition: the segment rotated").toBe(2);
    expect(
      env.snaps.slice(mark).map((s) => s.capturing).filter((c) => c !== true),
      "snapshots after the first chunk with capturing not true",
    ).toEqual([]);
    expect(env.last().capturing, "capturing after the rotation").toBe(true);
    expect(env.recorders.map((r) => r.startArgs), "the argument of each start()").toEqual([[1000], [1000]]);
    env.rec.destroy();
  }, LONG);

  it("T2: the track ends after two chunks: interrupted", async () => {
    const env = await setup({ tail: "z" });
    await begin(env);
    await chunk(env, "a");
    await chunk(env, "b");
    env.track.end();
    await flush();
    await expectInterrupted(env, "abz");
  }, LONG);

  it.each<[string, (env: Env) => void]>([
    ["a recorder error", (env) => env.current().dispatch("error", { error: new Error("boom") })],
    [
      "a stop nobody asked for",
      (env) => {
        env.current().state = "inactive";
        env.current().deliver();
      },
    ],
    [
      "a recorder pause",
      (env) => {
        env.current().state = "paused";
        env.current().dispatch("pause");
      },
    ],
    [
      "ended, then the recorder's own stop",
      (env) => {
        env.current().state = "inactive";
        env.track.end();
        env.current().deliver();
      },
    ],
    [
      "the recorder's own stop, then ended",
      (env) => {
        env.current().state = "inactive";
        env.current().deliver();
        env.track.end();
      },
    ],
  ])("T3: %s: interrupted", async (_name, happen) => {
    const env = await setup({ tail: "z" });
    await begin(env);
    await chunk(env, "a");
    await chunk(env, "b");
    happen(env);
    await flush();
    await expectInterrupted(env, "abz");
  }, LONG);

  it.each<StopMode>(["never", "throw"])(
    "T4a: interrupted and stop() answers %s: the held chunks are uploaded within 2.5 s, a late onstop adds nothing",
    async (stopMode) => {
      const env = await setup({ stopMode });
      await begin(env);
      await chunk(env, "a");
      await chunk(env, "b");
      env.track.end();
      await flush();
      expect(env.last().phase, "phase").toBe("interrupted");
      await advance(2500);
      expect(await bodies(env), "segment PUTs within 2.5 s").toEqual([[0, "ab"]]);
      env.current().deliver();
      await flush();
      await expectInterrupted(env, "ab");
    },
    LONG,
  );

  it.each<StopMode>(["never", "throw"])(
    "T4b: interrupted with no chunks and stop() answers %s: no PUT, and a later signed_out redirects",
    async (stopMode) => {
      const env = await setup({ stopMode });
      await begin(env);
      env.track.end();
      await flush();
      expect(env.last().phase, "phase").toBe("interrupted");
      await advance(2500);
      expect(env.puts.length, "segment PUTs").toBe(0);
      await expectRedirectsNow(env);
      await expectInterrupted(env, "");
    },
    LONG,
  );

  it("T4c: the recorder is already inactive when ended fires: the one blob includes the last chunk", async () => {
    const env = await setup({ tail: "z" });
    await begin(env);
    await chunk(env, "a");
    const recorder = env.current();
    recorder.state = "inactive";
    env.track.end();
    setTimeout(() => recorder.deliver(), 50);
    await flush();
    expect(env.last().phase, "phase").toBe("interrupted");
    await advance(100);
    expect(await bodies(env), "segment PUTs").toEqual([[0, "az"]]);
    await expectInterrupted(env, "az");
  }, LONG);

  it.each(["stop", "destroy"] as const)(
    "T4d: %s() with an onstop that never comes: uploaded within 2.5 s and nothing stays held",
    async (how) => {
      const env = await setup({ stopMode: "never" });
      await begin(env);
      await chunk(env, "a");
      await chunk(env, "b");
      env.rec[how]();
      await advance(2500);
      expect(env.puts.length, "PUT count within 2.5 s").toBe(1);
      expect(await bodies(env), "segment PUTs").toEqual([[0, "ab"]]);
      expect(env.win.count("beforeunload"), "beforeunload handlers").toBe(0);
      await expectRedirectsNow(env);
      if (how === "stop") expect(env.last().phase, "phase after stop()").toBe("stopped");
    },
    LONG,
  );

  it("T4e: a rotation stop that never answers: interrupted by 5.5 s", async () => {
    const env = await setup({ segmentMs: 3000, stopMode: "never" });
    await begin(env);
    await chunk(env, "a");
    await advance(1000);
    await chunk(env, "b");
    await advance(1000);
    await chunk(env, "c");
    await advance(3500);
    await expectInterrupted(env, "abc");
  }, LONG);

  it("T5: a mute under 2 s is a blip: capturing goes false and comes back, with no interruption", async () => {
    const env = await setup();
    await begin(env);
    await chunk(env, "a");
    env.track.mute();
    await flush();
    expect(env.last().capturing, "capturing while muted").toBe(false);
    await advance(1000);
    env.track.unmute();
    await flush();
    expect(env.last().capturing, "capturing after unmute at 1 s").toBe(true);
    await talk(env, 30);
    expect(env.last().phase, "phase 30 s later").toBe("recording");
    expect(sawInterrupted(env), "a snapshot was interrupted").toBe(false);
    env.rec.destroy();
  }, LONG);

  it("T5: a mute that stays: interrupted by 3.5 s", async () => {
    const env = await setup();
    await begin(env);
    await chunk(env, "a");
    env.track.mute();
    await flush();
    expect(env.last().capturing, "capturing while muted").toBe(false);
    await advance(1000);
    await chunk(env, "b");
    await advance(2500);
    await expectInterrupted(env, "ab");
  }, LONG);

  it("T5: mute, the clock jumps 60 s, unmute before any timer: interrupted", async () => {
    const env = await setup();
    await begin(env);
    await chunk(env, "a");
    env.track.mute();
    await flush();
    expect(env.last().capturing, "capturing while muted").toBe(false);
    jump(60_000);
    env.track.unmute();
    await flush();
    await expectInterrupted(env, "a");
  }, LONG);

  it("T6: data stops: still recording at 7 s, interrupted by 10 s", async () => {
    const env = await setup();
    await begin(env);
    await chunk(env, "a");
    await advance(7000);
    expect(env.last().phase, "phase at 7 s").toBe("recording");
    await advance(3000);
    await expectInterrupted(env, "a");
  }, LONG);

  it("T6: no data ever: interrupted, and no PUT", async () => {
    const env = await setup();
    await begin(env);
    await advance(10_000);
    await expectInterrupted(env, "");
  }, LONG);

  it("T6: the recorder turns paused with no event: interrupted within 1.5 s", async () => {
    const env = await setup();
    await begin(env);
    await chunk(env, "a");
    env.current().state = "paused";
    await advance(1500);
    await expectInterrupted(env, "a");
  }, LONG);

  it.each<[string, string, (env: Env) => void, string]>([
    ["T7a", "visibilitychange to visible", (env) => env.doc.dispatch("visibilitychange"), "a"],
    ["T7b", "pageshow", (env) => env.win.dispatch("pageshow", { persisted: false }), "a"],
    ["T7c", "a data event", (env) => env.current().emit("b"), "ab"],
  ])("%s: the clock jumped 60 s, then %s: interrupted at once", async (_id, _name, happen, body) => {
    const env = await setup();
    await begin(env);
    await chunk(env, "a");
    jump(60_000);
    happen(env);
    await flush();
    await expectInterrupted(env, body);
  }, LONG);

  it("T7d: the rotation timer is due after a freeze: interrupted before a new segment", async () => {
    const env = await setup({ segmentMs: 500, stopMode: "never" });
    await begin(env);
    await chunk(env, "a");
    jump(60_000);
    await vi.advanceTimersByTimeAsync(500);
    await flush();
    expect(env.last().phase, "phase at the rotation timer").toBe("interrupted");
    expect(env.recorders.length, "MediaRecorders built").toBe(1);
    await expectInterrupted(env, "a");
  }, LONG);

  it("T8 (control): a hidden page that keeps getting data stays recording", async () => {
    const env = await setup();
    await begin(env);
    env.doc.visibilityState = "hidden";
    env.doc.dispatch("visibilitychange");
    await flush();
    for (let i = 0; i < 60; i++) {
      jump(1000);
      await chunk(env, ".");
    }
    await advance(1000, 1000);
    expect(env.last().phase, "phase").toBe("recording");
    expect(env.current().stopCalls, "recorder.stop calls").toBe(0);
    expect(sawInterrupted(env), "a snapshot was interrupted").toBe(false);
    env.rec.destroy();
  }, LONG);

  it("T9 (control): rotation and stop() never interrupt; stop() ends in stopped", async () => {
    const env = await setup({ stopMode: 50 });
    await begin(env);
    await talk(env, 602);
    expect(env.recorders.length, "precondition: the segment rotated").toBe(2);
    env.rec.stop();
    await advance(5000);
    expect(env.last().phase, "phase after stop()").toBe("stopped");
    expect(sawInterrupted(env), "a snapshot was interrupted").toBe(false);
  }, LONG);

  it("T9 (control): destroy() never interrupts", async () => {
    const env = await setup({ stopMode: 50 });
    await begin(env);
    await talk(env, 3);
    env.rec.destroy();
    await advance(20_000, 500);
    expect(env.puts.length, "precondition: the open segment was flushed").toBe(1);
    expect(sawInterrupted(env), "a snapshot was interrupted").toBe(false);
  }, LONG);

  it("T10: interrupted with PUTs failing: the hold is kept until they succeed, then one redirect", async () => {
    const env = await setup({ put: () => serverError() });
    await begin(env);
    await chunk(env, "a");
    env.track.end();
    await flush();
    expect(env.last().phase, "phase").toBe("interrupted");
    await advance(3000);
    const held = await probe(env);
    expect(env.assign, "window.location.assign calls while queued").not.toHaveBeenCalled();
    expect(held.settled, "the signed_out call settled").toBe(true);
    expect(held.error).toBeInstanceOf(env.api.ApiError);

    env.put = () => ok();
    await advance(60_000, 1000);
    expect(env.last().pendingUpload, "everything uploaded").toBe(0);
    expect(env.last().phase, "phase after the drain").toBe("interrupted");
    await expectRedirectsNow(env);
  }, LONG);

  /** Starts, checks no lock was asked for, then sends the first chunk. */
  async function recordingWithLock(env: Env) {
    await begin(env);
    expect(env.wakeRequest, "wake lock requests before data").toHaveBeenCalledTimes(0);
    await chunk(env, "a");
    expect(env.wakeRequest, "wake lock requests after data").toHaveBeenCalledTimes(1);
    expect(env.wakeRequest).toHaveBeenCalledWith("screen");
  }

  it.each<[string, (env: Env) => void]>([
    ["stop()", (env) => env.rec.stop()],
    ["an interruption", (env) => env.track.end()],
    ["destroy()", (env) => env.rec.destroy()],
  ])("T11: the wake lock is released on %s", async (_name, end) => {
    const env = await setup();
    await recordingWithLock(env);
    await talk(env, 3);
    expect(env.wakeRequest, "still one request after more data").toHaveBeenCalledTimes(1);
    expect(env.locks[0].release, "release before the end").not.toHaveBeenCalled();
    end(env);
    await flush();
    expect(env.locks[0].release, "release").toHaveBeenCalled();
  }, LONG);

  it("T11: the wake lock is released when the next MediaRecorder cannot be built", async () => {
    const env = await setup({ segmentMs: 1000, throwOnConstruct: 2 });
    await recordingWithLock(env);
    await advance(1500);
    expect(env.last().phase, "precondition: the rotation failed").toBe("error");
    expect(env.locks[0].release, "release").toHaveBeenCalled();
  }, LONG);

  it("T11: the wake lock is requested again after hidden then visible", async () => {
    const env = await setup();
    await recordingWithLock(env);
    env.doc.visibilityState = "hidden";
    env.locks[0].drop();
    env.doc.dispatch("visibilitychange");
    await flush();
    env.doc.visibilityState = "visible";
    env.doc.dispatch("visibilitychange");
    await flush();
    expect(env.wakeRequest, "wake lock requests once visible again").toHaveBeenCalledTimes(2);
    env.rec.destroy();
  }, LONG);

  it("T11: a wake lock that arrives after stop() is released at once", async () => {
    const env = await setup();
    const sentinel = new Sentinel();
    let grant!: () => void;
    env.wakeRequest.mockImplementation(() => new Promise<Sentinel>((resolve) => (grant = () => resolve(sentinel))));
    await recordingWithLock(env);
    env.rec.stop();
    await flush();
    grant();
    await flush();
    expect(sentinel.release, "release").toHaveBeenCalled();
  }, LONG);

  it.each(["absent", "rejects"] as const)(
    "T12 (negative): wakeLock %s: recording goes on with no error, and a stop works",
    async (wakeLock) => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      try {
        const env = await setup({ wakeLock });
        await begin(env);
        await chunk(env, "a");
        await talk(env, 3);
        expect(env.last().phase, "phase").toBe("recording");
        expect(env.last().error, "error").toBeNull();
        env.rec.stop();
        await advance(100);
        expect(env.last().phase, "phase after stop()").toBe("stopped");
        expect(await bodies(env), "segment PUTs").toEqual([[0, "a..."]]);
        expect(unhandled, "unhandled rejections").toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    },
    LONG,
  );

  it.each<[string, (env: Env) => void]>([
    ["stop()", (env) => env.rec.stop()],
    ["an interruption", (env) => env.track.end()],
    ["destroy()", (env) => env.rec.destroy()],
  ])("T13: a visibilitychange listener while recording; after %s no timer or listener is left", async (_name, end) => {
    const env = await setup();
    await begin(env);
    await chunk(env, "a");
    expect(env.doc.count("visibilitychange"), "visibilitychange listeners while recording").toBeGreaterThan(0);
    end(env);
    await advance(100);
    expect(env.puts.length, "precondition: the queue was uploaded").toBe(1);
    expect(vi.getTimerCount(), "timers left").toBe(0);
    expect(env.doc.all(), "document listeners left").toEqual([]);
    expect(env.win.all(), "window listeners left").toEqual(env.winAtImport);
  }, LONG);

  it("T14 (control): a slow getUserMedia and POST are no gap: recording, never interrupted", async () => {
    const env = await setup({ slowStartMs: 30_000 });
    void env.rec.start().catch(() => {});
    await advance(60_000, 1000);
    expect(env.recorders.length, "precondition: one MediaRecorder").toBe(1);
    await chunk(env, ".");
    await talk(env, 20);
    expect(env.last().phase, "phase").toBe("recording");
    expect(sawInterrupted(env), "a snapshot was interrupted").toBe(false);
    env.rec.destroy();
  }, LONG);
});
