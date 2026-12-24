import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  SERVER_START_MS,
  createTestDb,
  makeDataDir,
  request,
  signIn,
  startServer,
  type Server,
  type TestDb,
} from "./pg/harness.mjs";

// #264: a segment's audio file is deleted as soon as its text is stored in the
// database, and never earlier. Spec: .orchestrator/spec-264.md (T1-T14).
//
// Red on main by design until 264a: T1-T7, T10, T11, T12 (T4, T10 and T12 only
// at their final step). Green on main: T8, T9, T13, T14 (guards).
//
// Everything goes through `next start` (tests/pg/harness.mjs). The server is
// pinned to the OpenAI provider, pointed at a local stub, with a fake ffmpeg
// written into a temp dir at run time: it reports silence for a file that
// starts with "SILENT" and fails for everything else (so analyseAudio returns
// null and the audio goes to the stub).

const AUDIO = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4, 5, 6, 7, 8]);
const SILENT_AUDIO = new Uint8Array([0x53, 0x49, 0x4c, 0x45, 0x4e, 0x54, 1, 2, 3, 4, 5, 6]); // "SILENT" + 6 bytes

/** Markers: Arabic words inside a normal Arabic sentence, so the quality filter keeps the text. */
const SENTENCE = "المريض يشكو من ألم في أسفل الظهر منذ أسبوعين ويزداد عند الجلوس الطويل";
const NAME_MARKER = "ياسمين";
const PATIENT_NAME = `مريض ${NAME_MARKER}`;
const markerText = (marker: string) => `${marker} ${SENTENCE}`;
const MARK = {
  t1a: "زعفران",
  t1b: "كمون",
  t3: "قرنفل", // T3 only: repeated alone on purpose
  t4: "هيل",
  t5: "ريحان",
  t6: "نعناع",
  t7: "بابونج",
  t7b: "زنجبيل",
  t8: "قرفة",
  t9: "كزبرة",
  t10: "يانسون",
  t11: "حلبة",
  r1: "شمر",
  r2: "كراوية",
};
const TRANSCRIPT_MARKERS = Object.values(MARK);

// ---------- stub ----------

type Reply = { status: number; body: string };
const ok = (text: string): Reply => ({ status: 200, body: JSON.stringify({ text }) });
const err = (status: number, body: unknown): Reply => ({ status, body: JSON.stringify(body) });

type Stub = Awaited<ReturnType<typeof startStub>>;

/**
 * OpenAI-compatible stand-in. Replies come from a queue, then from the default.
 * In hold mode a request is answered only when the test calls `release`.
 * `hits` counts requests as they arrive and is never reset except by `resetHits`.
 */
function startStub() {
  let hits = 0;
  let queue: Reply[] = [];
  let dflt: Reply = err(500, { error: { message: "no reply set" } });
  let hold = false;
  let held: http.ServerResponse[] = [];
  const sockets = new Set<Socket>();
  const next = () => queue.shift() ?? dflt;
  const send = (res: http.ServerResponse, r: Reply) => {
    res.writeHead(r.status, { "content-type": "application/json" });
    res.end(r.body);
  };
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      hits += 1;
      if (hold) held.push(res);
      else send(res, next());
    });
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  return new Promise<{
    url: string;
    hits: () => number;
    resetHits: () => void;
    setDefault: (r: Reply) => void;
    enqueue: (...r: Reply[]) => void;
    setHold: (on: boolean) => void;
    heldCount: () => number;
    release: () => void;
    dropHeld: () => void;
    reset: () => void;
    close: () => Promise<void>;
  }>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        hits: () => hits,
        resetHits: () => {
          hits = 0;
        },
        setDefault: (r) => {
          dflt = r;
        },
        enqueue: (...r) => {
          queue.push(...r);
        },
        setHold: (on) => {
          hold = on;
        },
        heldCount: () => held.length,
        release: () => {
          const now = held;
          held = [];
          for (const res of now) send(res, next());
        },
        dropHeld: () => {
          const now = held;
          held = [];
          for (const res of now) res.socket?.destroy();
        },
        // Between tests: no queued replies, no hold, no held requests.
        reset: () => {
          queue = [];
          hold = false;
          dflt = err(500, { error: { message: "no reply set" } });
          const now = held;
          held = [];
          for (const res of now) res.socket?.destroy();
        },
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

// ---------- fake ffmpeg ----------

/** Written at run time into a temp dir (mode 0755); prints 2 s of zero samples for SILENT files, else exits 1. */
function writeFakeFfmpeg(dir: string): string {
  const file = path.join(dir, "ffmpeg");
  writeFileSync(
    file,
    [
      "#!/bin/sh",
      'f=""',
      'while [ $# -gt 0 ]; do',
      '  if [ "$1" = "-i" ]; then f="$2"; fi',
      "  shift",
      "done",
      'if [ -n "$f" ] && [ "$(head -c 6 "$f" 2>/dev/null)" = "SILENT" ]; then',
      "  head -c 64000 /dev/zero",
      "  exit 0",
      "fi",
      "exit 1",
      "",
    ].join("\n"),
  );
  chmodSync(file, 0o755);
  return file;
}

// ---------- shared plumbing ----------

type SignedServer = Server & { cookie: string };
type Segment = { seq: number; status: string; text: string; error: string; provider: string; note: string };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls `fn` until it returns a truthy value or `ms` passes; returns the last value. */
async function until<T>(fn: () => T | Promise<T>, ms: number, stepMs = 50): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > deadline) return v;
    await sleep(stepMs);
  }
}

const F = (dataDir: string, rid: string, seq: number) => path.join(dataDir, "recordings", rid, `${seq}.webm`);

/** True once the path is gone; polls, because the worker deletes just after the row reads `done`. */
const goneWithin = (p: string, ms: number) => until(() => !existsSync(p), ms);

async function newRecording(server: SignedServer): Promise<string> {
  const created = await request(server.base, "POST", "/api/patients", {
    cookie: server.cookie,
    body: { name: PATIENT_NAME, caseKey: "back" },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const session = await request(server.base, "POST", "/api/sessions", {
    cookie: server.cookie,
    body: { patientId: created.body.patient.id },
  });
  expect(session.status, JSON.stringify(session.body)).toBe(201);
  const sessionId: string = session.body.session.id;
  const consent = await request(server.base, "POST", `/api/sessions/${sessionId}/consent`, { cookie: server.cookie });
  expect(consent.status, JSON.stringify(consent.body)).toBe(200);
  const recording = await request(server.base, "POST", "/api/recordings", {
    cookie: server.cookie,
    body: { sessionId, mime: "audio/webm;codecs=opus" },
  });
  expect(recording.status, JSON.stringify(recording.body)).toBe(201);
  return recording.body.id;
}

async function put(server: SignedServer, rid: string, seq: number, raw: Uint8Array = AUDIO) {
  return request(server.base, "PUT", `/api/recordings/${rid}/segments/${seq}`, { cookie: server.cookie, raw });
}

async function upload(server: SignedServer, rid: string, seq: number, raw: Uint8Array = AUDIO) {
  const res = await put(server, rid, seq, raw);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

async function segment(server: SignedServer, rid: string, seq: number): Promise<Segment | undefined> {
  const res = await request(server.base, "GET", `/api/recordings/${rid}`, { cookie: server.cookie });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body.segments as Segment[]).find((s) => s.seq === seq);
}

async function waitFor(server: SignedServer, rid: string, seq: number, statuses: string[], timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const s = await segment(server, rid, seq);
    if (s && statuses.includes(s.status)) return s;
    if (Date.now() > deadline) {
      throw new Error(`segment ${seq} of ${rid} never reached ${statuses.join("/")}: ${JSON.stringify(s)}`);
    }
    await sleep(100);
  }
}

const ROW_SQL = `SELECT status, text, provider, note, error, bytes, "createdAt", "updatedAt" FROM segments WHERE "recordingId" = $1 AND seq = $2`;

/** Polls the server log for `expected` (the pipe lags the HTTP answer), then returns the log. */
async function logAfter(server: Server, expected: RegExp | null, ms = 3000): Promise<string> {
  await until(() => (expected ? expected.test(server.log()) : false), ms, 100);
  return server.log();
}

/** Log lines carrying a transcript or name marker, the data dir, or `recordings/<rid>/1`. */
function leaks(log: string, o: { markers: string[]; dataDir: string; rids: string[] }): string[] {
  return log.split("\n").filter((line) => {
    if (o.markers.some((m) => line.includes(m))) return true;
    if (line.includes(o.dataDir)) return true;
    return o.rids.some((rid) => line.includes(`recordings/${rid}/1`));
  });
}

const cleanups: (() => unknown)[] = [];
afterAll(async () => {
  for (const c of cleanups.reverse()) {
    try {
      await c();
    } catch {
      // Keep cleaning up; the tests report their own failures.
    }
  }
}, 60_000);

function serverEnv(dbUrl: string, stubUrl: string, ffmpeg: string) {
  return {
    DATABASE_URL: dbUrl,
    MADA_STT: "openai",
    OPENAI_API_KEY: "test-key-not-real",
    OPENAI_BASE_URL: stubUrl,
    FFMPEG_PATH: ffmpeg,
  };
}

// ---------- T1-T11 and T14: one server, one stub ----------

let db: TestDb;
let dataDir: string;
let server: SignedServer;
let stub: Stub;
/** Recording ids used by T1-T11, for T14's path check. */
const usedRids: string[] = [];

beforeAll(async () => {
  stub = await startStub();
  cleanups.push(stub.close);
  db = await createTestDb();
  cleanups.push(db.drop);
  dataDir = makeDataDir();
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const tmp = mkdtempSync(path.join(tmpdir(), "mada-ffmpeg-"));
  cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
  const ffmpeg = writeFakeFfmpeg(tmp);
  const started = await startServer({ dataDir, env: serverEnv(db.url, stub.url, ffmpeg) });
  cleanups.push(started.stop);
  const { cookie } = await signIn(started.base, db, { clinicId: "c1" });
  server = { ...started, cookie };

  // Run the queue's once-per-process recovery now, with nothing pending.
  const warm = await request(server.base, "GET", `/api/recordings/${await newRecording(server)}`, { cookie });
  expect(warm.status, JSON.stringify(warm.body)).toBe(200);
}, SERVER_START_MS + 60_000);

beforeEach(async () => {
  // Isolation: on main, T5 and T6 leave a re-run job behind (the behaviour they
  // prove red). Let any such job finish against a friendly stub before the next
  // test starts, so it can't take that test's queued replies or hits.
  stub.reset();
  stub.setDefault(ok(markerText(MARK.t1a)));
  await until(
    async () =>
      (await db.query(`SELECT 1 FROM segments WHERE status IN ('uploaded','transcribing')`)).length === 0,
    30_000,
    250,
  );
  stub.reset();
});

/** A new recording tracked for T14. */
async function rec(): Promise<string> {
  const rid = await newRecording(server);
  usedRids.push(rid);
  return rid;
}

/** Recording with seq 1 uploaded and transcribed to `done` with `marker`. Returns the rid. */
async function doneRecording(marker: string): Promise<string> {
  stub.setDefault(ok(markerText(marker)));
  const rid = await rec();
  await upload(server, rid, 1);
  const seg = await waitFor(server, rid, 1, ["done", "failed"]);
  expect(seg.status, JSON.stringify(seg)).toBe("done");
  return rid;
}

const T = 60_000;

describe("#264 segment audio is deleted once its text is stored", () => {
  // T1. Red on main: the files still exist.
  it(
    "T1: a transcribed piece's file is deleted; text, row and directory stay",
    async () => {
      const hits0 = stub.hits();
      stub.enqueue(ok(markerText(MARK.t1a)), ok(markerText(MARK.t1b)));
      const rid = await rec();
      await upload(server, rid, 1);
      const s1 = await waitFor(server, rid, 1, ["done", "failed"]);
      await upload(server, rid, 2);
      const s2 = await waitFor(server, rid, 2, ["done", "failed"]);

      expect(s1, JSON.stringify(s1)).toMatchObject({ status: "done", text: markerText(MARK.t1a), provider: "OpenAI" });
      expect(s2, JSON.stringify(s2)).toMatchObject({ status: "done", text: markerText(MARK.t1b), provider: "OpenAI" });
      const row1 = (await db.query(ROW_SQL, [rid, 1]))[0];
      const row2 = (await db.query(ROW_SQL, [rid, 2]))[0];
      expect(row1).toMatchObject({ status: "done", text: markerText(MARK.t1a), provider: "OpenAI", bytes: AUDIO.length });
      expect(row2).toMatchObject({ status: "done", text: markerText(MARK.t1b), provider: "OpenAI", bytes: AUDIO.length });

      expect(await goneWithin(F(dataDir, rid, 1), 5000), "recordings/<rid>/1.webm still exists").toBe(true);
      expect(await goneWithin(F(dataDir, rid, 2), 5000), "recordings/<rid>/2.webm still exists").toBe(true);
      expect(existsSync(path.join(dataDir, "recordings", rid)), "the recording directory was removed").toBe(true);

      await sleep(500);
      const again = (await db.query(ROW_SQL, [rid, 1]))[0];
      expect(again.bytes).toBe(row1.bytes);
      expect(again.createdAt).toBe(row1.createdAt);
      expect(stub.hits() - hits0).toBe(2);
    },
    T,
  );

  // T2. Red on main: the file exists.
  it(
    "T2: silence is finished and deleted",
    async () => {
      const hits0 = stub.hits();
      const rid = await rec();
      await upload(server, rid, 1, SILENT_AUDIO);
      const seg = await waitFor(server, rid, 1, ["done", "failed"]);
      expect(seg, JSON.stringify(seg)).toMatchObject({ status: "done", note: "silence", text: "" });
      expect(stub.hits() - hits0).toBe(0);
      expect(await goneWithin(F(dataDir, rid, 1), 5000), "silent piece's file still exists").toBe(true);
    },
    T,
  );

  // T3. Red on main: the file exists. The one test whose marker stands alone, repeated.
  it(
    "T3: unusable output is finished and deleted",
    async () => {
      stub.setDefault(ok(Array(30).fill(MARK.t3).join(" ")));
      const rid = await rec();
      await upload(server, rid, 1);
      const seg = await waitFor(server, rid, 1, ["done", "failed"]);
      expect(seg, JSON.stringify(seg)).toMatchObject({ status: "done", note: "degenerate", text: "" });
      expect(await goneWithin(F(dataDir, rid, 1), 5000), "degenerate piece's file still exists").toBe(true);
      const leaked = server
        .log()
        .split("\n")
        .filter((l) => l.includes(MARK.t3));
      expect(leaked, "T3 marker found in the server log").toEqual([]);
    },
    T,
  );

  // T4. A failure keeps its file (green half); red on main only at the last step.
  it(
    "T4: a failed piece keeps its file, and retry works and then deletes",
    async () => {
      stub.setDefault(err(400, { error: { message: "could not decode audio file" } }));
      const rid = await rec();
      await upload(server, rid, 1);
      const failed = await waitFor(server, rid, 1, ["done", "failed"]);
      expect(failed.status, JSON.stringify(failed)).toBe("failed");
      expect(failed.error, "an Arabic error message").toMatch(/\p{Script=Arabic}/u);
      expect(existsSync(F(dataDir, rid, 1)), "a failed piece lost its file").toBe(true);
      await sleep(500);
      expect(existsSync(F(dataDir, rid, 1)), "a failed piece lost its file").toBe(true);

      stub.setDefault(ok(markerText(MARK.t4)));
      const retry = await request(server.base, "POST", `/api/recordings/${rid}/segments/1/retry`, { cookie: server.cookie });
      expect(retry.status, JSON.stringify(retry.body)).toBe(200);
      const seg = await waitFor(server, rid, 1, ["done", "failed"]);
      expect(seg, JSON.stringify(seg)).toMatchObject({ status: "done", text: markerText(MARK.t4) });
      expect(await goneWithin(F(dataDir, rid, 1), 5000), "the file still exists after the retry committed").toBe(true);
    },
    T,
  );

  // T5. Red on main: 200, the row is reset and re-run.
  it(
    "T5: retry on a done piece is refused and changes nothing",
    async () => {
      const rid = await doneRecording(MARK.t5);
      await goneWithin(F(dataDir, rid, 1), 3000);
      const before = (await db.query(ROW_SQL, [rid, 1]))[0];
      const hits0 = stub.hits();

      const retry = await request(server.base, "POST", `/api/recordings/${rid}/segments/1/retry`, { cookie: server.cookie });
      expect(retry.status, JSON.stringify(retry.body)).toBe(409);
      expect(retry.body).toEqual({ error: "already_done" });

      await sleep(1500);
      const after = (await db.query(ROW_SQL, [rid, 1]))[0];
      expect(after).toEqual(before);
      expect(stub.hits()).toBe(hits0);
    },
    T,
  );

  // T6. Red on main: hits +1 and the file exists.
  it(
    "T6: re-upload of a done piece doesn't re-run it and leaves no file",
    async () => {
      const rid = await doneRecording(MARK.t6);
      await goneWithin(F(dataDir, rid, 1), 3000);
      const hits0 = stub.hits();

      const again = await put(server, rid, 1);
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      expect(again.body).toEqual({ ok: true, seq: 1 });

      await sleep(1500);
      expect(stub.hits(), "the done piece was transcribed again").toBe(hits0);
      const row = (await db.query(ROW_SQL, [rid, 1]))[0];
      expect(row).toMatchObject({ status: "done", text: markerText(MARK.t6) });
      expect(existsSync(F(dataDir, rid, 1)), "the re-uploaded file was left behind").toBe(false);
    },
    T,
  );

  // T7. Red on main: no log line.
  it(
    "T7: a failed deletion doesn't affect the session and is left for #265",
    async () => {
      stub.setHold(true);
      stub.setDefault(ok(markerText(MARK.t7)));
      const rid = await rec();
      await upload(server, rid, 1);
      expect(await until(() => stub.heldCount() >= 1, 20_000), "the stub never received the request").toBe(true);

      // The file has been read. Make the unlink fail: a non-empty directory of the same name.
      const f = F(dataDir, rid, 1);
      rmSync(f);
      mkdirSync(f);
      writeFileSync(path.join(f, "child"), "keep");
      stub.setHold(false);
      stub.release();

      const seg = await waitFor(server, rid, 1, ["done", "failed"]);
      expect(seg, JSON.stringify(seg)).toMatchObject({ status: "done", text: markerText(MARK.t7) });

      const line = new RegExp(`^\\[audio\\] could not delete ${rid}/1: [A-Z_]+$`, "m");
      const log = await logAfter(server, line);
      const lines = log.split("\n");
      const hit = lines.filter((l) => line.test(l));
      expect(hit.length, "no `[audio] could not delete <rid>/1: <CODE>` line in the log").toBeGreaterThanOrEqual(1);
      expect(hit.some((l) => l.includes(MARK.t7) || l.includes(NAME_MARKER))).toBe(false);
      expect(lines.filter((l) => l.includes(dataDir)), "a log line carries the data dir").toEqual([]);
      expect(lines.filter((l) => l.includes(`recordings/${rid}/1`)), "a log line carries the file path").toEqual([]);

      // No recursive delete.
      expect(statSync(f).isDirectory()).toBe(true);
      expect(readdirSync(f)).toEqual(["child"]);

      // The queue still works: seq 2 of the same recording.
      stub.setDefault(ok(markerText(MARK.t7b)));
      await upload(server, rid, 2);
      const s2 = await waitFor(server, rid, 2, ["done", "failed"]);
      expect(s2, JSON.stringify(s2)).toMatchObject({ status: "done", text: markerText(MARK.t7b) });
      expect(await goneWithin(F(dataDir, rid, 2), 5000), "seq 2's file still exists").toBe(true);
      expect((await request(server.base, "GET", `/api/recordings/${rid}`, { cookie: server.cookie })).status).toBe(200);
    },
    T,
  );

  // T8. Green on main (guard): an already-missing file is success and silent.
  it(
    "T8: a file already gone (ENOENT) counts as success and logs nothing",
    async () => {
      stub.setHold(true);
      stub.setDefault(ok(markerText(MARK.t8)));
      const rid = await rec();
      await upload(server, rid, 1);
      expect(await until(() => stub.heldCount() >= 1, 20_000), "the stub never received the request").toBe(true);
      rmSync(F(dataDir, rid, 1));
      stub.setHold(false);
      stub.release();

      const seg = await waitFor(server, rid, 1, ["done", "failed"]);
      expect(seg, JSON.stringify(seg)).toMatchObject({ status: "done", text: markerText(MARK.t8) });
      await sleep(1000); // let the log pipe catch up before searching for an absent line
      const lines = server.log().split("\n");
      expect(lines.filter((l) => l.includes(`[audio] could not delete ${rid}/1`))).toEqual([]);
    },
    T,
  );

  // T9. Green on main (guard): a commit that updates no row deletes nothing.
  it(
    "T9: a commit that updates no row deletes nothing",
    async () => {
      stub.setHold(true);
      stub.setDefault(ok(markerText(MARK.t9)));
      const rid = await rec();
      await upload(server, rid, 1);
      expect(await until(() => stub.heldCount() >= 1, 20_000), "the stub never received the request").toBe(true);
      await db.query(`DELETE FROM segments WHERE "recordingId" = $1 AND seq = 1`, [rid]);
      stub.setHold(false);
      stub.release();

      await sleep(2000);
      expect(existsSync(F(dataDir, rid, 1)), "the file was deleted although no row was updated").toBe(true);
      const rows = await db.query(`SELECT 1 FROM segments WHERE "recordingId" = $1 AND seq = 1`, [rid]);
      expect(rows).toEqual([]);
    },
    T,
  );

  // T10. A failing COMMIT deletes nothing (green half); red on main only at the final step.
  it(
    "T10: a COMMIT that fails deletes nothing; after it is fixed, retry deletes",
    async () => {
      stub.setDefault(ok(markerText(MARK.t10)));
      const rid = await rec();
      expect(rid).toMatch(/^[A-Za-z0-9_-]+$/); // interpolated into the trigger below
      let armed = false;
      const dropTrigger = async () => {
        await db.query(`DROP TRIGGER IF EXISTS t264_fail ON segments`);
        await db.query(`DROP FUNCTION IF EXISTS t264_fail()`);
        armed = false;
      };
      try {
        await db.query(
          `CREATE FUNCTION t264_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 't264 forced commit failure'; END $$`,
        );
        await db.query(
          `CREATE CONSTRAINT TRIGGER t264_fail AFTER UPDATE ON segments DEFERRABLE INITIALLY DEFERRED FOR EACH ROW ` +
            `WHEN (NEW.status = 'done' AND NEW."recordingId" = '${rid}') EXECUTE FUNCTION t264_fail()`,
        );
        armed = true;

        await upload(server, rid, 1);
        // The done write fails at COMMIT; one automatic retry (about 4 s) fails the same way.
        const deadline = Date.now() + 40_000;
        let last: Segment | undefined;
        for (;;) {
          expect(existsSync(F(dataDir, rid, 1)), "the file was deleted although the commit failed").toBe(true);
          last = await segment(server, rid, 1);
          if (last?.status === "failed" || last?.status === "done") break;
          if (Date.now() > deadline) throw new Error(`segment never settled: ${JSON.stringify(last)}`);
          await sleep(250);
        }
        expect(last, JSON.stringify(last)).toMatchObject({ status: "failed", text: "" });
        expect(existsSync(F(dataDir, rid, 1)), "the file was deleted although the commit failed").toBe(true);
      } finally {
        await dropTrigger();
      }
      expect(armed).toBe(false);

      const retry = await request(server.base, "POST", `/api/recordings/${rid}/segments/1/retry`, { cookie: server.cookie });
      expect(retry.status, JSON.stringify(retry.body)).toBe(200);
      const seg = await waitFor(server, rid, 1, ["done", "failed"]);
      expect(seg, JSON.stringify(seg)).toMatchObject({ status: "done", text: markerText(MARK.t10) });
      expect(await goneWithin(F(dataDir, rid, 1), 5000), "the file still exists after the retry committed").toBe(true);
    },
    90_000,
  );

  // T11. Red on main: hits = 3 (the stale 4 s job re-ran the finished piece).
  it(
    "T11: a stale 4 s retry job can't undo a finished piece",
    async () => {
      const hits0 = stub.hits();
      stub.enqueue(err(500, { error: { message: "upstream unavailable" } }));
      stub.setDefault(ok(markerText(MARK.t11)));
      const rid = await rec();
      await upload(server, rid, 1);

      // Wait for the transient failure: uploaded, with a non-empty error, timer pending.
      const failedSeg = await until(
        async () => {
          const s = await segment(server, rid, 1);
          return s && s.status === "uploaded" && s.error !== "" ? s : undefined;
        },
        20_000,
        50,
      );
      expect(failedSeg, "the first reply (500) never left the piece uploaded with an error").toBeTruthy();
      const failedAt = Date.now();

      await upload(server, rid, 1); // the recorder's re-send; it runs and finishes
      const seg = await waitFor(server, rid, 1, ["done", "failed"]);
      expect(seg.status, JSON.stringify(seg)).toBe("done");

      await sleep(Math.max(0, failedAt + 6000 - Date.now()));
      const final = await segment(server, rid, 1);
      expect(final, JSON.stringify(final)).toMatchObject({ status: "done", text: markerText(MARK.t11) });
      expect(stub.hits() - hits0, "provider calls: the stale job re-ran the piece").toBe(2);
      expect(await goneWithin(F(dataDir, rid, 1), 5000), "the file still exists").toBe(true);
    },
    T,
  );

  // ---------- T12 / T13 ----------

  // T12. Red on main at the last step (the file still exists).
  it(
    "T12: a server stop before the commit keeps the file; restart transcribes, then deletes",
    async () => {
      const s = await getScenario();
      expect(s.afterStop.row, JSON.stringify(s.afterStop.row)).toMatchObject({ status: "transcribing", text: "" });
      expect(s.afterStop.r1FileExists, "the file was lost when the server stopped before the commit").toBe(true);
      expect(s.final.r1Row, JSON.stringify(s.final.r1Row)).toMatchObject({ status: "done", text: markerText(MARK.r1) });
      expect(s.final.r1FileGone, "R1's file still exists after the recovered run committed").toBe(true);
    },
    SERVER_START_MS * 2 + 120_000,
  );

  // T13. Green on main (guard).
  it(
    "T13: a server stop after the commit (row done, file present) is neither re-run nor touched by restart",
    async () => {
      const s = await getScenario();
      expect(s.final.r1Row.status, "R1 never finished on server B").toBe("done");
      expect(s.final.r2Row, JSON.stringify(s.final.r2Row)).toMatchObject({
        status: "done",
        text: markerText(MARK.r2),
        updatedAt: s.r2Before.updatedAt,
      });
      expect(s.final.hitDelta, "provider calls on server B: only R1's re-run is expected").toBe(1);
      expect(s.final.r2FileExists, "recovery removed a done piece's file").toBe(true);
    },
    SERVER_START_MS * 2 + 120_000,
  );

  // T14. Green on main (guard).
  it(
    "T14: no patient or transcript text, and no path, in the logs",
    async () => {
      const s = await getScenario();
      const markers = [...TRANSCRIPT_MARKERS, NAME_MARKER];

      // Self-check: the search can fail.
      const rid = usedRids[0] ?? "rid-x";
      const planted = (line: string, o: { dataDir: string; rids: string[] }) => leaks(line, { markers, ...o });
      expect(planted(`x ${MARK.t1a} y`, { dataDir, rids: [rid] })).toHaveLength(1);
      expect(planted(`x ${NAME_MARKER} y`, { dataDir, rids: [rid] })).toHaveLength(1);
      expect(planted(`x ${dataDir}/recordings y`, { dataDir, rids: [rid] })).toHaveLength(1);
      expect(planted(`x recordings/${rid}/1 y`, { dataDir, rids: [rid] })).toHaveLength(1);
      expect(planted(`[audio] could not delete ${rid}/1: EISDIR`, { dataDir, rids: [rid] })).toEqual([]);

      // The markers exist where they belong, so an empty log search means something.
      const texts = (await db.query(`SELECT text FROM segments`)).map((r) => r.text as string);
      for (const m of [MARK.t1a, MARK.t1b, MARK.t4, MARK.t7, MARK.t11]) {
        expect(
          texts.some((t) => t.includes(m)),
          `marker ${m} is not in segments.text`,
        ).toBe(true);
      }
      const names = (await db.query(`SELECT name FROM patients`)).map((r) => r.name as string);
      expect(names.some((n) => n.includes(NAME_MARKER)), "name marker is not in patients.name").toBe(true);

      await sleep(500); // let the pipes drain
      const logs: [string, string, string, string[]][] = [
        ["T1-T11 server", server.log(), dataDir, usedRids],
        ["server A", s.logA, s.dataDir, s.rids],
        ["server B", s.logB, s.dataDir, s.rids],
      ];
      for (const [name, log, dir, rids] of logs) {
        expect(leaks(log, { markers, dataDir: dir, rids }), `${name} log leaks text, a name or a path`).toEqual([]);
      }
    },
    SERVER_START_MS * 2 + 120_000,
  );
});

// ---------- T12 / T13 scenario: server A is stopped mid-transcription, server B takes over ----------

type Row = { status: string; text: string; updatedAt: string; [column: string]: unknown };
type Scenario = {
  dataDir: string;
  rids: string[];
  logA: string;
  logB: string;
  r2Before: Row;
  afterStop: { row: Row; r1FileExists: boolean };
  final: { r1Row: Row; r1FileGone: boolean; hitDelta: number; r2Row: Row; r2FileExists: boolean };
};

let scenarioRun: Promise<Scenario> | undefined;
const getScenario = () => (scenarioRun ??= runScenario());

async function runScenario(): Promise<Scenario> {
  const sstub = await startStub();
  cleanups.push(sstub.close);
  const sdb = await createTestDb();
  cleanups.push(sdb.drop);
  const dir = makeDataDir();
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const tmp = mkdtempSync(path.join(tmpdir(), "mada-ffmpeg-"));
  cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
  const env = serverEnv(sdb.url, sstub.url, writeFakeFfmpeg(tmp));

  // 1. Server A, stub in normal mode. Warm recovery with a GET.
  const a = await startServer({ dataDir: dir, env });
  cleanups.push(a.stop);
  const { cookie } = await signIn(a.base, sdb, { clinicId: "c1" });
  const sa: SignedServer = { ...a, cookie };
  sstub.setDefault(ok(markerText(MARK.r2)));
  const r2 = await newRecording(sa);
  const r1 = await newRecording(sa);
  const warm = await request(sa.base, "GET", `/api/recordings/${r2}`, { cookie });
  expect(warm.status, JSON.stringify(warm.body)).toBe(200);

  // 2. R2 seq 1 to done; then re-create its file (the state of a kill between COMMIT and unlink).
  await upload(sa, r2, 1);
  const r2Seg = await waitFor(sa, r2, 1, ["done", "failed"]);
  expect(r2Seg.status, JSON.stringify(r2Seg)).toBe("done");
  await goneWithin(F(dir, r2, 1), 3000);
  mkdirSync(path.dirname(F(dir, r2, 1)), { recursive: true });
  writeFileSync(F(dir, r2, 1), AUDIO);
  const r2Before = (await sdb.query(ROW_SQL, [r2, 1]))[0] as Row;

  // 3. Hold mode on, hit count reset.
  sstub.setHold(true);
  sstub.resetHits();
  sstub.setDefault(ok(markerText(MARK.r1)));

  // 4. R1 seq 1: wait for the held request and `transcribing`.
  await upload(sa, r1, 1);
  const arrived = await until(
    async () =>
      sstub.heldCount() >= 1 &&
      (await sdb.query(ROW_SQL, [r1, 1]))[0]?.status === "transcribing",
    20_000,
  );
  if (!arrived) throw new Error("R1 seq 1 never reached the stub in the transcribing state");

  // 5. Stop A; only after it has exited, drop the held connections.
  await a.stop();
  sstub.dropHeld();
  const afterStopRow = (await sdb.query(ROW_SQL, [r1, 1]))[0] as Row;
  const r1FileExists = existsSync(F(dir, r1, 1));

  // Server B on the same DB and data dir; stub out of hold mode.
  sstub.setHold(false);
  sstub.reset();
  sstub.setDefault(ok(markerText(MARK.r1)));
  const b = await startServer({ dataDir: dir, env });
  cleanups.push(b.stop);
  const sb: SignedServer = { ...b, cookie };
  const hitsAtStart = sstub.hits();
  const trigger = await request(sb.base, "GET", `/api/recordings/${r1}`, { cookie });
  expect(trigger.status, JSON.stringify(trigger.body)).toBe(200);
  await waitFor(sb, r1, 1, ["done", "failed"]);
  const r1FileGone = await goneWithin(F(dir, r1, 1), 4000);
  await sleep(1500);

  return {
    dataDir: dir,
    rids: [r1, r2],
    logA: a.log(),
    logB: b.log(),
    r2Before,
    afterStop: { row: afterStopRow, r1FileExists },
    final: {
      r1Row: (await sdb.query(ROW_SQL, [r1, 1]))[0] as Row,
      r1FileGone,
      hitDelta: sstub.hits() - hitsAtStart,
      r2Row: (await sdb.query(ROW_SQL, [r2, 1]))[0] as Row,
      r2FileExists: existsSync(F(dir, r2, 1)),
    },
  };
}
