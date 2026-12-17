import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import {
  SERVER_START_MS,
  createTestDb,
  makeDataDir,
  migrate,
  signIn,
  startServer,
  testDatabaseUrl,
  withCleanup,
  type Server,
  type TestDb,
} from "./pg/harness.mjs";

// RO1–RO7 of #131 (read-only mode: a clinic whose subscription is read_only
// keeps reading everything and can't add to it), through `next start`,
// written before the implementation, in a separate session, from the approved
// spec (v3). PR 131-0 ships them with no app code. RI1, RI2 and AI1 are in
// read-only-inventory.test.ts and audit-inventory.test.ts; RC1–RC3 are in
// pg-read-only-client.test.ts.
//
// What is red on main by design, until 131a merges, and why:
//  - RO1: POST /api/patients answers 201, not 403 (and every other refused
//    handler answers its normal answer, with no `message`).
//  - RO2: the invalid-JSON POSTs answer 400 and the unknown-id ones 404, not
//    403 clinic_read_only; the empty segment PUT answers 400.
//  - RO5: the first POST after the flip to read_only answers 201, not 403.
//  - RO6: o1, whose clinic is read_only, gets 201 from POST /api/patients.
//  - RO7: with c1's subscription row deleted, POST /api/patients answers 201,
//    not 500.
// Green on main by design, and they must stay green: RO3 (the open writes
// still work in read-only; it guards against over-gating), RO4 (read-only
// hides and deletes nothing), and the snapshot self-check.
//
// The tests import no app code: everything goes through HTTP or SQL. Each
// server test starts one server on its own copy of a database migrated once
// in this file, with ANTHROPIC_API_KEY, RAILWAY_ENVIRONMENT_NAME and
// SENTRY_DEBUG_ROUTE set to empty strings (which win over any env file),
// transcription pinned to the OpenAI provider with a fake key and a base URL
// that points at a stub answering 500 (so segments fail fast, as in
// pg-stt-queue-once), and an ffmpeg path that doesn't exist (so the silence
// gate is skipped on every machine). Every request sets its own X-Real-IP and
// sends no Origin.
//
// A "flip" is the founder's hand edit as admin, in one transaction:
// set_config('mada.subscription_cause', 'founder', true), then UPDATE
// subscriptions SET status, reason. A "snapshot" is every public table except
// schema_migrations, auth_sessions, login_codes and login_events, as sorted
// row::text, plus a recursive walk of the data directory (relative path, size
// and sha256 of each file; the harness's `listDataDir` lists top-level names
// only, so it isn't used). Before a snapshot is compared, every segment is in
// `done` or `failed`.
//
// The helpers follow pg-gate.test.ts, and nothing is shared.

/** One server on a template copy: the first test in a run also pays for the migrating server start. */
const ONE_SERVER_MS = 2 * SERVER_START_MS + 120_000;
/** A test with no server of its own: the template build still runs once. */
const NO_SERVER_MS = SERVER_START_MS + 120_000;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const C2_NAME = "عيادة الاختبار الثانية";
const FLIP_REASON = "اختبار";

// The exact strings of spec v3 D3 and D9, copied byte for byte.
const REFUSED = "لا يمكن تنفيذ هذا الإجراء لأن العيادة في وضع القراءة فقط.";
const REFUSAL = { error: "clinic_read_only", message: REFUSED };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Row = Record<string, unknown>;
type Defer = (cleanup: () => unknown) => void;

/** A template copy: its app URL, its owner URL, and one statement as admin. */
type Db = {
  name: string;
  /** `mada_app` on it. */
  url: string;
  /** The admin on it. */
  ownerUrl: string;
  /** One statement as admin, on its own connection. */
  query: (sql: string, params?: unknown[]) => Promise<Row[]>;
};

/* ─── Databases ────────────────────────────────────────────────────────── */

/** Runs one statement on its own connection. */
async function runOn(connectionString: string, sql: string, params?: unknown[]): Promise<Row[]> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    return (await client.query(sql, params)).rows as Row[];
  } finally {
    await client.end();
  }
}

/** The one database a server migrates in this file; every test's database is a copy of it. */
let template: Promise<TestDb> | undefined;

/** A fresh database migrated by one server start. Built once, by the first test that needs it. */
function migratedTemplate(): Promise<TestDb> {
  template ??= (async () => {
    const db = await createTestDb();
    try {
      await withCleanup(async (defer) => {
        const dataDir = makeDataDir();
        defer(() => rmSync(dataDir, { recursive: true, force: true }));
        const server = await startServer({ dataDir, env: { DATABASE_URL: db.url } });
        defer(server.stop);
        await migrate(server.base);
      });
    } catch (e) {
      await db.drop();
      throw e;
    }
    return db;
  })();
  return template;
}

/** A copy of `db` (CREATE DATABASE … TEMPLATE): schema, grants, policies and rows. */
async function copyOf(db: TestDb, suffix: string): Promise<Db & { drop: () => Promise<unknown> }> {
  const admin = testDatabaseUrl();
  const name = `${db.name}_${suffix}`;
  // A connection that has just closed can still hold the template for a
  // moment (55006: "being accessed by other users").
  for (let tries = 0; ; tries++) {
    try {
      await runOn(admin, `CREATE DATABASE ${name} TEMPLATE ${db.name}`);
      break;
    } catch (e) {
      if ((e as { code?: string }).code !== "55006" || tries >= 20) throw e;
      await sleep(250);
    }
  }
  const withName = (url: string) => {
    const u = new URL(url);
    u.pathname = `/${name}`;
    return u.href;
  };
  const ownerUrl = withName(db.ownerUrl);
  return {
    name,
    url: withName(db.url),
    ownerUrl,
    query: (sql, params) => runOn(ownerUrl, sql, params),
    drop: () => runOn(admin, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`),
  };
}

/** A template copy with clinic c2 added as admin (c1 exists from 0002; each clinic has a subscription). */
async function fixtureDb(defer: Defer, tag: string): Promise<Db> {
  const db = await copyOf(await migratedTemplate(), tag);
  defer(db.drop);
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, ["c2", C2_NAME, CREATED_AT]);
  return db;
}

/** As admin: a therapist of c1 (`deactivated`: with a deactivation stamp). */
async function addTherapist(db: Db, id: string, opts: { deactivated?: boolean; phone?: string } = {}) {
  await db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, $2, $3, $4, $5)`, [
    id,
    `معالج ${id}`,
    opts.phone ?? null,
    `${id}@ro.test`,
    CREATED_AT,
  ]);
  await db.query(
    `INSERT INTO memberships(staff_id, clinic_id, role, "createdAt", deactivated_at) VALUES ($1, 'c1', 'therapist', $2, $3)`,
    [id, CREATED_AT, opts.deactivated ? CREATED_AT : null],
  );
}

/**
 * The founder's hand edit, as admin, in one transaction: cause `founder`, then
 * the new status with a reason. `extra` is more SET clauses, such as the plan
 * an `active` or `past_due` status needs.
 */
async function flip(db: Db, clinicId: string, status: string, extra = "") {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
    await client.query(`UPDATE subscriptions SET status = $1, reason = $2${extra} WHERE clinic_id = $3`, [status, FLIP_REASON, clinicId]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/** The clinic's status, as admin. */
async function statusOf(db: Db, clinicId: string): Promise<unknown> {
  return (await db.query(`SELECT status FROM subscriptions WHERE clinic_id = $1`, [clinicId]))[0]?.status ?? null;
}

/* ─── The server and the provider stub ─────────────────────────────────── */

/** A stand-in for the transcription provider that answers 500 to everything and counts requests. */
function startStub() {
  let hits = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      hits += 1;
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "stub" } }));
    });
  });
  return new Promise<{ url: string; hits: () => number; close: () => Promise<void> }>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        hits: () => hits,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

type Started = Server & { stubHits: () => number };

/** `next start` on `db` as the app role, with the provider stub, no model key and an ffmpeg that doesn't exist. */
async function startOn(db: Db, defer: Defer): Promise<Started> {
  const stub = await startStub();
  defer(stub.close);
  const dataDir = makeDataDir();
  defer(() => rmSync(dataDir, { recursive: true, force: true }));
  const server = await startServer({
    dataDir,
    env: {
      DATABASE_URL: db.url,
      DATABASE_OWNER_URL: db.ownerUrl,
      ANTHROPIC_API_KEY: "",
      RAILWAY_ENVIRONMENT_NAME: "",
      SENTRY_DEBUG_ROUTE: "",
      MADA_CLINIC_ID: undefined,
      MADA_STT: "openai",
      OPENAI_API_KEY: "test-key-not-real",
      OPENAI_BASE_URL: stub.url,
      FFMPEG_PATH: "/nonexistent/mada-test/ffmpeg",
    },
  });
  defer(server.stop);
  return { ...server, stubHits: stub.hits };
}

type Answer = {
  status: number;
  text: string;
  json: unknown;
  contentType: string | null;
  headers: Headers;
  setCookies: string[];
};

/** A fresh X-Real-IP for each request: no two requests share an address. */
let ipCount = 0;
function nextIp(): Record<string, string> {
  ipCount++;
  return { "X-Real-IP": `10.131.${Math.floor(ipCount / 250)}.${(ipCount % 250) + 1}` };
}

/**
 * One request with a fresh address and the given cookie (or none), as
 * `redirect: "manual"`. `body` is sent as JSON (a string as it is); `raw` as
 * octet-stream bytes. Times out rather than hanging.
 */
async function call(
  server: Server,
  method: string,
  urlPath: string,
  cookie: string | null,
  body?: unknown,
  raw?: Uint8Array,
): Promise<Answer> {
  const headers: Record<string, string> = { ...nextIp() };
  if (cookie !== null) headers.Cookie = cookie;
  let payload: string | Uint8Array | undefined;
  if (raw !== undefined) {
    headers["content-type"] = "application/octet-stream";
    payload = raw;
  } else if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = typeof body === "string" ? body : JSON.stringify(body);
  }
  let res: Response;
  try {
    res = await fetch(server.base + urlPath, {
      method,
      headers,
      body: payload as BodyInit | undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    throw new Error(`${method} ${urlPath} got no response within 15000 ms: ${(e as Error).message}`);
  }
  const text = await res.text();
  const contentType = res.headers.get("content-type");
  let json: unknown = undefined;
  if ((contentType ?? "").includes("application/json")) {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  return { status: res.status, text, json, contentType, headers: res.headers, setCookies: res.headers.getSetCookie() };
}

/** An answer's status and body text; a long body is cut short. */
const told = (a: Answer) => ({ status: a.status, body: a.text.length > 200 ? `${a.text.slice(0, 200)}…` : a.text });

/** The fields the setup steps read from the clinic API's answers. */
type Loose = { id: string; patient: { id: string }; session: { id: string; handoutToken: string } };

/** A request that must answer `status` (a setup step, not a check): returns its JSON. */
async function must(server: Server, method: string, url: string, cookie: string | null, status: number, body?: unknown, raw?: Uint8Array) {
  const a = await call(server, method, url, cookie, body, raw);
  if (a.status !== status) throw new Error(`setup: ${method} ${url} answered ${JSON.stringify(told(a))}, not ${status}`);
  return a.json as Loose;
}

const AUDIO = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4, 5, 6, 7, 8]);
const DIALOGUE = "المريض يشكو من ألم في أسفل الظهر منذ أسبوعين ويزداد عند الجلوس الطويل";
const EXERCISE = { "back-bridge": { ar: "تمرين", en: "Bridge", desc: "", url: "", source: "case" } };

/* ─── The code flow ────────────────────────────────────────────────────── */

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The codes in the `[login-code] to=X code=<8 digits>` lines so far, in order. */
const codeLines = (server: Server, to: string) => {
  const pattern = new RegExp(`^\\[login-code\\] to=${escapeRegExp(to)} code=(\\d{8})$`);
  return server
    .log()
    .split(/\r?\n/)
    .map((line) => pattern.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => m[1]);
};

/** Signs X in through the real code flow (log sender): the Cookie header value of the one session cookie. */
async function signInByCode(server: Server, phone: string): Promise<string> {
  const before = codeLines(server, phone).length;
  const asked = await call(server, "POST", "/api/auth/code", null, { identifier: phone });
  if (asked.status !== 200) throw new Error(`signInByCode: POST /api/auth/code answered ${JSON.stringify(told(asked))}, not 200`);
  const deadline = Date.now() + 5000;
  while (codeLines(server, phone).length < before + 1) {
    if (Date.now() > deadline) throw new Error(`signInByCode: no "[login-code] to=${phone}" line after 5 s`);
    await sleep(50);
  }
  const found = codeLines(server, phone);
  const check = await call(server, "POST", "/api/auth/code/check", null, { identifier: phone, code: found[found.length - 1] });
  const values = check.setCookies
    .map((header) => header.split(";")[0].trim())
    .filter((pair) => pair.startsWith("mada_session=") && pair.length > "mada_session=".length);
  if (check.status !== 200 || values.length !== 1) {
    throw new Error(`signInByCode: POST /api/auth/code/check answered ${JSON.stringify(told(check))} with ${values.length} cookie(s)`);
  }
  return values[0];
}

/* ─── Snapshots ────────────────────────────────────────────────────────── */

const SNAPSHOT_SKIPS = ["schema_migrations", "auth_sessions", "login_codes", "login_events"];
const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

type Snapshot = {
  /** Table name to its rows as sorted row::text. */
  tables: Record<string, string[]>;
  /** Relative path (with `/`) to `<size>:<sha256>` of every file under the data directory. */
  files: Record<string, string>;
};

/** Every file under `dir`, recursively: relative path, size and sha256. A missing directory has none. */
function walkDataDir(dir: string, rel = ""): Record<string, string> {
  const out: Record<string, string> = {};
  let entries;
  try {
    entries = readdirSync(path.join(dir, rel), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const name = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(out, walkDataDir(dir, name));
    else if (entry.isFile()) {
      const bytes = readFileSync(path.join(dir, name));
      out[name] = `${bytes.byteLength}:${createHash("sha256").update(bytes).digest("hex")}`;
    }
  }
  return out;
}

async function snapshot(db: Db, dataDir: string): Promise<Snapshot> {
  const names = (
    await db.query(
      `SELECT table_name AS name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`,
    )
  )
    .map((r) => r.name as string)
    .filter((name) => !SNAPSHOT_SKIPS.includes(name));
  const tables: Record<string, string[]> = {};
  for (const name of names) {
    tables[name] = (await db.query(`SELECT t::text AS r FROM ${quoteIdent(name)} t ORDER BY 1`)).map((r) => r.r as string);
  }
  return { tables, files: walkDataDir(dataDir) };
}

type Diff = {
  /** Only the tables whose rows differ. */
  tables: Record<string, { added: string[]; removed: string[] }>;
  files: { added: string[]; removed: string[]; changed: string[] };
};

/** Rows of `a` not in `b`, counting duplicates. */
function minus(a: string[], b: string[]): string[] {
  const left = new Map<string, number>();
  for (const x of b) left.set(x, (left.get(x) ?? 0) + 1);
  const out: string[] = [];
  for (const x of a) {
    const n = left.get(x) ?? 0;
    if (n > 0) left.set(x, n - 1);
    else out.push(x);
  }
  return out;
}

function diffOf(before: Snapshot, after: Snapshot): Diff {
  const tables: Diff["tables"] = {};
  for (const name of new Set([...Object.keys(before.tables), ...Object.keys(after.tables)])) {
    const added = minus(after.tables[name] ?? [], before.tables[name] ?? []);
    const removed = minus(before.tables[name] ?? [], after.tables[name] ?? []);
    if (added.length > 0 || removed.length > 0) tables[name] = { added, removed };
  }
  const paths = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  const files: Diff["files"] = { added: [], removed: [], changed: [] };
  for (const p of [...paths].sort()) {
    if (!(p in before.files)) files.added.push(p);
    else if (!(p in after.files)) files.removed.push(p);
    else if (before.files[p] !== after.files[p]) files.changed.push(p);
  }
  return { tables, files };
}

const NO_DIFF: Diff = { tables: {}, files: { added: [], removed: [], changed: [] } };

/** Waits until every segment is `done` or `failed` and has stayed so for 1.5 s; throws after 60 s. */
async function settle(db: Db) {
  const deadline = Date.now() + 60_000;
  let quietSince: number | null = null;
  for (;;) {
    const [{ n }] = await db.query(`SELECT count(*)::int AS n FROM segments WHERE status NOT IN ('done', 'failed')`);
    if (n === 0) {
      quietSince ??= Date.now();
      if (Date.now() - quietSince >= 1500) return;
    } else {
      quietSince = null;
    }
    if (Date.now() > deadline) throw new Error(`settle: ${n} segment(s) still not done or failed after 60 s`);
    await sleep(200);
  }
}

/** A test's steps, in order, each with what it gave and what the spec says it gives; `verify` compares them all at once. */
function steps() {
  const actual: Record<string, unknown> = {};
  const expected: Record<string, unknown> = {};
  let n = 0;
  return {
    note(label: string, got: unknown, want: unknown) {
      const key = `${String(++n).padStart(2, "0")}. ${label}`;
      actual[key] = got;
      expected[key] = want;
    },
    verify(message?: string) {
      expect(actual, message).toEqual(expected);
    },
  };
}

/* ─── The eleven refused handlers ──────────────────────────────────────── */

type Req = { label: string; method: string; url: string; cookie: string | null; body?: unknown; raw?: Uint8Array };

type Ids = { patient: string; session: string; recording: string; reactivate: string };

/**
 * A valid request to each of D4's 11 refused handlers, as spec v3's RO1 sends
 * them after the flip: the owner for the staff routes and a new patient and
 * session, the therapist for consent, a recording and its segments. The
 * segment PUT uses seq 1, which doesn't exist yet, so a leaked write creates a
 * new file. With `owner` and `therapist` null, the same requests are signed out.
 */
function eleven(ids: Ids, owner: string | null, therapist: string | null): Req[] {
  return [
    { label: "POST /api/patients", method: "POST", url: "/api/patients", cookie: owner, body: { name: "مريض جديد", caseKey: "back" } },
    { label: "POST /api/sessions", method: "POST", url: "/api/sessions", cookie: owner, body: { patientId: ids.patient } },
    { label: "POST /api/sessions/x/consent", method: "POST", url: `/api/sessions/${ids.session}/consent`, cookie: therapist },
    {
      label: "POST /api/recordings",
      method: "POST",
      url: "/api/recordings",
      cookie: therapist,
      body: { sessionId: ids.session, mime: "audio/webm;codecs=opus" },
    },
    {
      label: "PUT /api/recordings/x/segments/x",
      method: "PUT",
      url: `/api/recordings/${ids.recording}/segments/1`,
      cookie: therapist,
      raw: AUDIO,
    },
    {
      label: "POST /api/recordings/x/segments/x/retry",
      method: "POST",
      url: `/api/recordings/${ids.recording}/segments/0/retry`,
      cookie: therapist,
    },
    {
      label: "POST /api/sessions/x/suggest",
      method: "POST",
      url: `/api/sessions/${ids.session}/suggest`,
      cookie: owner,
      body: { dialogue: DIALOGUE },
    },
    { label: "POST /api/report", method: "POST", url: "/api/report", cookie: owner, body: { pkg: "حزمة الصياغة" } },
    { label: "POST /api/exercises", method: "POST", url: "/api/exercises", cookie: owner, body: { query: "تقوية عضلات الظهر" } },
    {
      label: "POST /api/staff",
      method: "POST",
      url: "/api/staff",
      cookie: owner,
      body: { name: "معالج جديد", identifier: "new-therapist@ro.test" },
    },
    { label: "POST /api/staff/x/reactivate", method: "POST", url: `/api/staff/${ids.reactivate}/reactivate`, cookie: owner },
  ];
}

const send = (server: Server, r: Req) => call(server, r.method, r.url, r.cookie, r.body, r.raw);

/* ─── A running clinic ─────────────────────────────────────────────────── */

type Clinic = {
  db: Db;
  server: Started;
  /** o1 (owner of c1) and t1 (a therapist of c1): their Cookie header values. */
  o1: string;
  t1: string;
};

/** A database, a server, and o1 and t1 signed in to c1. */
async function startClinic(defer: Defer, tag: string): Promise<Clinic> {
  const db = await fixtureDb(defer, tag);
  const server = await startOn(db, defer);
  const o1 = (await signIn(server.base, db, { clinicId: "c1", role: "owner" })).cookie;
  const t1 = (await signIn(server.base, db, { clinicId: "c1", role: "therapist" })).cookie;
  return { db, server, o1, t1 };
}

/**
 * RO1's setup, before the flip: patient P, draft D (with a non-empty dialogue
 * and consent) and recording R with segment 0, settled.
 */
async function seedVoice({ db, server, o1 }: Clinic) {
  const patient: string = (await must(server, "POST", "/api/patients", o1, 201, { name: "مريض اختبار", caseKey: "back" })).patient.id;
  const session = (await must(server, "POST", "/api/sessions", o1, 201, { patientId: patient })).session;
  await must(server, "PATCH", `/api/sessions/${session.id}`, o1, 200, { dialogue: DIALOGUE });
  await must(server, "POST", `/api/sessions/${session.id}/consent`, o1, 200);
  const recording: string = (await must(server, "POST", "/api/recordings", o1, 201, { sessionId: session.id, mime: "audio/webm;codecs=opus" })).id;
  await must(server, "PUT", `/api/recordings/${recording}/segments/0`, o1, 200, undefined, AUDIO);
  await settle(db);
  return { patient, session: session.id as string, token: session.handoutToken as string, recording };
}

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("read-only mode, through next start (#131)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "snapshot self-check: a snapshot sees an admin insert, an admin update and a written file, and two back-to-back snapshots are equal",
    () =>
      withCleanup(async (defer) => {
        // Guards RO1, RO2 and RO4: a snapshot that can't see a change would
        // make their "nothing changed" green for the wrong reason. Green on
        // main by design.
        const db = await fixtureDb(defer, "snap");
        const dataDir = makeDataDir();
        defer(() => rmSync(dataDir, { recursive: true, force: true }));

        const base = await snapshot(db, dataDir);
        const again = await snapshot(db, dataDir);
        expect(diffOf(base, again), "two back-to-back snapshots").toEqual(NO_DIFF);

        await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('c9', 'عيادة جديدة', $1)`, [CREATED_AT]);
        const afterInsert = await snapshot(db, dataDir);
        expect(Object.keys(diffOf(base, afterInsert).tables), "tables that differ after an admin insert").toContain("clinics");

        await db.query(`UPDATE clinics SET name = 'اسم جديد' WHERE id = 'c1'`);
        const afterUpdate = await snapshot(db, dataDir);
        const updated = diffOf(afterInsert, afterUpdate).tables.clinics;
        expect({ added: updated?.added.length, removed: updated?.removed.length }, "clinics rows after an admin update").toEqual({
          added: 1,
          removed: 1,
        });

        mkdirSync(path.join(dataDir, "recordings", "r_x"), { recursive: true });
        writeFileSync(path.join(dataDir, "recordings", "r_x", "1.webm"), AUDIO);
        const afterFile = await snapshot(db, dataDir);
        expect(diffOf(afterUpdate, afterFile).files, "files after a file is written").toEqual({
          added: ["recordings/r_x/1.webm"],
          removed: [],
          changed: [],
        });
      }),
    NO_SERVER_MS,
  );

  it(
    "RO1: with c1 read_only, each of the 11 refused handlers answers 403 with the exact body and no-store, and changes no row and no file",
    () =>
      withCleanup(async (defer) => {
        // Done-when "every refused write is refused on the server with a clear
        // Arabic reason and changes nothing" (D3, D4).
        // On main POST /api/patients answers 201.
        const clinic = await startClinic(defer, "ro1");
        const { db, server, o1, t1 } = clinic;
        await addTherapist(db, "t8", { deactivated: true });
        await addTherapist(db, "t9", { deactivated: true });
        const { patient, session, recording } = await seedVoice(clinic);

        // Controls, before the flip: a valid request to each refused handler
        // gets its normal answer. They run on their own patient, session and
        // recording, and before the snapshot.
        const p2: string = (await must(server, "POST", "/api/patients", o1, 201, { name: "مريض ثان", caseKey: "back" })).patient.id;
        const s2: string = (await must(server, "POST", "/api/sessions", o1, 201, { patientId: p2 })).session.id;
        await must(server, "PATCH", `/api/sessions/${s2}`, o1, 200, { dialogue: DIALOGUE });
        const controlAnswers: Record<string, number> = {};
        const control = async (label: string, r: Req) => {
          controlAnswers[label] = (await send(server, r)).status;
        };
        await control("POST /api/patients", { label: "", method: "POST", url: "/api/patients", cookie: o1, body: { name: "مريض ثالث", caseKey: "back" } });
        await control("POST /api/sessions", { label: "", method: "POST", url: "/api/sessions", cookie: o1, body: { patientId: p2 } });
        await control("POST /api/sessions/x/consent", { label: "", method: "POST", url: `/api/sessions/${s2}/consent`, cookie: t1 });
        const r2Answer = await call(server, "POST", "/api/recordings", t1, { sessionId: s2, mime: "audio/webm;codecs=opus" });
        controlAnswers["POST /api/recordings"] = r2Answer.status;
        const r2 = (r2Answer.json as { id?: string } | undefined)?.id ?? "r_none";
        await control("PUT /api/recordings/x/segments/x", {
          label: "",
          method: "PUT",
          url: `/api/recordings/${r2}/segments/0`,
          cookie: t1,
          raw: AUDIO,
        });
        await settle(db);
        await control("POST /api/recordings/x/segments/x/retry", {
          label: "",
          method: "POST",
          url: `/api/recordings/${recording}/segments/0/retry`,
          cookie: t1,
        });
        await settle(db);
        await control("POST /api/sessions/x/suggest", {
          label: "",
          method: "POST",
          url: `/api/sessions/${session}/suggest`,
          cookie: o1,
          body: { dialogue: DIALOGUE },
        });
        await control("POST /api/report", { label: "", method: "POST", url: "/api/report", cookie: o1, body: { pkg: "حزمة" } });
        await control("POST /api/exercises", { label: "", method: "POST", url: "/api/exercises", cookie: o1, body: { query: "تقوية" } });
        await control("POST /api/staff", {
          label: "",
          method: "POST",
          url: "/api/staff",
          cookie: o1,
          body: { name: "معالج ضابط", identifier: "control-therapist@ro.test" },
        });
        await control("POST /api/staff/x/reactivate", { label: "", method: "POST", url: "/api/staff/t8/reactivate", cookie: o1 });

        // The flip, the first snapshot, and the 11 requests.
        await flip(db, "c1", "read_only");
        const s0 = await snapshot(db, server.dataDir);
        const hits0 = server.stubHits();

        const ids: Ids = { patient, session, recording, reactivate: "t9" };
        const refused: Record<string, unknown> = {};
        for (const r of eleven(ids, o1, t1)) {
          const a = await send(server, r);
          refused[r.label] = { status: a.status, body: a.json, "Cache-Control": a.headers.get("cache-control") };
        }
        await settle(db);
        const s1 = await snapshot(db, server.dataDir);

        const s = steps();
        s.note("the controls, before the flip", controlAnswers, {
          "POST /api/patients": 201,
          "POST /api/sessions": 201,
          "POST /api/sessions/x/consent": 200,
          "POST /api/recordings": 201,
          "PUT /api/recordings/x/segments/x": 200,
          "POST /api/recordings/x/segments/x/retry": 200,
          "POST /api/sessions/x/suggest": 502,
          "POST /api/report": 503,
          "POST /api/exercises": 503,
          "POST /api/staff": 201,
          "POST /api/staff/x/reactivate": 200,
        });
        s.note("c1's status", await statusOf(db, "c1"), "read_only");
        s.note(
          "the 11 refused handlers after the flip",
          refused,
          Object.fromEntries(
            eleven(ids, o1, t1).map((r) => [r.label, { status: 403, body: REFUSAL, "Cache-Control": "no-store" }]),
          ),
        );
        s.note("rows and files changed since the flip", diffOf(s0, s1), NO_DIFF);
        s.note("provider calls since the flip", server.stubHits() - hits0, 0);
        s.verify();
      }),
    ONE_SERVER_MS,
  );

  it(
    "RO2: with c1 read_only the gate comes before reading the body and before any lookup, after the sign-in and the owner checks",
    () =>
      withCleanup(async (defer) => {
        // D3's order: 401 signed_out, then 403 forbidden for a therapist on a
        // staff route, then the gate, before the body, any 400 or 404, any
        // model call, any write.
        // On main the invalid JSON answers 400, the unknown ids 404 and the
        // empty segment 400.
        const clinic = await startClinic(defer, "ro2");
        const { db, server, o1, t1 } = clinic;
        await addTherapist(db, "t9", { deactivated: true });
        const patient: string = (await must(server, "POST", "/api/patients", o1, 201, { name: "مريض اختبار", caseKey: "back" })).patient.id;
        const session: string = (await must(server, "POST", "/api/sessions", o1, 201, { patientId: patient })).session.id;
        await must(server, "POST", `/api/sessions/${session}/consent`, o1, 200);
        const recording: string = (await must(server, "POST", "/api/recordings", o1, 201, { sessionId: session, mime: "audio/webm" })).id;

        await flip(db, "c1", "read_only");
        const s0 = await snapshot(db, server.dataDir);

        const verdict = async (r: Req) => {
          const a = await send(server, r);
          return { status: a.status, body: a.json };
        };
        const BAD_JSON = "{ not json";
        const ids: Ids = { patient, session, recording, reactivate: "t9" };
        const blocked = { status: 403, body: REFUSAL };

        const s = steps();
        // (a) Invalid JSON.
        for (const [method, url, cookie] of [
          ["POST", "/api/patients", o1],
          ["POST", "/api/sessions", o1],
          ["POST", "/api/staff", o1],
          ["POST", "/api/report", o1],
          ["POST", "/api/exercises", o1],
          ["POST", "/api/recordings", o1],
        ] as const) {
          s.note(`(a) ${method} ${url} with invalid JSON`, await verdict({ label: "", method, url, cookie, body: BAD_JSON }), blocked);
        }
        // (b) Unknown ids.
        s.note("(b) consent on an unknown session", await verdict({ label: "", method: "POST", url: "/api/sessions/nope/consent", cookie: t1 }), blocked);
        s.note(
          "(b) suggest on an unknown session",
          await verdict({ label: "", method: "POST", url: "/api/sessions/nope/suggest", cookie: o1, body: { dialogue: DIALOGUE } }),
          blocked,
        );
        s.note(
          "(b) a segment PUT to an unknown recording",
          await verdict({ label: "", method: "PUT", url: "/api/recordings/nope/segments/0", cookie: t1, raw: AUDIO }),
          blocked,
        );
        s.note(
          "(b) a retry on an unknown recording",
          await verdict({ label: "", method: "POST", url: "/api/recordings/nope/segments/0/retry", cookie: t1 }),
          blocked,
        );
        s.note(
          "(b) reactivating an unknown account",
          await verdict({ label: "", method: "POST", url: "/api/staff/nope/reactivate", cookie: o1 }),
          blocked,
        );
        s.note(
          "(b) a new recording for an unknown session",
          await verdict({ label: "", method: "POST", url: "/api/recordings", cookie: t1, body: { sessionId: "nope", mime: "audio/webm" } }),
          blocked,
        );
        // (c) An empty segment body.
        s.note(
          "(c) an empty segment PUT body",
          await verdict({ label: "", method: "PUT", url: `/api/recordings/${recording}/segments/1`, cookie: t1, raw: new Uint8Array(0) }),
          blocked,
        );
        // (d) No cookie: 401 signed_out on all 11.
        for (const r of eleven(ids, null, null)) {
          s.note(`(d) ${r.label}, no cookie`, await verdict(r), { status: 401, body: { error: "signed_out" } });
        }
        // (e) A therapist on the staff routes.
        for (const r of eleven(ids, t1, t1).filter((x) => x.url.startsWith("/api/staff"))) {
          s.note(`(e) ${r.label} as a therapist`, await verdict(r), { status: 403, body: { error: "forbidden" } });
        }
        s.note("rows and files changed since the flip", diffOf(s0, await snapshot(db, server.dataDir)), NO_DIFF);
        s.verify();
      }),
    ONE_SERVER_MS,
  );

  it(
    "RO3: with c1 read_only the open writes still work: editing and finishing a draft, deactivating staff, the handout log, and appointments, invoices and inventory",
    () =>
      withCleanup(async (defer) => {
        // Guards against over-gating (D4, D5). Green on main by design, and
        // it must stay green.
        const { db, server, o1 } = await startClinic(defer, "ro3");
        await addTherapist(db, "t1b");
        const patient: string = (await must(server, "POST", "/api/patients", o1, 201, { name: "مريض اختبار", caseKey: "back" })).patient.id;
        const created = (await must(server, "POST", "/api/sessions", o1, 201, { patientId: patient })).session;
        const session: string = created.id;
        const token: string = created.handoutToken;
        await must(server, "PATCH", `/api/sessions/${session}`, o1, 200, { dialogue: DIALOGUE, selected: EXERCISE });

        await flip(db, "c1", "read_only");

        const counts = async () => ({
          audit: Object.fromEntries(
            (await db.query(`SELECT kind, count(*)::int AS n FROM audit_events WHERE patient_id = $1 GROUP BY kind ORDER BY kind`, [patient])).map(
              (r) => [r.kind as string, r.n as number],
            ),
          ),
          invoices: (await db.query(`SELECT count(*)::int AS n FROM invoices WHERE "patientId" = $1`, [patient]))[0].n as number,
          adherence: (await db.query(`SELECT count(*)::int AS n FROM adherence WHERE "sessionId" = $1`, [session]))[0].n as number,
        });
        const before = await counts();

        const s = steps();
        // The draft: PATCH with dx, then finish, then a second PATCH.
        const patched = await call(server, "PATCH", `/api/sessions/${session}`, o1, { dx: "تشخيص معتمد" });
        s.note("PATCH the draft with dx", patched.status, 200);
        s.note("the row's dx", (await db.query(`SELECT dx FROM sessions WHERE id = $1`, [session]))[0].dx, "تشخيص معتمد");
        s.note("audit rows added by the PATCH", (await counts()).audit.diagnosis_changed ?? 0, (before.audit.diagnosis_changed ?? 0) + 1);

        const handout = await call(server, "POST", `/api/handout/${token}/log`, null, { exIdx: 0, done: true });
        s.note("the handout log", { status: handout.status, ok: (handout.json as { ok?: boolean } | undefined)?.ok }, { status: 200, ok: true });
        s.note("adherence rows of D", (await counts()).adherence, before.adherence + 1);

        const finished = await call(server, "POST", `/api/sessions/${session}/finish`, o1);
        s.note("finish the draft", finished.status, 200);
        s.note("the session's status", (await db.query(`SELECT status FROM sessions WHERE id = $1`, [session]))[0].status, "final");
        const after = await counts();
        s.note("invoices added by the finish", after.invoices, before.invoices + 1);
        s.note("session_finished audit rows", after.audit.session_finished ?? 0, (before.audit.session_finished ?? 0) + 1);
        const again = await call(server, "PATCH", `/api/sessions/${session}`, o1, { dx: "تعديل آخر" });
        s.note("a second PATCH, after the finish", { status: again.status, body: again.json }, { status: 409, body: { error: "not_draft" } });

        // Deactivation.
        const deactivated = await call(server, "POST", "/api/staff/t1b/deactivate", o1);
        s.note("deactivate t1b", { status: deactivated.status, body: deactivated.json }, { status: 200, body: { ok: true } });
        s.note(
          "t1b's membership is deactivated",
          (await db.query(`SELECT deactivated_at IS NOT NULL AS off FROM memberships WHERE staff_id = 't1b'`))[0].off,
          true,
        );

        // Appointments.
        const appt = await call(server, "POST", "/api/appointments", o1, { patientId: patient, date: "2026-12-20", time: "08:30", type: "متابعة" });
        s.note("POST an appointment", appt.status, 201);
        const apptId = (appt.json as { appointment?: { id?: string } } | undefined)?.appointment?.id ?? "none";
        s.note("PATCH the appointment", (await call(server, "PATCH", `/api/appointments/${apptId}`, o1, { status: "حضر" })).status, 200);
        s.note("the appointment's status", (await db.query(`SELECT status FROM appointments WHERE id = $1`, [apptId]))[0]?.status, "حضر");

        // Invoices.
        const inv = await call(server, "POST", "/api/invoices", o1, { patientId: patient, desc: "جلسة", amount: 150.5 });
        s.note("POST an invoice", inv.status, 201);
        const invId = (inv.json as { invoice?: { id?: string } } | undefined)?.invoice?.id ?? "none";
        s.note("PATCH the invoice paid", (await call(server, "PATCH", `/api/invoices/${invId}`, o1, { paid: true })).status, 200);
        s.note("the invoice's paid flag", (await db.query(`SELECT paid FROM invoices WHERE id = $1`, [invId]))[0]?.paid, 1);

        // Inventory.
        const item = await call(server, "POST", "/api/inventory", o1, { name: "شاش" });
        s.note("POST an inventory item", item.status, 201);
        const itemId = (item.json as { item?: { id?: string } } | undefined)?.item?.id ?? "none";
        s.note("PATCH the item by 1", (await call(server, "PATCH", `/api/inventory/${itemId}`, o1, { delta: 1 })).status, 200);
        s.note("the item's qty", (await db.query(`SELECT qty FROM inventory WHERE id = $1`, [itemId]))[0]?.qty, 1);

        s.note("c1's status, still", await statusOf(db, "c1"), "read_only");
        s.verify();
      }),
    ONE_SERVER_MS,
  );

  it(
    "RO4: read-only hides and deletes nothing: the 14 reads answer as before, the handout opens, only audit rows and the one subscription change are added, and a therapist can still sign in",
    () =>
      withCleanup(async (defer) => {
        // D4's 14 reads, D6. Green on main by design (a guard).
        const clinic = await startClinic(defer, "ro4");
        const { db, server, o1 } = clinic;
        await addTherapist(db, "t5", { phone: "+966500000131" });
        const { patient, session, token, recording } = await seedVoice(clinic);

        const READS = [
          "/api/appointments",
          "/api/invoices",
          "/api/inventory",
          "/api/patients",
          `/api/patients/${patient}`,
          `/api/patients/${patient}/audit`,
          "/api/sessions",
          `/api/sessions/${session}`,
          `/api/recordings/${recording}`,
          "/api/dashboard",
          "/api/followup",
          "/api/staff",
          "/api/stt",
          "/api/auth/session",
        ];
        const AUDIT = `/api/patients/${patient}/audit`;
        const readAll = async () => {
          const out: Record<string, { status: number; json: unknown }> = {};
          for (const url of READS) {
            const a = await call(server, "GET", url, o1);
            out[url] = { status: a.status, json: a.json };
          }
          return out;
        };
        const handoutOf = async () => {
          const a = await call(server, "GET", `/h/${token}`, null);
          return { status: a.status, "shows the patient": a.text.includes("مريض اختبار") };
        };

        const readsBefore = await readAll();
        const handoutBefore = await handoutOf();
        const s1 = await snapshot(db, server.dataDir);

        await flip(db, "c1", "read_only");
        const readsAfter = await readAll();
        const handoutAfter = await handoutOf();
        const s2 = await snapshot(db, server.dataDir);

        const entriesOf = (all: Record<string, { json: unknown }>) =>
          ((all[AUDIT].json as { entries?: unknown[] } | undefined)?.entries ?? []) as unknown[];
        const { [AUDIT]: auditBefore, ...othersBefore } = readsBefore;
        const { [AUDIT]: auditAfter, ...othersAfter } = readsAfter;
        const diff = diffOf(s1, s2);

        const s = steps();
        s.note("the handout before the flip", handoutBefore, { status: 200, "shows the patient": true });
        s.note("the handout after the flip", handoutAfter, { status: 200, "shows the patient": true });
        s.note("every read answered 200 before", Object.fromEntries(READS.map((u) => [u, readsBefore[u].status])), Object.fromEntries(READS.map((u) => [u, 200])));
        s.note("every read answered 200 after", Object.fromEntries(READS.map((u) => [u, readsAfter[u].status])), Object.fromEntries(READS.map((u) => [u, 200])));
        s.note("the 13 reads other than the audit view, after the flip", othersAfter, othersBefore);
        s.note("the audit view's status", [auditBefore.status, auditAfter.status], [200, 200]);
        s.note(
          "earlier audit entries missing from the view after the flip",
          entriesOf(readsBefore).filter((e) => !entriesOf(readsAfter).some((x) => JSON.stringify(x) === JSON.stringify(e))),
          [],
        );
        s.note("tables whose rows changed", Object.keys(diff.tables).sort(), ["audit_events", "subscription_events", "subscriptions"]);
        s.note("audit_events rows removed", diff.tables.audit_events?.removed ?? null, []);
        s.note("audit_events rows added", (diff.tables.audit_events?.added.length ?? 0) > 0, true);
        s.note(
          "the subscription change",
          { added: diff.tables.subscriptions?.added.length, removed: diff.tables.subscriptions?.removed.length },
          { added: 1, removed: 1 },
        );
        s.note(
          "the subscription event",
          { added: diff.tables.subscription_events?.added.length, removed: diff.tables.subscription_events?.removed.length },
          { added: 1, removed: 0 },
        );
        s.note("files changed", diff.files, NO_DIFF.files);

        // A c1 therapist signs in by the real code flow while read-only.
        const cookie = await signInByCode(server, "+966500000131");
        const list = await call(server, "GET", "/api/patients", cookie);
        s.note("the therapist's GET /api/patients after signing in by code", list.status, 200);
        s.verify();
      }),
    ONE_SERVER_MS,
  );

  it(
    "RO5: leaving read_only restores writing on the next request, with no restart; only read_only gates",
    () =>
      withCleanup(async (defer) => {
        // D2: live read, no cache; every status but read_only keeps access.
        // On main the first POST, after the flip to read_only, answers 201.
        const { db, server, o1 } = await startClinic(defer, "ro5");
        await db.query(
          `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats,
                             report_allowance_per_seat, features, active, public, created_at)
           VALUES ('clinic', 1, 'خطة', 'Plan', 2000, 2, 50, NULL, '{impact_dashboard}'::text[], true, true, $1)`,
          [CREATED_AT],
        );
        const PAID = `, plan_code = 'clinic', plan_version = 1, current_period_end = current_period_start + interval '30 days'`;
        const post = async () => {
          const a = await call(server, "POST", "/api/patients", o1, { name: "مريض اختبار", caseKey: "back" });
          return { status: a.status, body: a.status === 403 ? a.json : undefined };
        };
        const created = { status: 201, body: undefined };

        const s = steps();
        await flip(db, "c1", "read_only");
        s.note("read_only", await post(), { status: 403, body: REFUSAL });
        await flip(db, "c1", "comped");
        s.note("comped, the next request", await post(), created);
        await flip(db, "c1", "trialing");
        s.note("trialing", await post(), created);
        await flip(db, "c1", "cancelled");
        s.note("cancelled", await post(), created);
        await flip(db, "c1", "past_due", PAID);
        s.note("past_due on an active plan", await post(), created);
        await flip(db, "c1", "active", PAID);
        s.note("active on an active plan", await post(), created);
        await flip(db, "c1", "read_only");
        s.note("read_only again", await post(), { status: 403, body: REFUSAL });
        s.note("c1's status", await statusOf(db, "c1"), "read_only");
        s.verify();
      }),
    ONE_SERVER_MS,
  );

  it(
    "RO6: the status of one clinic doesn't touch another: c1 read_only and c2 comped, then swapped",
    () =>
      withCleanup(async (defer) => {
        // On main o1, whose clinic is read_only, gets 201.
        const { db, server, o1 } = await startClinic(defer, "ro6");
        const o2 = (await signIn(server.base, db, { clinicId: "c2", role: "owner" })).cookie;
        const post = async (cookie: string) => {
          const a = await call(server, "POST", "/api/patients", cookie, { name: "مريض اختبار", caseKey: "back" });
          return { status: a.status, body: a.status === 403 ? a.json : undefined };
        };
        const created = { status: 201, body: undefined };

        const s = steps();
        await flip(db, "c1", "read_only");
        s.note("c1 read_only, c2 comped: o2", await post(o2), created);
        s.note("c1 read_only, c2 comped: o1", await post(o1), { status: 403, body: REFUSAL });
        await flip(db, "c1", "comped");
        await flip(db, "c2", "read_only");
        s.note("c1 comped, c2 read_only: o2", await post(o2), { status: 403, body: REFUSAL });
        s.note("c1 comped, c2 read_only: o1", await post(o1), created);
        s.verify();
      }),
    ONE_SERVER_MS,
  );

  it(
    "RO7: a clinic with no subscription row fails closed for writes: POST answers 500 and writes nothing, while reads and pages work and show no banner",
    () =>
      withCleanup(async (defer) => {
        // D7: only possible with the 0018 triggers disabled by hand.
        // On main the POST answers 201.
        const { db, server, o1 } = await startClinic(defer, "ro7");
        await db.query(`ALTER TABLE subscriptions DISABLE TRIGGER subscriptions_no_delete`);
        await db.query(`DELETE FROM subscriptions WHERE clinic_id = 'c1'`);
        const before = await snapshot(db, server.dataDir);

        const posted = await call(server, "POST", "/api/patients", o1, { name: "مريض اختبار", caseKey: "back" });
        const after = await snapshot(db, server.dataDir);
        const list = await call(server, "GET", "/api/patients", o1);
        const page = await call(server, "GET", "/dashboard", o1);

        const s = steps();
        s.note("the subscription row is gone", await statusOf(db, "c1"), null);
        s.note("POST /api/patients", posted.status, 500);
        s.note("rows and files changed by the POST", diffOf(before, after), NO_DIFF);
        s.note("GET /api/patients", list.status, 200);
        s.note(
          "GET /dashboard",
          { status: page.status, "has a banner": page.text.includes("data-read-only-banner") },
          { status: 200, "has a banner": false },
        );
        s.verify();
      }),
    ONE_SERVER_MS,
  );
});
