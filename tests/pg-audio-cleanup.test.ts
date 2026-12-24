import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import pg from "pg";
import { describe, expect, it } from "vitest";
import {
  createTestDb,
  makeDataDir,
  migrate,
  signIn,
  startServer,
  withCleanup,
  type Server,
  type TestDb,
} from "./pg/harness.mjs";

// #265 (PR 265b-0): the scheduled audio cleanup, `POST /api/audio/cleanup`
// behind a bearer secret. Spec: .orchestrator/spec-265-v3.md (T7-T19 here; T20
// is the inventory edits in tests/audit-inventory.ts,
// tests/read-only-inventory.ts, tests/read-only-inventory.test.ts and
// tests/pg-gate.test.ts).
//
// Red on main by design until 265b merges: the route does not exist, so every
// request answers the bare 404 page and each test's first assertion (a 200, or
// the 401/404/500 JSON of D13) fails.
//
// State isolation: each of T7-T19 starts its own fresh database, its own fresh
// data directory (empty `recordings/`) and its own server, with test-unique
// recording and clinic ids, so exact counts can't be shifted by another test's
// leftovers. (T11 starts three servers on its one directory and database.)
//
// Everything goes through `next start` (tests/pg/harness.mjs): no app code is
// imported. Rows are seeded as admin; files are written by the test with ages
// set by utimes. Temp directories only; the real `data/` is never touched.
//
// The D2 message (T19) is typed once below and compared by exact equality.

/** The D2 message. Diacritics, Arabic comma and the digit are part of it. */
const AUDIO_EXPIRED_MESSAGE =
  "انتهت مدة حفظ الملف الصوتي لهذا المقطع (٧ أيام من رفعه) فحُذف، ولا يمكن إعادة تفريغه. اكتب ما قيل فيه يدوياً.";

const SECRET = "k".repeat(40);
/** The server's env value: a trailing newline is trimmed (D10). */
const SECRET_ENV = SECRET + "\n";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const COUNT_KEYS = ["done", "expired", "orphaned", "kept", "failed", "clinics_failed"];
const LINE_RE = /^\[audio-cleanup\] done=\d+ expired=\d+ orphaned=\d+ kept=\d+ failed=\d+ clinics_failed=\d+$/;

const ONE_TEST_MS = 240_000;

type Defer = (cleanup: () => unknown) => void;

type Counts = { done: number; expired: number; orphaned: number; kept: number; failed: number; clinics_failed: number };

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

const uniq = (prefix: string) => `${prefix}_${randomBytes(5).toString("hex")}`;

/* ─── Sentry stand-in (copied from pg-subscription-job.test.ts) ─────────── */

type SentryEvent = {
  tags?: Record<string, string>;
  exception?: { values?: { type?: string; value?: string }[] };
};

/** A stand-in for Sentry's ingest: every envelope body as text, and every event item parsed. */
async function startIngest(defer: Defer) {
  const bodies: string[] = [];
  const events: SentryEvent[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      let body = Buffer.concat(chunks);
      if (req.headers["content-encoding"] === "gzip") body = gunzipSync(body);
      const text = body.toString("utf8");
      bodies.push(text);
      const lines = text.split("\n");
      for (let i = 1; i < lines.length - 1; i++) {
        let header: { type?: string };
        try {
          header = JSON.parse(lines[i]) as { type?: string };
        } catch {
          continue;
        }
        if (header.type === "event") events.push(JSON.parse(lines[i + 1]) as SentryEvent);
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  defer(
    () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  );
  const { port } = server.address() as AddressInfo;
  return {
    dsn: `http://public@127.0.0.1:${port}/1`,
    bodies,
    /** The events tagged job=audio-cleanup, as {message, tags}. */
    cleanupEvents: () =>
      events
        .filter((e) => e.tags?.job === "audio-cleanup")
        .map((e) => ({ message: e.exception?.values?.[0]?.value ?? "", tags: e.tags ?? {} })),
  };
}
type Ingest = Awaited<ReturnType<typeof startIngest>>;

/* ─── A fresh database, data directory and server ──────────────────────── */

type Env = {
  db: TestDb;
  server: Server;
  dataDir: string;
  recordings: string;
  ingest: Ingest | null;
  defer: Defer;
};

/**
 * A fresh database and data directory (empty `recordings/`) and a server on
 * them, migrated, with the cleanup secret set. `sentry` adds a stand-in
 * ingest as SENTRY_DSN.
 */
async function fresh(defer: Defer, opts: { sentry?: boolean; secretEnv?: string } = {}): Promise<Env> {
  const db = await createTestDb();
  defer(db.drop);
  const dataDir = makeDataDir();
  defer(() => rmSync(dataDir, { recursive: true, force: true }));
  const recordings = path.join(dataDir, "recordings");
  mkdirSync(recordings, { recursive: true });
  const ingest = opts.sentry ? await startIngest(defer) : null;
  const server = await startOn(db, dataDir, defer, { ...opts, ingest });
  await migrate(server.base);
  return { db, server, dataDir, recordings, ingest, defer };
}

async function startOn(
  db: TestDb,
  dataDir: string,
  defer: Defer,
  opts: { secretEnv?: string; ingest?: Ingest | null },
): Promise<Server> {
  const server = await startServer({
    dataDir,
    env: {
      DATABASE_URL: db.url,
      MADA_AUDIO_CLEANUP_SECRET: opts.secretEnv ?? SECRET_ENV,
      ...(opts.ingest ? { SENTRY_DSN: opts.ingest.dsn } : {}),
    },
  });
  defer(server.stop);
  return server;
}

/* ─── Rows, as admin ───────────────────────────────────────────────────── */

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const WEBM = "audio/webm;codecs=opus";

type Seg = { seq: number; status: string; text?: string; note?: string; createdAt?: string };

async function addClinic(db: TestDb, id: string) {
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [id, `عيادة ${id}`, CREATED_AT]);
}

/** A patient, a session and a recording in `clinic`, with segment rows. */
async function addRecording(
  db: TestDb,
  o: { clinic: string; rid: string; mime?: string; segs: Seg[]; patientName?: string },
) {
  const { clinic, rid } = o;
  await db.query(`INSERT INTO patients(id, name, "caseKey", "createdAt", clinic_id) VALUES ($1, $2, 'back', $3, $4)`, [
    `pat_${rid}`,
    o.patientName ?? "مريض اختبار",
    CREATED_AT,
    clinic,
  ]);
  await db.query(
    `INSERT INTO sessions(id, "patientId", status, date, "handoutToken", "createdAt", "updatedAt", clinic_id)
     VALUES ($1, $2, 'draft', '2026-12-01', $3, $4, $4, $5)`,
    [`ses_${rid}`, `pat_${rid}`, `tok_${rid}`, CREATED_AT, clinic],
  );
  await db.query(`INSERT INTO recordings(id, "sessionId", mime, "startedAt", clinic_id) VALUES ($1, $2, $3, $4, $5)`, [
    rid,
    `ses_${rid}`,
    o.mime ?? WEBM,
    CREATED_AT,
    clinic,
  ]);
  for (const s of o.segs) {
    await db.query(
      `INSERT INTO segments("recordingId", seq, status, text, note, bytes, "createdAt", "updatedAt", clinic_id)
       VALUES ($1, $2, $3, $4, $5, 12, $6, $6, $7)`,
      [rid, s.seq, s.status, s.text ?? "", s.note ?? "", s.createdAt ?? CREATED_AT, clinic],
    );
  }
}

/** Full-table snapshots of the four tables the cleanup must not write, as JSON text per row. */
async function snapshot(db: TestDb): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const t of ["patients", "sessions", "recordings", "segments"]) {
    out[t] = (await db.query(`SELECT row_to_json(t)::text AS j FROM ${t} t ORDER BY 1`)).map((r) => r.j as string);
  }
  return out;
}

/** The same Postgres flip as pg-read-only.test.ts: the founder's hand edit to read_only. */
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

/* ─── Files ────────────────────────────────────────────────────────────── */

/** Writes `recordings/<dir>/<name>` with mtime = now - ageMs; returns its path. */
function put(env: { recordings: string }, dir: string, name: string, ageMs: number): string {
  const d = path.join(env.recordings, dir);
  mkdirSync(d, { recursive: true });
  const p = path.join(d, name);
  writeFileSync(p, "audio-bytes");
  const t = (Date.now() - ageMs) / 1000;
  utimesSync(p, t, t);
  return p;
}

/** True when anything, a symlink included, exists at `p`. */
function present(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/* ─── The route ────────────────────────────────────────────────────────── */

type Answer = { status: number; body: unknown; text: string; cache: string | null };

async function runCleanup(
  server: Server,
  headers: Record<string, string> = { authorization: `Bearer ${SECRET}` },
  timeoutMs = 90_000,
): Promise<Answer> {
  const res = await fetch(`${server.base}/api/audio/cleanup`, {
    method: "POST",
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let body: unknown = text;
  if ((res.headers.get("content-type") ?? "").includes("application/json")) body = JSON.parse(text);
  return { status: res.status, body, text, cache: res.headers.get("cache-control") };
}

/** A 200 answer: the status first, so a 404 page on main fails here with its text. */
function expect200(a: Answer): Counts {
  expect(a.status, `status; body: ${a.text.slice(0, 200)}`).toBe(200);
  const body = a.body as { ok?: boolean; counts?: Counts };
  expect(body.ok, "ok").toBe(true);
  expect(Object.keys(body.counts ?? {}), "count keys, in order").toEqual(COUNT_KEYS);
  return body.counts as Counts;
}

/** The [audio-cleanup] lines in the server's output, from the tag on. */
function cleanupLines(server: Server): string[] {
  return server
    .log()
    .split("\n")
    .map((l) => l.slice(Math.max(l.indexOf("[audio-cleanup]"), 0)).trimEnd())
    .filter((l) => l.startsWith("[audio-cleanup]"));
}

/** Waits for `n` cleanup events, then a short grace so a stray extra one would show. */
async function waitEvents(ingest: Ingest, n: number, ms = 20_000) {
  await until(() => ingest.cleanupEvents().length >= n, ms, 100);
  await sleep(1500);
  return ingest.cleanupEvents();
}

/* ─── Leak searches, each proven against planted lines ─────────────────── */

/** The needles that occur in `hay`. */
function leaks(hay: string, needles: string[]): string[] {
  return needles.filter((n) => hay.includes(n));
}

/** The search finds each needle in a planted line, and nothing in a clean one. */
function selfCheck(needles: string[]) {
  for (const n of needles) {
    expect(leaks(`planted line ${n} planted line`, needles), `self-check: the search reports a planted "${n}"`).toContain(n);
  }
  expect(leaks("[audio-cleanup] done=0 expired=0 orphaned=0 kept=0 failed=0 clinics_failed=0", needles), "self-check: a clean line reports nothing").toEqual([]);
}

/* ─────────────────────────────────────────────────────────────────────── */

describe("the scheduled audio cleanup (#265)", () => {
  it(
    "T7: done audio is deleted whatever its age; dirs and rows stay",
    () =>
      withCleanup(async (defer) => {
        const env = await fresh(defer);
        const rid = uniq("r_t7");
        await addRecording(env.db, {
          clinic: "c1",
          rid,
          segs: [
            { seq: 1, status: "done", text: "نص أول" },
            { seq: 2, status: "done", text: "نص ثان" },
            { seq: 3, status: "done", text: "", note: "silence" },
          ],
        });
        const f1 = put(env, rid, "1.webm", DAY);
        const f2 = put(env, rid, "2.webm", 30 * DAY);
        const f3 = put(env, rid, "3.webm", DAY);
        const before = await snapshot(env.db);

        const counts = expect200(await runCleanup(env.server));

        expect(counts.done, "done").toBe(3);
        expect([f1, f2, f3].map(present), "the three files are present").toEqual([false, false, false]);
        expect(existsSync(path.join(env.recordings, rid)), "the recording dir stays").toBe(true);
        expect(await snapshot(env.db), "rows identical").toEqual(before);
      }),
    ONE_TEST_MS,
  );

  it(
    "T8: the 7-day rule for other audio, by mtime",
    () =>
      withCleanup(async (defer) => {
        const env = await fresh(defer);
        const rid = uniq("r_t8");
        const longAgo = new Date(Date.now() - 30 * DAY).toISOString();
        await addRecording(env.db, {
          clinic: "c1",
          rid,
          segs: [
            { seq: 1, status: "failed" },
            { seq: 2, status: "uploaded" },
            { seq: 3, status: "transcribing" },
            { seq: 4, status: "failed" },
            { seq: 5, status: "uploaded" },
            { seq: 6, status: "failed", createdAt: longAgo },
          ],
        });
        // Deleted: expired.
        const d1 = put(env, rid, "1.webm", 7 * DAY + HOUR);
        const d2 = put(env, rid, "2.webm", 8 * DAY);
        const d3 = put(env, rid, "3.webm", 8 * DAY);
        // Kept: negatives.
        const k4 = put(env, rid, "4.webm", 7 * DAY - HOUR);
        const k5 = put(env, rid, "5.webm", DAY);
        const k6 = put(env, rid, "6.webm", 0);

        const counts = expect200(await runCleanup(env.server));

        expect({ expired: counts.expired, kept: counts.kept, done: counts.done, orphaned: counts.orphaned }).toEqual({
          expired: 3,
          kept: 3,
          done: 0,
          orphaned: 0,
        });
        expect([d1, d2, d3].map(present), "7d+1h, 8d uploaded, 8d transcribing are gone").toEqual([false, false, false]);
        expect([k4, k5, k6].map(present), "7d-1h, young uploaded, fresh mtime with an old createdAt stay").toEqual([true, true, true]);
      }),
    ONE_TEST_MS,
  );

  it(
    "T9: orphans follow the same 7-day rule",
    () =>
      withCleanup(async (defer) => {
        const env = await fresh(defer);
        // 1: a dir with no recording in any clinic.
        const noRec = uniq("nodir");
        const o1 = put(env, noRec, "1.webm", 8 * DAY);
        const y1 = put(env, uniq("nodir"), "1.webm", DAY);
        // 2: a .wav leftover in a real recording.
        const r2 = uniq("r_t9a");
        const r2y = uniq("r_t9b");
        await addRecording(env.db, { clinic: "c1", rid: r2, segs: [{ seq: 1, status: "done" }] });
        await addRecording(env.db, { clinic: "c1", rid: r2y, segs: [{ seq: 1, status: "done" }] });
        const o2 = put(env, r2, "1.webm.wav", 8 * DAY);
        const y2 = put(env, r2y, "1.webm.wav", DAY);
        // 3: seq 7 with no segment row.
        const r3 = uniq("r_t9c");
        const r3y = uniq("r_t9d");
        await addRecording(env.db, { clinic: "c1", rid: r3, segs: [{ seq: 1, status: "done" }] });
        await addRecording(env.db, { clinic: "c1", rid: r3y, segs: [{ seq: 1, status: "done" }] });
        const o3 = put(env, r3, "7.webm", 8 * DAY);
        const y3 = put(env, r3y, "7.webm", DAY);
        // 4: a .mp4 in a webm recording whose seq 1 is done.
        const r4 = uniq("r_t9e");
        const r4y = uniq("r_t9f");
        await addRecording(env.db, { clinic: "c1", rid: r4, segs: [{ seq: 1, status: "done" }] });
        await addRecording(env.db, { clinic: "c1", rid: r4y, segs: [{ seq: 1, status: "done" }] });
        const o4 = put(env, r4, "1.mp4", 8 * DAY);
        const y4 = put(env, r4y, "1.mp4", DAY);

        const counts = expect200(await runCleanup(env.server));

        expect({ orphaned: counts.orphaned, kept: counts.kept, done: counts.done, expired: counts.expired }).toEqual({
          orphaned: 4,
          kept: 4,
          done: 0,
          expired: 0,
        });
        expect([o1, o2, o3, o4].map(present), "the four old orphans are gone").toEqual([false, false, false, false]);
        expect([y1, y2, y3, y4].map(present), "their young twins stay").toEqual([true, true, true, true]);
      }),
    ONE_TEST_MS,
  );

  it(
    "T10: every clinic is covered, a read-only one included",
    () =>
      withCleanup(async (defer) => {
        const env = await fresh(defer);
        const c2 = uniq("c2_t10");
        await addClinic(env.db, c2);
        await flip(env.db, c2, "read_only");
        const r1 = uniq("r_t10a");
        const r2 = uniq("r_t10b");
        await addRecording(env.db, { clinic: "c1", rid: r1, segs: [{ seq: 1, status: "done" }] });
        await addRecording(env.db, {
          clinic: c2,
          rid: r2,
          segs: [
            { seq: 1, status: "done" },
            { seq: 2, status: "uploaded" },
          ],
        });
        const d1 = put(env, r1, "1.webm", DAY);
        const d2 = put(env, r2, "1.webm", DAY);
        const k2 = put(env, r2, "2.webm", DAY);

        const counts = expect200(await runCleanup(env.server));

        expect(counts.done, "done").toBe(2);
        expect(counts.kept, "kept").toBe(1);
        expect([d1, d2].map(present), "both done files are gone").toEqual([false, false]);
        expect(present(k2), "c2's young uploaded file stays").toBe(true);
      }),
    ONE_TEST_MS,
  );

  it(
    "T11: only the secret triggers a run",
    () =>
      withCleanup(async (defer) => {
        const env = await fresh(defer); // secret set, 40 chars + newline
        const rid = uniq("r_t11");
        await addRecording(env.db, { clinic: "c1", rid, segs: [{ seq: 1, status: "done" }] });
        const f = put(env, rid, "1.webm", DAY);
        const owner = await signIn(env.server.base, env.db, { clinicId: "c1", role: "owner" });
        const off = await startOn(env.db, env.dataDir, defer, { secretEnv: "" });
        const short = await startOn(env.db, env.dataDir, defer, { secretEnv: "s".repeat(31) });

        const shown = (a: Answer) => (typeof a.body === "string" ? a.text.slice(0, 60) : a.body);
        const notFound = (a: Answer, label: string) => {
          expect(a.status, `${label}: status; body ${a.text.slice(0, 120)}`).toBe(404);
          expect(shown(a), `${label}: body`).toEqual({ error: "not_found" });
          expect(a.cache, `${label}: cache-control`).toContain("no-store");
        };
        notFound(await runCleanup(off), "no secret env (correct-looking bearer sent)");
        notFound(await runCleanup(short, { authorization: `Bearer ${"s".repeat(31)}` }), "31-char secret (matching bearer sent)");

        const wrong = "w".repeat(40);
        const refused = [
          await runCleanup(env.server, { authorization: `Bearer ${wrong}` }),
          await runCleanup(env.server, {}),
          await runCleanup(env.server, { cookie: owner.cookie }),
        ];
        for (const [i, a] of refused.entries()) {
          expect(a.status, `refused ${i}: status; body ${a.text.slice(0, 120)}`).toBe(401);
          expect(shown(a), `refused ${i}: body`).toEqual({ error: "unauthorized" });
          expect(a.cache, `refused ${i}: cache-control`).toContain("no-store");
        }
        const refusedLines = () => cleanupLines(env.server).filter((l) => l === "[audio-cleanup] refused: bad secret").length;
        const lines = await until(() => refusedLines() >= 3, 5000);
        expect(lines, "the log has [audio-cleanup] refused: bad secret").toBe(true);
        await new Promise((r) => setTimeout(r, 300));
        expect(refusedLines(), "one refused line per refused call (3 calls)").toBe(3);
        expect(env.server.log(), "the sent token is not in the log").not.toContain(wrong);

        expect(present(f), "the seeded done file is still there after every refused call").toBe(true);
      }),
    ONE_TEST_MS,
  );

  it(
    "T12: counts only in the body and the log; nothing identifying leaks",
    () =>
      withCleanup(async (defer) => {
        const env = await fresh(defer);
        const PATIENT_MARK = "مريض-زعفران-٧٧";
        const TEXT_MARK = "كمون-معالج-٨٨";
        const rid = uniq("r_t12");
        const orphanDir = uniq("odir_t12");
        await addRecording(env.db, {
          clinic: "c1",
          rid,
          patientName: PATIENT_MARK,
          segs: [
            { seq: 5001, status: "done", text: `${TEXT_MARK} ألم في الظهر` },
            { seq: 5002, status: "failed", text: TEXT_MARK },
            { seq: 5003, status: "uploaded" },
          ],
        });
        const names = ["5001.webm", "5002.webm", "5003.webm", "orphan-5009.webm"];
        put(env, rid, "5001.webm", DAY);
        put(env, rid, "5002.webm", 8 * DAY);
        put(env, rid, "5003.webm", DAY);
        put(env, orphanDir, "orphan-5009.webm", 8 * DAY);

        const needles = [env.dataDir, rid, orphanDir, ...names, PATIENT_MARK, TEXT_MARK];
        selfCheck(needles);

        const bodies: string[] = [];
        for (const run of [1, 2]) {
          const a = await runCleanup(env.server);
          const counts = expect200(a);
          for (const k of COUNT_KEYS) expect(Number.isInteger((counts as Record<string, number>)[k]), `run ${run}: ${k} is an integer`).toBe(true);
          bodies.push(a.text);
          const got = await until(() => cleanupLines(env.server).length >= run, 5000);
          expect(got, `run ${run}: a cleanup line appeared`).toBe(true);
          await sleep(300);
          const lines = cleanupLines(env.server);
          expect(lines.length, `run ${run}: exactly one new line`).toBe(run);
          expect(lines[run - 1], `run ${run}: the line`).toMatch(LINE_RE);
        }

        expect(leaks(bodies.join("\n"), needles), "the bodies leak nothing").toEqual([]);
        expect(leaks(cleanupLines(env.server).join("\n"), needles), "the cleanup lines leak nothing").toEqual([]);
        expect(leaks(env.server.log(), needles), "the whole server log leaks nothing").toEqual([]);
      }),
    ONE_TEST_MS,
  );

  it(
    "T13: file and dir failures don't stop the rest and reach Sentry as one event per code",
    () =>
      withCleanup(async (defer) => {
        const env = await fresh(defer, { sentry: true });
        const [ridA, ridB, ridC] = [uniq("r_t13a"), uniq("r_t13b"), uniq("r_t13c")];
        await addRecording(env.db, { clinic: "c1", rid: ridA, segs: [{ seq: 4711, status: "done" }] });
        await addRecording(env.db, { clinic: "c1", rid: ridB, segs: [{ seq: 4712, status: "done" }] });
        await addRecording(env.db, { clinic: "c1", rid: ridC, segs: [{ seq: 4713, status: "done" }] });
        const fA = put(env, ridA, "4711.webm", DAY);
        const fB = put(env, ridB, "4712.webm", DAY);
        const fC = put(env, ridC, "4713.webm", DAY);
        const dirA = path.join(env.recordings, ridA);
        const dirC = path.join(env.recordings, ridC);
        const needles = [env.dataDir, ridA, ridB, ridC, "4711.webm", "4712.webm", "4713.webm"];
        selfCheck(needles);

        try {
          chmodSync(dirA, 0o555);
          chmodSync(dirC, 0o333);
          // Fail loudly when this process can ignore the modes (running as root).
          let created = false;
          try {
            writeFileSync(path.join(dirA, "probe"), "x");
            created = true;
            unlinkSync(path.join(dirA, "probe"));
          } catch {
            // Expected: EACCES.
          }
          if (created) throw new Error("T13 needs a non-root user: this process can create a file in a 0555 directory.");
          let listed = false;
          try {
            readdirSync(dirC);
            listed = true;
          } catch {
            // Expected: EACCES.
          }
          if (listed) throw new Error("T13 needs a non-root user: this process can readdir a 0333 directory.");

          const first = await runCleanup(env.server);
          const counts = expect200(first);
          expect({ done: counts.done, failed: counts.failed }, "first run").toEqual({ done: 1, failed: 2 });
          expect(present(fB), "B's file is gone").toBe(false);
          expect(present(fA), "A's file (unlink EACCES) is still there").toBe(true);
          expect(present(fC), "C's file (dir unreadable) is still there after the first run").toBe(true);

          const events = await waitEvents(env.ingest!, 1);
          expect(events, "exactly one cleanup event").toHaveLength(1);
          expect(events[0].message).toBe("audio-cleanup: 2 file failure(s) (EACCES)");
          expect(events[0].tags).toMatchObject({ job: "audio-cleanup", stage: "file", code: "EACCES" });
          expect(leaks(env.ingest!.bodies.join("\n"), needles), "no envelope leaks a path, id or file name").toEqual([]);
        } finally {
          chmodSync(dirA, 0o755);
          chmodSync(dirC, 0o755);
        }

        const second = expect200(await runCleanup(env.server));
        expect({ done: second.done, failed: second.failed }, "second run, modes restored").toEqual({ done: 2, failed: 0 });
        expect([fA, fC].map(present), "A's and C's files are gone now").toEqual([false, false]);
        await sleep(2500);
        expect(env.ingest!.cleanupEvents(), "no new event on the second run").toHaveLength(1);
      }),
    ONE_TEST_MS,
  );

  /** T14/T15: a function that acts only for `c2`'s GUC, under a RESTRICTIVE policy on recordings. */
  async function withClinicTrap(env: Env, c2: string, body: string, fn: () => Promise<void>) {
    const name = uniq("t_trap");
    const policy = `${name}_pol`;
    await env.db.query(`
      CREATE FUNCTION ${name}() RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$
      BEGIN
        IF current_setting('app.clinic_id', true) = '${c2}' THEN
          ${body}
        END IF;
        RETURN true;
      END $$`);
    try {
      await env.db.query(`CREATE POLICY ${policy} ON recordings AS RESTRICTIVE FOR SELECT TO mada_app USING (${name}())`);
      await fn();
    } finally {
      await env.db.query(`DROP POLICY IF EXISTS ${policy} ON recordings`);
      await env.db.query(`DROP FUNCTION IF EXISTS ${name}()`);
    }
  }

  it(
    "T14: one clinic failure doesn't stop the rest; unclassifiable files are kept",
    () =>
      withCleanup(async (defer) => {
        const env = await fresh(defer, { sentry: true });
        const c2 = uniq("c2_t14");
        await addClinic(env.db, c2);
        const [r1, r2] = [uniq("r_t14a"), uniq("r_t14b")];
        const orphanDir = uniq("odir_t14");
        await addRecording(env.db, { clinic: "c1", rid: r1, segs: [{ seq: 1, status: "done" }] });
        await addRecording(env.db, { clinic: c2, rid: r2, segs: [{ seq: 1, status: "done" }] });
        const f1 = put(env, r1, "1.webm", DAY);
        const f2 = put(env, r2, "1.webm", DAY);
        const orphan = put(env, orphanDir, "1.webm", 8 * DAY);

        await withClinicTrap(env, c2, `RAISE EXCEPTION 'planted clinic failure' USING ERRCODE = 'P0001';`, async () => {
          const counts = expect200(await runCleanup(env.server));
          expect({ done: counts.done, clinics_failed: counts.clinics_failed }, "counts").toEqual({ done: 1, clinics_failed: 1 });
          expect(present(f1), "c1's file is gone").toBe(false);
          expect(present(f2), "c2's file stays").toBe(true);
          expect(present(orphan), "the old orphan stays (kept: a clinic failed)").toBe(true);

          const events = await waitEvents(env.ingest!, 1);
          expect(events, "exactly one cleanup event").toHaveLength(1);
          expect(events[0].message).toBe("audio-cleanup: clinic failed (P0001)");
          expect(events[0].tags).toMatchObject({ job: "audio-cleanup", stage: "clinic", clinic_id: c2, code: "P0001" });
        });

        const after = expect200(await runCleanup(env.server));
        expect({ done: after.done, orphaned: after.orphaned, clinics_failed: after.clinics_failed }, "after the policy is dropped").toEqual({
          done: 1,
          orphaned: 1,
          clinics_failed: 0,
        });
        expect([f2, orphan].map(present), "now both are deleted").toEqual([false, false]);
      }),
    ONE_TEST_MS,
  );

  it(
    "T15: a hung clinic times out at 30 s",
    () =>
      withCleanup(async (defer) => {
        const env = await fresh(defer, { sentry: true });
        const c2 = uniq("c2_t15");
        await addClinic(env.db, c2);
        const [r1, r2] = [uniq("r_t15a"), uniq("r_t15b")];
        await addRecording(env.db, { clinic: "c1", rid: r1, segs: [{ seq: 1, status: "done" }] });
        await addRecording(env.db, { clinic: c2, rid: r2, segs: [{ seq: 1, status: "done" }] });
        const f1 = put(env, r1, "1.webm", DAY);
        const f2 = put(env, r2, "1.webm", DAY);

        await withClinicTrap(env, c2, `PERFORM pg_sleep(40);`, async () => {
          const t0 = Date.now();
          const a = await runCleanup(env.server, undefined, 100_000);
          const ms = Date.now() - t0;
          const counts = expect200(a);
          expect(ms, "the answer came in under 38 s").toBeLessThan(38_000);
          expect(counts.clinics_failed, "clinics_failed").toBe(1);
          expect(present(f1), "c1's done file is gone").toBe(false);
          expect(present(f2), "c2's file stays (its clinic failed, so it is unclassifiable)").toBe(true);

          const events = await waitEvents(env.ingest!, 1);
          expect(events.map((e) => e.message)).toEqual(["audio-cleanup: clinic failed (57014)"]);
        });
      }),
    ONE_TEST_MS,
  );

  it(
    "T16: a run failure deletes nothing",
    () =>
      withCleanup(async (defer) => {
        const env = await fresh(defer, { sentry: true });
        const rid = uniq("r_t16");
        await addRecording(env.db, { clinic: "c1", rid, segs: [{ seq: 1, status: "done" }] });
        const f = put(env, rid, "1.webm", DAY);
        const orphan = put(env, uniq("odir_t16"), "1.webm", 8 * DAY);

        try {
          await env.db.query(`REVOKE SELECT ON clinics FROM mada_app`);
          // Control: the role really lost the privilege (a PUBLIC grant would make this test pass for the wrong reason).
          const app = new pg.Client({ connectionString: env.db.url });
          await app.connect();
          try {
            await expect(app.query(`SELECT 1 FROM clinics`)).rejects.toMatchObject({ code: "42501" });
          } finally {
            await app.end();
          }

          const a = await runCleanup(env.server);
          expect(a.status, `status; body ${a.text.slice(0, 120)}`).toBe(500);
          expect(typeof a.body === "string" ? a.text.slice(0, 60) : a.body).toEqual({ error: "cleanup_failed" });
          expect(a.cache, "cache-control").toContain("no-store");
          expect(present(f), "the done file is still there").toBe(true);
          expect(present(orphan), "the old orphan is still there (nothing is deleted after listClinicIds fails)").toBe(true);
          const logged = await until(() => cleanupLines(env.server).includes("[audio-cleanup] run failed (42501)"), 5000);
          expect(logged, "the log line [audio-cleanup] run failed (42501)").toBe(true);

          const events = await waitEvents(env.ingest!, 1);
          expect(events, "exactly one cleanup event").toHaveLength(1);
          expect(events[0].message).toBe("audio-cleanup: run failed (42501)");
          expect(events[0].tags).toMatchObject({ job: "audio-cleanup", stage: "run", code: "42501" });
        } finally {
          await env.db.query(`GRANT SELECT ON clinics TO mada_app`);
        }

        expect200(await runCleanup(env.server));
        expect(present(f), "after the re-grant the file is gone").toBe(false);
        expect(present(orphan), "after the re-grant the old orphan is gone").toBe(false);
      }),
    ONE_TEST_MS,
  );

  it(
    "T17: safety bounds; a regular orphan is deleted, proving the run happened",
    () =>
      withCleanup(async (defer) => {
        const env = await fresh(defer);
        const outside = mkdtempSync(path.join(tmpdir(), "mada-t17-out-"));
        defer(() => rmSync(outside, { recursive: true, force: true }));
        const oldSec = (Date.now() - 8 * DAY) / 1000;
        const age = (p: string) => utimesSync(p, oldSec, oldSec);
        const ageLink = (p: string) => lutimesSync(p, oldSec, oldSec);

        const rid = uniq("r_t17");
        await addRecording(env.db, { clinic: "c1", rid, segs: [{ seq: 1, status: "done" }] });
        const ridDir = path.join(env.recordings, rid);

        // The regular old orphan that must be deleted.
        const orphan = put(env, rid, "9.webm", 8 * DAY);

        // A symlink in the recording dir to an old file outside recordings/.
        const outsideFile = path.join(outside, "linked.webm");
        writeFileSync(outsideFile, "outside");
        age(outsideFile);
        const fileLink = path.join(ridDir, "3.webm");
        symlinkSync(outsideFile, fileLink);
        ageLink(fileLink);

        // recordings/r_link: a symlink to an outside dir that holds an old 1.webm.
        const outsideDir = path.join(outside, "dir");
        mkdirSync(outsideDir);
        const outsideOne = path.join(outsideDir, "1.webm");
        writeFileSync(outsideOne, "outside");
        age(outsideOne);
        const dirLink = path.join(env.recordings, "r_link");
        symlinkSync(outsideDir, dirLink);
        ageLink(dirLink);

        // An old file inside a subdirectory of a recording dir.
        const sub = path.join(ridDir, "sub");
        mkdirSync(sub);
        const inSub = path.join(sub, "1.webm");
        writeFileSync(inSub, "x");
        age(inSub);
        age(sub);

        // An empty old recording dir.
        const emptyDir = path.join(env.recordings, uniq("empty"));
        mkdirSync(emptyDir);
        age(emptyDir);

        // dataDir/other.webm, and recordings/stray.webm.
        const other = path.join(env.dataDir, "other.webm");
        writeFileSync(other, "x");
        age(other);
        const stray = path.join(env.recordings, "stray.webm");
        writeFileSync(stray, "x");
        age(stray);

        const counts = expect200(await runCleanup(env.server));

        expect(counts.orphaned, "orphaned >= 1").toBeGreaterThanOrEqual(1);
        expect(counts.failed, "failed").toBe(0);
        expect(present(orphan), "the regular old orphan is deleted").toBe(false);
        const stays: [string, string][] = [
          ["the symlink in the recording dir", fileLink],
          ["that symlink's target", outsideFile],
          ["recordings/r_link", dirLink],
          ["the outside dir's 1.webm", outsideOne],
          ["the file inside the subdirectory", inSub],
          ["the subdirectory", sub],
          ["the empty old dir", emptyDir],
          ["the recording dir", ridDir],
          ["dataDir/other.webm", other],
          ["recordings/stray.webm", stray],
        ];
        for (const [label, p] of stays) expect(present(p), `${label} stays`).toBe(true);
      }),
    ONE_TEST_MS,
  );

  it(
    "T18: no row is written",
    () =>
      withCleanup(async (defer) => {
        const env = await fresh(defer);
        const rid = uniq("r_t18");
        await addRecording(env.db, {
          clinic: "c1",
          rid,
          segs: [
            { seq: 1, status: "done", text: "نص" },
            { seq: 2, status: "failed" },
            { seq: 3, status: "uploaded" },
          ],
        });
        const done = put(env, rid, "1.webm", DAY);
        const expired = put(env, rid, "2.webm", 8 * DAY);
        const kept = put(env, rid, "3.webm", DAY);
        const orphan = put(env, uniq("odir_t18"), "1.webm", 8 * DAY);
        const before = await snapshot(env.db);

        const counts = expect200(await runCleanup(env.server));

        expect(counts.done, "done >= 1").toBeGreaterThanOrEqual(1);
        expect(counts.expired, "expired >= 1").toBeGreaterThanOrEqual(1);
        expect(counts.orphaned, "orphaned >= 1").toBeGreaterThanOrEqual(1);
        expect([done, expired, orphan].map(present), "the done, expired and orphan files are gone").toEqual([false, false, false]);
        expect(present(kept), "the young kept file stays").toBe(true);
        expect(await snapshot(env.db), "patients, sessions, recordings and segments are identical").toEqual(before);
      }),
    ONE_TEST_MS,
  );

  it(
    "T19: audio expired by the cleanup, then retried, gives the message",
    () =>
      withCleanup(async (defer) => {
        const env = await fresh(defer);
        const rid = uniq("r_t19");
        await addRecording(env.db, { clinic: "c1", rid, segs: [{ seq: 1, status: "failed" }] });
        await env.db.query(`UPDATE segments SET error = 'عطل مؤقت' WHERE "recordingId" = $1`, [rid]);
        const f = put(env, rid, "1.webm", 8 * DAY);
        const owner = await signIn(env.server.base, env.db, { clinicId: "c1", role: "owner" });

        const counts = expect200(await runCleanup(env.server));
        expect(counts.expired, "expired").toBe(1);
        expect(present(f), "the file is gone").toBe(false);

        const res = await fetch(`${env.server.base}/api/recordings/${rid}/segments/1/retry`, {
          method: "POST",
          headers: { cookie: owner.cookie },
          signal: AbortSignal.timeout(30_000),
        });
        const body = (await res.json()) as unknown;
        expect(res.status, `retry status; body ${JSON.stringify(body)}`).toBe(410);
        expect(body).toEqual({ error: "audio_expired" });
        const row = (await env.db.query(`SELECT status, error FROM segments WHERE "recordingId" = $1 AND seq = 1`, [rid]))[0];
        expect(row.status).toBe("failed");
        expect(row.error).toBe(AUDIO_EXPIRED_MESSAGE);
      }),
    ONE_TEST_MS,
  );
});
