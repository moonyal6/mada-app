import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  SERVER_START_MS,
  createTestDb,
  makeDataDir,
  request,
  signIn,
  startServer,
  withCleanup,
  type Server,
  type TestDb,
} from "./pg/harness.mjs";

// #265 (PR 265a-0): a retry of a piece whose audio file is gone says so in
// Arabic, and the worker never calls a provider for a missing file. Spec:
// .orchestrator/spec-265-v3.md (T1-T4; T5 is tests/pg-audio-expired-client.test.ts,
// T6 is the tests/audit-inventory.ts edit).
//
// Red on main by design until 265a merges: T1 (the retry answers 200 and the
// row ends with the outage message), T4 (the worker reads the missing file and
// the row ends with the outage message after about 4 s). Green on main:
// T2 and T3 (guards).
//
// T1-T3 share one server. T4 has its own fresh server: the queue's recovery
// runs once per process, and T4 needs `GET /api/recordings/<rid>` to be the
// first request that touches the queue in that process.
//
// Everything goes through `next start` (tests/pg/harness.mjs). The server is
// pinned to the OpenAI provider, pointed at a local stub, with a fake ffmpeg
// written into a temp dir at run time: it fails for every file, so the audio
// goes to the stub.

/** The D2 message, typed once. Diacritics, Arabic comma and the digit are part of it. */
const AUDIO_EXPIRED_MESSAGE =
  "انتهت مدة حفظ الملف الصوتي لهذا المقطع (٧ أيام من رفعه) فحُذف، ولا يمكن إعادة تفريغه. اكتب ما قيل فيه يدوياً.";

const AUDIO = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4, 5, 6, 7, 8]);

/** Arabic words inside a normal Arabic sentence, so the quality filter keeps the text. */
const SENTENCE = "المريض يشكو من ألم في أسفل الظهر منذ أسبوعين ويزداد عند الجلوس الطويل";
const MARKER_T2 = "زعفران";
const MARKER_T3 = "كمون";
const textOf = (marker: string) => `${marker} ${SENTENCE}`;

// ---------- stub ----------

type Reply = { status: number; body: string };
const ok = (text: string): Reply => ({ status: 200, body: JSON.stringify({ text }) });
const err = (status: number, body: unknown): Reply => ({ status, body: JSON.stringify(body) });

type Stub = Awaited<ReturnType<typeof startStub>>;

/** OpenAI-compatible stand-in. `hits` counts requests as they arrive. */
function startStub() {
  let hits = 0;
  let dflt: Reply = err(500, { error: { message: "no reply set" } });
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      hits += 1;
      res.writeHead(dflt.status, { "content-type": "application/json" });
      res.end(dflt.body);
    });
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  return new Promise<{
    url: string;
    hits: () => number;
    setDefault: (r: Reply) => void;
    close: () => Promise<void>;
  }>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        hits: () => hits,
        setDefault: (r) => {
          dflt = r;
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

/** Written at run time into a temp dir (mode 0755); exits 1 for every file, so analyseAudio returns null. */
function writeFakeFfmpeg(dir: string): string {
  const file = path.join(dir, "ffmpeg");
  writeFileSync(file, ["#!/bin/sh", "exit 1", ""].join("\n"));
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

const ROW_SQL = `SELECT status, text, provider, note, error, bytes, "createdAt", "updatedAt" FROM segments WHERE "recordingId" = $1 AND seq = $2`;

async function newRecording(server: SignedServer): Promise<string> {
  const created = await request(server.base, "POST", "/api/patients", {
    cookie: server.cookie,
    body: { name: "مريض ياسمين", caseKey: "back" },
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

async function upload(server: SignedServer, rid: string, seq: number) {
  const res = await request(server.base, "PUT", `/api/recordings/${rid}/segments/${seq}`, {
    cookie: server.cookie,
    raw: AUDIO,
  });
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

const retryOf = (server: SignedServer, rid: string, seq: number) =>
  request(server.base, "POST", `/api/recordings/${rid}/segments/${seq}/retry`, { cookie: server.cookie });

function serverEnv(dbUrl: string, stubUrl: string, ffmpeg: string) {
  return {
    DATABASE_URL: dbUrl,
    MADA_STT: "openai",
    OPENAI_API_KEY: "test-key-not-real",
    OPENAI_BASE_URL: stubUrl,
    FFMPEG_PATH: ffmpeg,
  };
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

// ---------- T1-T3: one server, one stub ----------

let db: TestDb;
let dataDir: string;
let server: SignedServer;
let stub: Stub;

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
}, SERVER_START_MS + 60_000);

/** A recording whose seq 1 failed on the stub's 400 and still has its file. Returns the rid. */
async function failedRecording(): Promise<string> {
  stub.setDefault(err(400, { error: { message: "could not decode audio file" } }));
  const rid = await newRecording(server);
  await upload(server, rid, 1);
  const failed = await waitFor(server, rid, 1, ["done", "failed"]);
  expect(failed.status, JSON.stringify(failed)).toBe("failed");
  expect(existsSync(F(dataDir, rid, 1)), "a failed piece lost its file").toBe(true);
  return rid;
}

const T = 90_000;

describe("#265 a retry of a piece whose audio is gone says so", () => {
  // T1. Red on main: the retry answers 200 {ok:true}, then the row ends with the outage message.
  it(
    "T1: retry with the file gone answers 410 with the message and enqueues nothing",
    async () => {
      const rid = await failedRecording();
      rmSync(F(dataDir, rid, 1));
      const hits0 = stub.hits();

      const retry = await retryOf(server, rid, 1);
      expect(retry.status, JSON.stringify(retry.body)).toBe(410);
      expect(retry.body).toEqual({ error: "audio_expired" });

      // Over 6 s the piece never goes back on the queue.
      const seen = new Set<string>();
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        const row = (await db.query(ROW_SQL, [rid, 1]))[0];
        seen.add(row.status);
        await sleep(200);
      }
      expect([...seen].sort(), "the piece went back on the queue").toEqual(["failed"]);

      const row = (await db.query(ROW_SQL, [rid, 1]))[0];
      expect(row).toMatchObject({ status: "failed", error: AUDIO_EXPIRED_MESSAGE, provider: "", note: "" });
      const shown = await segment(server, rid, 1);
      expect(shown, JSON.stringify(shown)).toMatchObject({ status: "failed", error: AUDIO_EXPIRED_MESSAGE });
      expect(stub.hits(), "the provider was called again").toBe(hits0);
    },
    T,
  );

  // T2. Green on main: a guard that the existence check doesn't fire when the file is there.
  it(
    "T2: retry with the file present behaves as before",
    async () => {
      const rid = await failedRecording();

      stub.setDefault(ok(textOf(MARKER_T2)));
      const retry = await retryOf(server, rid, 1);
      expect(retry.status, JSON.stringify(retry.body)).toBe(200);
      expect(retry.body).toEqual({ ok: true });

      const seg = await waitFor(server, rid, 1, ["done", "failed"]);
      expect(seg, JSON.stringify(seg)).toMatchObject({ status: "done", text: textOf(MARKER_T2) });
      expect(seg.error).not.toBe(AUDIO_EXPIRED_MESSAGE);
    },
    T,
  );

  // T3. Green on main: a guard that the done test comes before the existence check.
  it(
    "T3: retry on a done piece stays 409 and changes nothing",
    async () => {
      stub.setDefault(ok(textOf(MARKER_T3)));
      const rid = await newRecording(server);
      await upload(server, rid, 1);
      const seg = await waitFor(server, rid, 1, ["done", "failed"]);
      expect(seg, JSON.stringify(seg)).toMatchObject({ status: "done", text: textOf(MARKER_T3) });
      // Since #264 the file is deleted once the text is stored.
      expect(
        await until(() => !existsSync(F(dataDir, rid, 1)), 5000),
        "the done piece's file still exists, so this test would not cover the missing-file case",
      ).toBe(true);
      const before = (await db.query(ROW_SQL, [rid, 1]))[0];
      const hits0 = stub.hits();

      const retry = await retryOf(server, rid, 1);
      expect(retry.status, JSON.stringify(retry.body)).toBe(409);
      expect(retry.body).toEqual({ error: "already_done" });

      await sleep(1500);
      const after = (await db.query(ROW_SQL, [rid, 1]))[0];
      expect(after).toEqual(before);
      expect(after.error).not.toBe(AUDIO_EXPIRED_MESSAGE);
      expect(stub.hits()).toBe(hits0);
    },
    T,
  );
});

// ---------- T4: its own fresh server ----------

describe("#265 the worker and a pending piece with no file", () => {
  // T4. Red on main: the worker reads the missing file, the piece goes back on
  // the queue, and after about 4 s the row ends with the outage message.
  it(
    "T4: a pending row with no file fails with the message, no provider call, no 4 s retry",
    () =>
      withCleanup(async (defer) => {
        const stub4 = await startStub();
        defer(stub4.close);
        stub4.setDefault(ok(textOf(MARKER_T2)));
        const db4 = await createTestDb();
        defer(db4.drop);
        const dir4 = makeDataDir();
        defer(() => rmSync(dir4, { recursive: true, force: true }));
        const tmp = mkdtempSync(path.join(tmpdir(), "mada-ffmpeg-"));
        defer(() => rmSync(tmp, { recursive: true, force: true }));
        const started = await startServer({
          dataDir: dir4,
          env: serverEnv(db4.url, stub4.url, writeFakeFfmpeg(tmp)),
        });
        defer(started.stop);
        const { cookie } = await signIn(started.base, db4, { clinicId: "c1" });
        const s4: SignedServer = { ...started, cookie };

        // The recording is created over HTTP; none of these requests touches the queue.
        const rid = await newRecording(s4);
        const now = new Date().toISOString();
        await db4.query(
          `INSERT INTO segments("recordingId", seq, status, clinic_id, "createdAt", "updatedAt") VALUES ($1, 3, 'uploaded', 'c1', $2, $2)`,
          [rid, now],
        );
        expect(existsSync(F(dir4, rid, 3)), "precondition: seq 3 has no file").toBe(false);

        // The first queue-touching request of this process: recovery finds the row.
        const first = await request(s4.base, "GET", `/api/recordings/${rid}`, { cookie });
        expect(first.status, JSON.stringify(first.body)).toBe(200);

        const settled = await until(
          async () => (await db4.query(ROW_SQL, [rid, 3]))[0].status === "failed",
          5000,
          100,
        );
        const row = (await db4.query(ROW_SQL, [rid, 3]))[0];
        expect({ settled, status: row.status, error: row.error }, JSON.stringify(row)).toEqual({
          settled: true,
          status: "failed",
          error: AUDIO_EXPIRED_MESSAGE,
        });
        expect(stub4.hits(), "the provider was called for a missing file").toBe(0);

        // No 4 s retry follows.
        await sleep(6000);
        const later = (await db4.query(ROW_SQL, [rid, 3]))[0];
        expect(later.status).toBe(row.status);
        expect(later.error).toBe(row.error);
        expect(later.updatedAt).toBe(row.updatedAt);
        expect(stub4.hits(), "the provider was called after the failure").toBe(0);
      }),
    SERVER_START_MS + 90_000,
  );
});
