import { createHash, randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { EXEMPT_CLASSES, INVENTORY, RECORDED_CLASSES } from "./audit-inventory";
import {
  SERVER_START_MS,
  UNKNOWN_SESSION_COOKIE,
  createTestDb,
  makeDataDir,
  migrate,
  startServer,
  testDatabaseUrl,
  withCleanup,
  type Server,
  type TestDb,
} from "./pg/harness.mjs";

// AE1–AE7 and AE9 of #111 (record who opens a patient's data), written before
// the implementation, in a separate session, from the approved spec (v2, with
// the approval's amendments). PR 111-0 ships them with no app code and no
// migration, so every one is red on main by design, until 111a merges. AE8 is
// in pg-audit-events-client.test.ts; AI1 and AI2 are in
// audit-inventory.test.ts.
//
// What each does on main, where neither 0014_audit_events.sql nor the
// audit_events table exists and no route records anything:
//  - AE1: step 1's `events` is { error: "42P01" }, not [].
//  - AE2: step 1's GET is 200, then its `events` is { error: "42P01" }.
//  - AE3: (a)'s two inserts as mada_app fail 42P01.
//  - AE4: the setup's insert, as admin, fails 42P01.
//  - AE5: step 1's row count, before the control, is { error: "42P01" }.
//  - AE6: the first row count, before the first request, is
//    { error: "42P01" }.
//  - AE7: the 0001–0013 control passes, then reading
//    migrations/0014_audit_events.sql gives ENOENT, not "applied".
//  - AE9: step 1's first `events` is { error: "42P01" }.
//
// #112 (PR 112-0, tests only) edits AE6 alone: three handlers that were
// exempt now write rows. POST /api/patients expects one patient_created row
// with the reply's patient id, a new PATCH {dx} expects one diagnosis_changed
// row, and POST …/finish expects one session_finished row. For the first,
// `ask`'s expected rows may be a function of the answer. Red on main until
// 112a merges, by design: the create writes no row.
//
// #113 (PR 113-0, tests only) edits AE3 and AE6. 0016_audit_reads.sql grants
// mada_app SELECT on the table, for the owner's audit view, so AE3 (b) now
// expects the role to read its clinic's rows and to get its new row's id
// back from RETURNING, (f) expects that RETURNING row to be kept (asApp
// commits) and SELECT among the role's privileges. AE6 asks the new handler,
// GET /api/patients/x/audit: as th1 it is 403 forbidden with no row, as own1
// 200 with one audit_opened row, and the document /patients/p1/audit as
// own1 is 200 with no row. Both are red on main until 113a merges, by
// design: AE3 at (b) (42501), AE6 at the th1 ask (404, no route).
//
// #132 (PR 132-0, tests only) edits AE6 alone: it asks the new handler,
// GET /api/export. As th1 it is 403 forbidden with no row; as own1 it is 200
// with one clinic_exported row per c1 patient (the seed's p1, p2 and p3 and
// the one AE6 creates), in ascending patient id. Red on main until 132a
// merges, by design: the th1 ask answers 404 (no route).
//
// In each test the step that is red on main has its own `expect`, before the
// test goes on. The steps after it are noted one by one and compared all at
// once at the end, so a failure after 111a shows the whole sequence.
//
// Conventions (the spec's):
//  - `events(db)` is, as admin, SELECT clinic_id, staff_id, patient_id, kind,
//    session_id FROM audit_events ORDER BY id, or { error: <SQLSTATE> } when
//    the query fails.
//  - A row is written [clinic, account, patient, kind, session].
//  - REFUSED is 503 {"error":"access_not_recorded"} with no-store.
//  - Times stay text and are compared in SQL against `dbClock` readings,
//    never as JS dates. Ids are never assumed consecutive: a rolled-back
//    insert uses one.
//
// "Admin" is the harness's admin URL (`db.query`, `db.ownerUrl`), a
// superuser. "As mada_app" is `db.url`, through `asApp`.
//
// The tests import no app code: everything goes through HTTP or SQL (AE7
// reads the migration files as text). The helpers are copied from
// pg-seats.test.ts. Nothing is shared but the inventory, which AE6 reads so
// that a newly listed handler with no request there fails.

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** One server on a template copy: the first test in a run also pays for the migrating server start. */
const ONE_SERVER_MS = 2 * SERVER_START_MS + 120_000;
/** A test with no server. */
const NO_SERVER_MS = 120_000;

/** The fixed "createdAt" of the fixture's rows. */
const CREATED_AT = "2026-12-01T09:00:00.000Z";

const MIGRATION = "0014_audit_events.sql";

/** The migrations before 0014, in the runner's order. */
const BEFORE_0014 = [
  "0001_init.sql",
  "0002_clinics.sql",
  "0003_rls.sql",
  "0004_staff.sql",
  "0005_login_codes.sql",
  "0006_auth_sessions.sql",
  "0007_session_staff.sql",
  "0008_manage_staff.sql",
  "0009_invoice_amounts.sql",
  "0010_reactivate_staff.sql",
  "0011_staff_events.sql",
  "0012_seat_limit.sql",
  "0013_seat_enforce.sql",
];

/** The seed's p1, and the fixture's session texts: none may reach the server log. */
const P1_NAME = "محمد عبدالله العتيبي";
const P1_PHONE = "0551234567";
const SA_DIALOGUE = "حوار الجلسة أ";
const SF_REPORT = "تقرير الجلسة ف";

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

/** The one database a server migrates in this file; every test's database but AE7's is a copy of it. */
let template: Promise<TestDb> | undefined;

/**
 * A fresh database migrated (and seeded with c1 and the demo rows) by one
 * server start and the harness's `migrate`. Built once, by the first test
 * that needs it; a failed build fails every such test with the same error.
 */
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

/** A template copy for one test, dropped by `defer`. */
async function templateCopy(defer: Defer, tag: string): Promise<Db> {
  const db = await copyOf(await migratedTemplate(), tag);
  defer(db.drop);
  return db;
}

/* ─── Fixture ──────────────────────────────────────────────────────────── */

const C2_NAME = "عيادة الاختبار الثانية";

type Account = { id: string; clinic: string; role: "owner" | "therapist"; name: string; phone: string };

const ACCOUNTS: Account[] = [
  { id: "own1", clinic: "c1", role: "owner", name: "مالكة العيادة", phone: "+966500000101" },
  { id: "th1", clinic: "c1", role: "therapist", name: "د. ليلى الحربي", phone: "+966500000102" },
  { id: "th1b", clinic: "c1", role: "therapist", name: "د. فهد الدوسري", phone: "+966500000103" },
  { id: "own2", clinic: "c2", role: "owner", name: "مالك العيادة الثانية", phone: "+966500000201" },
];

/** One sessions row as the fixture inserts it, as admin. */
type SessionRow = {
  id: string;
  clinic: string;
  patient: string;
  status: "draft" | "final";
  token: string;
  dialogue?: string;
  report?: string;
  staffId?: string;
};

const insertSession = (db: Db, s: SessionRow) =>
  db.query(
    `INSERT INTO sessions(id, "patientId", status, dialogue, report, date, "handoutToken", "createdAt", "updatedAt", "finishedAt", clinic_id, staff_id)
     VALUES ($1, $2, $3, $4, $5, '2026-12-01', $6, $7, $7, $8, $9, $10)`,
    [
      s.id,
      s.patient,
      s.status,
      s.dialogue ?? "",
      s.report ?? "",
      s.token,
      CREATED_AT,
      s.status === "final" ? CREATED_AT : null,
      s.clinic,
      s.staffId ?? null,
    ],
  );

/**
 * One test's database: a template copy (c1 with the seed: p1, p2, p3, a1,
 * i1), and as admin:
 *  - clinic c2; accounts own1 (owner, c1), th1 and th1b (therapists, c1) and
 *    own2 (owner, c2), with their memberships;
 *  - sessions sA (c1, p1, draft, th1's) and sF (c1, p2, final);
 *  - c2's patient pZ and its draft session sZ.
 * `tag` keeps the copies' names apart.
 */
async function fixtureDb(defer: Defer, tag: string): Promise<Db> {
  const db = await templateCopy(defer, tag);
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, ["c2", C2_NAME, CREATED_AT]);
  for (const a of ACCOUNTS) {
    await db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, $2, $3, NULL, $4)`, [
      a.id,
      a.name,
      a.phone,
      CREATED_AT,
    ]);
    await db.query(`INSERT INTO memberships(staff_id, clinic_id, role, "createdAt") VALUES ($1, $2, $3, $4)`, [
      a.id,
      a.clinic,
      a.role,
      CREATED_AT,
    ]);
  }
  await insertSession(db, { id: "sA", clinic: "c1", patient: "p1", status: "draft", token: "tok_ae_a", dialogue: SA_DIALOGUE, staffId: "th1" });
  await insertSession(db, { id: "sF", clinic: "c1", patient: "p2", status: "final", token: "tok_ae_f", report: SF_REPORT });
  await db.query(`INSERT INTO patients(id, name, "caseKey", "createdAt", clinic_id) VALUES ('pZ', 'مريض العيادة الثانية', 'back', $1, 'c2')`, [
    CREATED_AT,
  ]);
  await insertSession(db, { id: "sZ", clinic: "c2", patient: "pZ", status: "draft", token: "tok_ae_z" });
  return db;
}

/** sha256 of the cookie token, as #46 D3 defines it (the harness's rule). */
const tokenHash = (token: string) => createHash("sha256").update(`mada-session/v1\n${token}`, "utf8").digest("hex");

/** A new session for `staffId` through the real auth_session_create, as admin. Returns the Cookie header value. */
async function sessionFor(db: Db, staffId: string): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await db.query(`SELECT auth_session_create($1, $2)`, [tokenHash(token), staffId]);
  return `mada_session=${token}`;
}

/** A cookie for each of the fixture's four accounts. Minted before anything else in a test. */
async function cookiesFor(db: Db) {
  return {
    own1: await sessionFor(db, "own1"),
    th1: await sessionFor(db, "th1"),
    th1b: await sessionFor(db, "th1b"),
    own2: await sessionFor(db, "own2"),
  };
}

/* ─── The server ───────────────────────────────────────────────────────── */

/**
 * `next start` on `db` as the app role, with the copy's owner URL, an empty
 * Railway environment name and an empty SENTRY_DEBUG_ROUTE (both win over
 * any env file), and no MADA_CLINIC_ID. Stopped, and its data directory
 * removed, by `defer`.
 */
async function startOn(db: Db, defer: Defer): Promise<Server> {
  const dataDir = makeDataDir();
  defer(() => rmSync(dataDir, { recursive: true, force: true }));
  const server = await startServer({
    dataDir,
    env: {
      DATABASE_URL: db.url,
      DATABASE_OWNER_URL: db.ownerUrl,
      RAILWAY_ENVIRONMENT_NAME: "",
      SENTRY_DEBUG_ROUTE: "",
      MADA_CLINIC_ID: undefined,
    },
  });
  defer(server.stop);
  return server;
}

type Answer = {
  status: number;
  text: string;
  json: unknown;
  /** The Cache-Control header, or null. */
  cacheControl: string | null;
};

const parseJson = (text: string, contentType: string | null | undefined): unknown => {
  if (!(contentType ?? "").includes("application/json")) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/**
 * One request with the given headers and `redirect: "manual"`. `body`, when
 * given, is sent as it is, as application/json; `raw` as
 * application/octet-stream. Times out rather than hanging.
 */
async function send(
  base: string,
  method: string,
  urlPath: string,
  { headers = {}, body, raw }: { headers?: Record<string, string>; body?: string; raw?: Uint8Array<ArrayBuffer> } = {},
): Promise<Answer> {
  const all: Record<string, string> = { ...headers };
  if (body !== undefined) all["content-type"] = "application/json";
  if (raw !== undefined) all["content-type"] = "application/octet-stream";
  let res: Response;
  try {
    res = await fetch(base + urlPath, { method, headers: all, body: raw ?? body, redirect: "manual", signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    throw new Error(`${method} ${urlPath} got no response within 15000 ms: ${(e as Error).message}`);
  }
  const text = await res.text();
  return { status: res.status, text, json: parseJson(text, res.headers.get("content-type")), cacheControl: res.headers.get("cache-control") };
}

/**
 * One request through node:http, for what fetch refuses to send or to show:
 * a GET with a body, and a HEAD. `body`, when given, is sent as
 * application/json with its length. Times out rather than hanging.
 */
function sendHttp(base: string, method: string, urlPath: string, headers: Record<string, string>, body?: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const all: Record<string, string> = { ...headers };
    if (body !== undefined) {
      all["content-type"] = "application/json";
      all["content-length"] = String(Buffer.byteLength(body));
    }
    const req = http.request(new URL(urlPath, base), { method, headers: all }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const cacheControl = res.headers["cache-control"];
        resolve({
          status: res.statusCode ?? 0,
          text,
          json: parseJson(text, res.headers["content-type"]),
          cacheControl: cacheControl === undefined ? null : String(cacheControl),
        });
      });
    });
    req.setTimeout(15_000, () => req.destroy(new Error(`${method} ${urlPath} got no response within 15000 ms`)));
    req.on("error", reject);
    req.end(body);
  });
}

/** A fresh X-Real-IP for each request: no two requests share an address. */
let ipCount = 0;
function nextIp(): Record<string, string> {
  ipCount++;
  return { "X-Real-IP": `10.111.${Math.floor(ipCount / 250)}.${(ipCount % 250) + 1}` };
}

/** A Cookie header for a cookie string, or none. */
const cookieHeader = (cookie: string | null): Record<string, string> => (cookie === null ? {} : { Cookie: cookie });

/**
 * One request with a fresh address, the given cookie (or none), no Origin,
 * an optional JSON body (a string is sent as it is) and optional extra
 * headers.
 */
const call = (server: Server, method: string, urlPath: string, cookie: string | null, body?: unknown, headers: Record<string, string> = {}) =>
  send(server.base, method, urlPath, {
    headers: { ...nextIp(), ...cookieHeader(cookie), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });

/** An answer's status and body text. A long body (an HTML page) is cut short. */
const told = (a: Answer) => ({ status: a.status, body: a.text.length > 200 ? `${a.text.slice(0, 200)}…` : a.text });
const noStore = (a: Answer) => (a.cacheControl ?? "").includes("no-store");

/** An answer as the assertions compare it: status, the JSON body (or the text, cut short), and whether it is no-store. */
const shape = (a: Answer) => ({ status: a.status, body: a.json !== undefined ? a.json : told(a).body, "no-store": noStore(a) });
/** A JSON error answer with no-store. */
const refusal = (status: number, error: string) => ({ status, body: { error }, "no-store": true });

/** What a recorded request answers when its row can't be written (#111 D11). */
const REFUSED = refusal(503, "access_not_recorded");
const REFUSED_BODY = '{"error":"access_not_recorded"}';
const SIGNED_OUT = refusal(401, "signed_out");

/** An answer's status and JSON body (or its text, cut short). */
const statusBody = (a: Answer) => ({ status: a.status, body: a.json !== undefined ? a.json : told(a).body });
const NOT_FOUND = { status: 404, body: { error: "not_found" } };
/** A session list with nothing in it, as the raw body. */
const NO_SESSIONS = { status: 200, text: '{"sessions":[]}' };
const statusText = (a: Answer) => ({ status: a.status, text: told(a).body });

/* ─── Steps ────────────────────────────────────────────────────────────── */

/**
 * A test's steps, in order, each with what it gave and what the spec says it
 * gives; `verify` compares them all at once, so a failure shows the whole
 * sequence.
 */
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

/* ─── Rows ─────────────────────────────────────────────────────────────── */

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** The database clock, as text (compared in SQL, never as a JS Date). */
const dbClock = async (db: Db) => (await db.query(`SELECT clock_timestamp()::text AS t`))[0].t as string;

type PgErr = { code?: string; constraint?: string; message: string };

/** The Postgres error a statement fails with, or null when it succeeds. */
async function pgError(run: () => Promise<unknown>): Promise<PgErr | null> {
  try {
    await run();
    return null;
  } catch (e) {
    const err = e as PgErr;
    return { code: err.code, constraint: err.constraint, message: err.message };
  }
}

/** Every row of every table in public, as text. */
async function snapshotRows(db: Db): Promise<Record<string, string[]>> {
  const tables = await db.query(
    `SELECT table_name AS name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`,
  );
  const out: Record<string, string[]> = {};
  for (const { name } of tables) {
    out[name as string] = (await db.query(`SELECT t::text AS r FROM ${quoteIdent(name as string)} t ORDER BY 1`)).map(
      (r) => r.r as string,
    );
  }
  return out;
}

/* ─── The audit record ─────────────────────────────────────────────────── */

/** One audit_events row: [clinic, account, patient, kind, session]. */
type EventRow = [string, string, string, string, string | null];
type Events = EventRow[] | { error: string };

const toEventRow = (r: Row): EventRow => [
  r.clinic_id as string,
  r.staff_id as string,
  r.patient_id as string,
  r.kind as string,
  r.session_id as string | null,
];

const EVENT_COLUMNS = "clinic_id, staff_id, patient_id, kind, session_id";

/** Every audit row, as admin, in id order; `{ error: <SQLSTATE> }` when the query fails. */
async function events(db: Db): Promise<Events> {
  try {
    return (await db.query(`SELECT ${EVENT_COLUMNS} FROM audit_events ORDER BY id`)).map(toEventRow);
  } catch (e) {
    const err = e as PgErr;
    return { error: err.code ?? err.message };
  }
}

/** A patient_opened row. */
const patientOpened = (clinic: string, account: string, patient: string): EventRow => [clinic, account, patient, "patient_opened", null];
/** A session_opened row. */
const sessionOpened = (clinic: string, account: string, patient: string, session: string): EventRow => [
  clinic,
  account,
  patient,
  "session_opened",
  session,
];

/** The rows a test expects in the table so far, in order. */
function ledger() {
  const rows: EventRow[] = [];
  return {
    /** Adds the rows a step writes, and gives every row expected so far. */
    plus(...more: EventRow[]): EventRow[] {
      rows.push(...more);
      return [...rows];
    },
    now: (): EventRow[] => [...rows],
  };
}

/** How many audit rows there are, and how many have `at` between two `dbClock` readings; compared in SQL. */
async function atWindow(db: Db, from: string, to: string) {
  const [r] = await db.query(
    `SELECT count(*)::int AS rows, (count(*) FILTER (WHERE at >= $1::timestamptz AND at <= $2::timestamptz))::int AS inside FROM audit_events`,
    [from, to],
  );
  return { rows: r.rows, "with at between the two clock readings": r.inside };
}

/** The row count of `table` as admin, or `{ error: <SQLSTATE> }`. */
async function countIn(db: Db, table: string): Promise<number | { error: string }> {
  try {
    return (await db.query(`SELECT count(*)::int AS n FROM ${quoteIdent(table)}`))[0].n as number;
  } catch (e) {
    const err = e as PgErr;
    return { error: err.code ?? err.message };
  }
}

/** The one statement that writes a row, as 0014's columns; `at` is the database clock. */
const INSERT_EVENT = `INSERT INTO audit_events(clinic_id, staff_id, patient_id, kind, session_id, at) VALUES ($1, $2, $3, $4, $5, clock_timestamp())`;
const insertEvent = (row: EventRow): Statement => ({ sql: INSERT_EVENT, params: row });

/** 0014's policy, for AE5's repair. */
const CREATE_POLICY = `CREATE POLICY clinic_isolation ON audit_events FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true))`;

/** The policy's condition as pg_policies prints it. */
const POLICY_TEXT = "(clinic_id = current_setting('app.clinic_id'::text, true))";

/**
 * Waits up to 5 s for a line of `read()` that contains every one of `parts`,
 * and gives it, or null. The server's output reaches the test through a pipe,
 * a moment after the answer.
 */
async function logLine(read: () => string, ...parts: string[]): Promise<string | null> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const line = read()
      .split("\n")
      .find((l) => parts.every((p) => l.includes(p)));
    if (line !== undefined) return line;
    if (Date.now() > deadline) return null;
    await sleep(100);
  }
}

/** Which of `strings` the text contains. */
const found = (text: string, strings: string[]) => strings.filter((s) => text.includes(s));

/* ─── As mada_app ──────────────────────────────────────────────────────── */

/** A statement for `asApp`: SQL text, or SQL with its parameters. */
type Statement = string | { sql: string; params?: unknown[] };
/** What `asApp` gives: the last statement's rows, or the first failure. */
type AppOutcome = { rows: Row[] } | { code: string | undefined; constraint: string | undefined; message: string };

/**
 * One transaction as mada_app on its own connection: BEGIN, then
 * app.clinic_id (transaction-local) when `clinic` is given, then each
 * statement in order, then COMMIT. At the first failure it rolls back and
 * returns the error's code, constraint and message. The connection is ended
 * either way.
 */
async function asApp(db: Db, clinic: string | null, statements: Statement[]): Promise<AppOutcome> {
  const client = new pg.Client({ connectionString: db.url });
  await client.connect();
  try {
    await client.query("BEGIN");
    if (clinic !== null) await client.query(`SELECT set_config('app.clinic_id', $1, true)`, [clinic]);
    let rows: Row[] = [];
    for (const s of statements) {
      const { sql, params } = typeof s === "string" ? { sql: s, params: undefined } : s;
      rows = (await client.query(sql, params)).rows as Row[];
    }
    await client.query("COMMIT");
    return { rows };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    const err = e as PgErr;
    return { code: err.code, constraint: err.constraint, message: err.message };
  } finally {
    await client.end();
  }
}

/** An `asApp` outcome in one word: "ok", or the SQLSTATE with the constraint's name when the error has one. */
const outcomeOf = (o: AppOutcome) => ("rows" in o ? "ok" : o.constraint ? `${o.code} ${o.constraint}` : String(o.code));

/** What mada_app reads from audit_events in `clinic`'s context: the rows, or the SQLSTATE. */
async function readAsApp(db: Db, clinic: string | null, where = ""): Promise<EventRow[] | string> {
  const o = await asApp(db, clinic, [`SELECT ${EVENT_COLUMNS} FROM audit_events ${where} ORDER BY id`]);
  return "rows" in o ? o.rows.map(toEventRow) : String(o.code);
}

/* ─── Applying migrations as a chosen owner (SE10's helpers) ───────────── */

/** `url` with another role as its user. Trust auth locally and in CI, so no password. */
function asRole(url: string, role: string) {
  const u = new URL(url);
  u.username = role;
  u.password = "";
  return u.href;
}

const readMigration = (file: string) => readFileSync(path.join(ROOT, "migrations", file), "utf8");

/** Applies one migration the way the runner does: the file's text in one `query` call, inside BEGIN … COMMIT. */
async function applyAs(url: string, sqlText: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(sqlText);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/**
 * A fresh database owned by a new, random-named role with the given
 * attributes. Roles are cluster-wide and test files run in parallel, hence
 * the random name. Cleanups run in reverse: the database is dropped first,
 * then the role, which by then owns nothing.
 */
async function dbOwnedByNewRole(defer: Defer, attributes: string) {
  const adminUrl = testDatabaseUrl();
  const role = `mada_test_owner_${randomBytes(4).toString("hex")}`;
  await runOn(adminUrl, `CREATE ROLE ${role} ${attributes}`);
  defer(() => runOn(adminUrl, `DROP ROLE IF EXISTS ${role}`));
  const db = await createTestDb();
  defer(db.drop);
  await runOn(adminUrl, `ALTER DATABASE ${db.name} OWNER TO ${role}`);
  return { db, role, url: asRole(db.ownerUrl, role) };
}

/** Applies the named files in order as `url`; "applied", or what the first failure said, per file. */
async function applyEach(url: string, files: string[]) {
  const out: Record<string, string> = {};
  for (const file of files) {
    const err = await pgError(() => applyAs(url, readMigration(file)));
    out[file] = err === null ? "applied" : `${err.code} ${err.message}`;
  }
  return out;
}

const applied = (files: string[]) => Object.fromEntries(files.map((f) => [f, "applied"]));

/* ─── Requests ─────────────────────────────────────────────────────────── */

/** What a request can say about another account and clinic; none of it may reach the row. */
const OTHER_ACCOUNT = { staffId: "own1", staff_id: "own1", actorId: "own1", clinicId: "c2" };
const OTHER_ACCOUNT_QUERY = "staffId=own1&staff_id=own1&actorId=own1&clinicId=c2";

/**
 * The four ways a GET can name another account (AE1 step 4), on `urlPath`
 * with `cookie`: in the query, in headers, in a second cookie, and in a JSON
 * body. The body goes through node:http, because fetch refuses a body on GET.
 */
function fourWays(server: Server, cookie: string, urlPath: string): { way: string; ask: () => Promise<Answer> }[] {
  const query = `${urlPath}${urlPath.includes("?") ? "&" : "?"}${OTHER_ACCOUNT_QUERY}`;
  return [
    { way: `the query ?${OTHER_ACCOUNT_QUERY}`, ask: () => call(server, "GET", query, cookie) },
    {
      way: "the headers X-Staff-Id: own1, X-Actor-Id: own1, X-Clinic-Id: c2",
      ask: () => call(server, "GET", urlPath, cookie, undefined, { "X-Staff-Id": "own1", "X-Actor-Id": "own1", "X-Clinic-Id": "c2" }),
    },
    { way: "a second cookie staff_id=own1", ask: () => call(server, "GET", urlPath, `${cookie}; staff_id=own1`) },
    {
      way: `a GET with the JSON body ${JSON.stringify(OTHER_ACCOUNT)}`,
      ask: () => sendHttp(server.base, "GET", urlPath, { ...nextIp(), Cookie: cookie }, JSON.stringify(OTHER_ACCOUNT)),
    },
  ];
}

/** A JSON body's keys, sorted; [] when the body isn't a JSON object. */
const keysOf = (a: Answer) => (a.json !== null && typeof a.json === "object" ? Object.keys(a.json).sort() : []);

/** `json[field].id`, or undefined. */
const idIn = (a: Answer, field: string) => (a.json as Record<string, { id?: unknown } | undefined> | undefined)?.[field]?.id;

/** The ids of a session list answer, in the order returned; a marker when the body has no list. */
const sessionIds = (a: Answer): string[] | string => {
  const list = (a.json as { sessions?: unknown } | undefined)?.sessions;
  return Array.isArray(list) ? list.map((s: { id: string }) => s.id) : `no sessions array: ${told(a).body}`;
};

/** One element of a session list answer, by id. */
const sessionIn = (a: Answer, id: string): Record<string, unknown> | undefined => {
  const list = (a.json as { sessions?: unknown } | undefined)?.sessions;
  return Array.isArray(list) ? (list as Record<string, unknown>[]).find((s) => s.id === id) : undefined;
};

/** The four recorded requests (AE5): two by id, and the session list in both forms. */
const RECORDED_REQUESTS = ["/api/patients/p1", "/api/sessions/sA", "/api/sessions", "/api/sessions?patientId=p1"];

/** The rows `account`'s four recorded requests write on the fixture, in order: one, one, two (p1 and p2), one. */
const recordedRows = (account: string): EventRow[] => [
  patientOpened("c1", account, "p1"),
  sessionOpened("c1", account, "p1", "sA"),
  patientOpened("c1", account, "p1"),
  patientOpened("c1", account, "p2"),
  patientOpened("c1", account, "p1"),
];

/**
 * Waits up to 30 s for every segment of the recording to be done or failed
 * (pg-clinic-isolation's `segmentsSettled`): the transcription worker must
 * not be mid-write when the database is dropped. Gives "settled", or what it
 * last saw.
 */
async function segmentsSettled(db: Db, recordingId: string): Promise<string> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const rows = await db.query(`SELECT status FROM segments WHERE "recordingId" = $1`, [recordingId]);
    if (rows.length > 0 && rows.every((r) => r.status === "done" || r.status === "failed")) return "settled";
    if (Date.now() > deadline) return `segments of ${recordingId} still pending: ${JSON.stringify(rows)}`;
    await sleep(200);
  }
}

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("the audit record of who opens a patient's data (#111)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "AE1: opening a patient writes one patient_opened row naming the signed-in account and its clinic, once per 200, whatever the query, headers, a second cookie or a GET body say; a 401 or a 404 writes none, and a HEAD counts",
    () =>
      withCleanup(async (defer) => {
        // Done-when 1 (D1, D10). On main step 1's `events` is
        // { error: "42P01" }: there is no audit_events table.
        const db = await fixtureDb(defer, "ae1");
        const cookie = await cookiesFor(db);
        const server = await startOn(db, defer);
        const P1 = "/api/patients/p1";

        // 1. Nothing is recorded before the first request.
        expect(await events(db), "1. events before any request").toEqual([]);

        const s = steps();
        const want = ledger();

        // 2. One open, one row, at the time of the request.
        const before = await dbClock(db);
        const first = await call(server, "GET", P1, cookie.th1);
        const after = await dbClock(db);
        s.note(
          "2. th1 GET /api/patients/p1",
          { status: first.status, keys: keysOf(first), "patient.id": idIn(first, "patient") },
          { status: 200, keys: ["adherence", "appointments", "invoices", "patient", "sessions"], "patient.id": "p1" },
        );
        s.note("2. events", await events(db), want.plus(patientOpened("c1", "th1", "p1")));
        s.note("2. the row's at", await atWindow(db, before, after), { rows: 1, "with at between the two clock readings": 1 });

        // 3. Each account's open is its own row; a second open is a second row.
        s.note("3. own1 GET /api/patients/p1", (await call(server, "GET", P1, cookie.own1)).status, 200);
        s.note("3. th1b GET /api/patients/p2", (await call(server, "GET", "/api/patients/p2", cookie.th1b)).status, 200);
        s.note("3. th1 GET /api/patients/p1 again", (await call(server, "GET", P1, cookie.th1)).status, 200);
        s.note(
          "3. events: four rows",
          await events(db),
          want.plus(patientOpened("c1", "own1", "p1"), patientOpened("c1", "th1b", "p2"), patientOpened("c1", "th1", "p1")),
        );

        // 4. Nothing in the request chooses the account or the clinic.
        for (const { way, ask } of fourWays(server, cookie.th1, P1)) {
          s.note(`4. th1 GET /api/patients/p1 with ${way}`, (await ask()).status, 200);
          s.note(`4. events after ${way}`, await events(db), want.plus(patientOpened("c1", "th1", "p1")));
        }

        // 5. Signed out, unknown and another clinic's: no row.
        s.note("5. no cookie", shape(await call(server, "GET", P1, null)), SIGNED_OUT);
        s.note("5. the unknown cookie", shape(await call(server, "GET", P1, UNKNOWN_SESSION_COOKIE)), SIGNED_OUT);
        s.note("5. th1 GET /api/patients/nope", statusBody(await call(server, "GET", "/api/patients/nope", cookie.th1)), NOT_FOUND);
        s.note("5. th1 GET /api/patients/pZ (c2's)", statusBody(await call(server, "GET", "/api/patients/pZ", cookie.th1)), NOT_FOUND);
        s.note("5. own2 GET /api/patients/p1 (c1's)", statusBody(await call(server, "GET", P1, cookie.own2)), NOT_FOUND);
        const afterRefusals = await events(db);
        s.note("5. events: unchanged", afterRefusals, want.now());
        s.note("5. number of rows", Array.isArray(afterRefusals) ? afterRefusals.length : afterRefusals, 8);

        // 6. The other clinic's own open is recorded in that clinic.
        s.note("6. own2 GET /api/patients/pZ", (await call(server, "GET", "/api/patients/pZ", cookie.own2)).status, 200);
        s.note("6. events", await events(db), want.plus(patientOpened("c2", "own2", "pZ")));

        // 7. A HEAD runs the GET handler, so it counts.
        const head = await sendHttp(server.base, "HEAD", P1, { ...nextIp(), Cookie: cookie.th1 });
        s.note("7. th1 HEAD /api/patients/p1", { status: head.status, body: head.text }, { status: 200, body: "" });
        s.note("7. events", await events(db), want.plus(patientOpened("c1", "th1", "p1")));

        s.verify("AE1, steps 2 to 7");
      }),
    ONE_SERVER_MS,
  );

  it(
    "AE2: opening a session writes one session_opened row with the session, its patient and the signed-in account, for a draft and for a finished session alike, whatever the request says; a 401 or a 404 writes none",
    () =>
      withCleanup(async (defer) => {
        // Done-when 1 (D1, D4, D7). On main step 1's GET is 200 and its
        // `events` is { error: "42P01" }.
        const db = await fixtureDb(defer, "ae2");
        const cookie = await cookiesFor(db);
        const server = await startOn(db, defer);
        const SA = "/api/sessions/sA";

        // 1. One open, one row, with the session and its patient.
        const before = await dbClock(db);
        const first = await call(server, "GET", SA, cookie.th1);
        const after = await dbClock(db);
        expect(
          { status: first.status, keys: keysOf(first), "session.id": idIn(first, "session"), "patient.id": idIn(first, "patient") },
          "1. th1 GET /api/sessions/sA",
        ).toEqual({ status: 200, keys: ["patient", "session"], "session.id": "sA", "patient.id": "p1" });
        const want = ledger();
        expect(await events(db), "1. events after th1 GET /api/sessions/sA").toEqual(want.plus(sessionOpened("c1", "th1", "p1", "sA")));

        const s = steps();
        s.note("1. the row's at", await atWindow(db, before, after), { rows: 1, "with at between the two clock readings": 1 });

        // 2. A finished session, opened by an account that didn't create it.
        s.note("2. own1 GET /api/sessions/sF", (await call(server, "GET", "/api/sessions/sF", cookie.own1)).status, 200);
        s.note("2. events", await events(db), want.plus(sessionOpened("c1", "own1", "p2", "sF")));

        // 3. Nothing in the request chooses the account or the clinic.
        for (const { way, ask } of fourWays(server, cookie.th1, SA)) {
          s.note(`3. th1 GET /api/sessions/sA with ${way}`, (await ask()).status, 200);
          s.note(`3. events after ${way}`, await events(db), want.plus(sessionOpened("c1", "th1", "p1", "sA")));
        }

        // 4. Signed out, unknown and another clinic's: no row.
        s.note("4. no cookie", shape(await call(server, "GET", SA, null)), SIGNED_OUT);
        s.note("4. the unknown cookie", shape(await call(server, "GET", SA, UNKNOWN_SESSION_COOKIE)), SIGNED_OUT);
        s.note("4. th1 GET /api/sessions/nope", statusBody(await call(server, "GET", "/api/sessions/nope", cookie.th1)), NOT_FOUND);
        s.note("4. th1 GET /api/sessions/sZ (c2's)", statusBody(await call(server, "GET", "/api/sessions/sZ", cookie.th1)), NOT_FOUND);
        s.note("4. own2 GET /api/sessions/sA (c1's)", statusBody(await call(server, "GET", SA, cookie.own2)), NOT_FOUND);
        s.note("4. events: unchanged", await events(db), want.now());

        // 5. Every session_opened row names its own session's patient.
        const [joined] = await db.query(
          `SELECT count(*)::int AS rows, (count(*) FILTER (WHERE e.patient_id <> s."patientId"))::int AS mismatched
           FROM audit_events e JOIN sessions s ON s.id = e.session_id
           WHERE e.kind = 'session_opened'`,
        );
        s.note(
          "5. session_opened rows joined to their sessions",
          { rows: joined.rows, 'with a patient_id other than the session\'s "patientId"': joined.mismatched },
          { rows: 6, 'with a patient_id other than the session\'s "patientId"': 0 },
        );

        s.verify("AE2, steps 1 to 5");
      }),
    ONE_SERVER_MS,
  );

  it(
    "AE3: mada_app can insert a valid row for its own clinic and nothing else: no UPDATE, DELETE or TRUNCATE, no row for another clinic or with no clinic context, and every foreign key and check holds",
    () =>
      withCleanup(async (defer) => {
        // Done-when 2 (D5, D6, D7, D8). No server of its own. On main (a)'s
        // inserts fail 42P01.
        const db = await fixtureDb(defer, "ae3");
        const A1 = patientOpened("c1", "th1", "p1");
        const A2 = sessionOpened("c1", "own1", "p1", "sA");

        // (a) Two valid rows, each in its own c1 transaction.
        expect(
          {
            "a patient_opened row for th1 and p1": outcomeOf(await asApp(db, "c1", [insertEvent(A1)])),
            "a session_opened row for own1, p1 and sA": outcomeOf(await asApp(db, "c1", [insertEvent(A2)])),
          },
          "(a) as mada_app in c1's context",
        ).toEqual({ "a patient_opened row for th1 and p1": "ok", "a session_opened row for own1, p1 and sA": "ok" });

        const s = steps();
        const inC1 = async (statement: Statement) => outcomeOf(await asApp(db, "c1", [statement]));

        // (b) Since #113 (0016) the role reads its clinic's rows, its own
        // new row's id included. The RETURNING insert commits a third row.
        s.note("(b) SELECT count(*) FROM audit_events", await inC1(`SELECT count(*) FROM audit_events`), "ok");
        s.note("(b) the insert with RETURNING id", await inC1({ sql: `${INSERT_EVENT} RETURNING id`, params: A1 }), "ok");

        // (c) Append-only: a constant and no WHERE, so the statement reads no
        // column and is refused for the missing UPDATE privilege alone.
        s.note("(c) UPDATE audit_events SET at = '2000-01-01'", await inC1(`UPDATE audit_events SET at = '2000-01-01'`), "42501");
        s.note("(c) DELETE FROM audit_events", await inC1(`DELETE FROM audit_events`), "42501");
        s.note("(c) TRUNCATE audit_events", await inC1(`TRUNCATE audit_events`), "42501");

        // (d) The policy binds the row to the context's clinic.
        s.note("(d) c1 context, a c2 row (own2, pZ)", await inC1(insertEvent(patientOpened("c2", "own2", "pZ"))), "42501");
        s.note("(d) no context, a valid c1 row", outcomeOf(await asApp(db, null, [insertEvent(A1)])), "42501");

        // (e) The constraints, each insert in its own c1 transaction.
        s.note("(e) staff own2 (c2's)", await inC1(insertEvent(patientOpened("c1", "own2", "p1"))), "23503 audit_events_staff_fkey");
        s.note("(e) staff nobody", await inC1(insertEvent(patientOpened("c1", "nobody", "p1"))), "23503 audit_events_staff_fkey");
        s.note("(e) patient pZ (c2's)", await inC1(insertEvent(patientOpened("c1", "th1", "pZ"))), "23503 audit_events_patient_fkey");
        s.note(
          "(e) session_opened with session sZ (c2's)",
          await inC1(insertEvent(sessionOpened("c1", "th1", "p1", "sZ"))),
          "23503 audit_events_session_fkey",
        );
        s.note("(e) kind report_opened", await inC1(insertEvent(["c1", "th1", "p1", "report_opened", null])), "23514 audit_events_kind_check");
        s.note(
          "(e) session_opened with no session",
          await inC1(insertEvent(["c1", "th1", "p1", "session_opened", null])),
          "23514 audit_events_session_check",
        );
        s.note(
          "(e) patient_opened with session sA",
          await inC1(insertEvent(["c1", "th1", "p1", "patient_opened", "sA"])),
          "23514 audit_events_session_check",
        );
        s.note(
          "(e) an explicit id",
          await inC1({
            sql: `INSERT INTO audit_events(id, clinic_id, staff_id, patient_id, kind, session_id, at) VALUES (1000, $1, $2, $3, $4, $5, clock_timestamp())`,
            params: A1,
          }),
          "428C9",
        );
        s.note(
          "(e) at NULL",
          await inC1({
            sql: `INSERT INTO audit_events(clinic_id, staff_id, patient_id, kind, session_id, at) VALUES ($1, $2, $3, $4, $5, NULL)`,
            params: A1,
          }),
          "23502",
        );

        // (f) As admin: what is there, and what the role holds.
        s.note("(f) events: exactly (a)'s two rows and (b)'s RETURNING row", await events(db), [A1, A2, A1]);

        const PRIVILEGES = ["INSERT", "SELECT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
        const held: Record<string, unknown> = {};
        for (const privilege of PRIVILEGES) {
          held[privilege] = (await db.query(`SELECT has_table_privilege('mada_app', 'public.audit_events', $1) AS has`, [privilege]))[0].has;
        }
        s.note("(f) mada_app's privileges on audit_events", held, {
          INSERT: true,
          SELECT: true,
          UPDATE: false,
          DELETE: false,
          TRUNCATE: false,
          REFERENCES: false,
          TRIGGER: false,
        });
        s.note(
          "(f) mada_app's column grants on audit_events",
          (
            await db.query(
              `SELECT at.attname || ': ' || a.privilege_type AS grant
               FROM pg_attribute at CROSS JOIN LATERAL aclexplode(at.attacl) a
               WHERE at.attrelid = 'public.audit_events'::regclass
                 AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'mada_app')
               ORDER BY 1`,
            )
          ).map((r) => r.grant),
          [],
        );
        const [sequence] = await db.query(
          `SELECT pg_get_serial_sequence('public.audit_events', 'id') AS name,
                  has_sequence_privilege('mada_app', pg_get_serial_sequence('public.audit_events', 'id'), 'USAGE') AS usage`,
        );
        s.note(
          "(f) the id's sequence",
          { name: sequence.name, "mada_app has USAGE": sequence.usage },
          { name: "public.audit_events_id_seq", "mada_app has USAGE": false },
        );

        const [table] = await db.query(
          `SELECT relrowsecurity, relforcerowsecurity, pg_get_userbyid(relowner) AS owner
           FROM pg_class WHERE oid = 'public.audit_events'::regclass`,
        );
        s.note(
          "(f) the table",
          { "row level security": table.relrowsecurity, forced: table.relforcerowsecurity, "owned by mada_app": table.owner === "mada_app" },
          { "row level security": true, forced: true, "owned by mada_app": false },
        );
        s.note(
          "(f) its policies",
          await db.query(
            `SELECT policyname, permissive, cmd, qual, with_check FROM pg_policies
             WHERE schemaname = 'public' AND tablename = 'audit_events' ORDER BY policyname`,
          ),
          [{ policyname: "clinic_isolation", permissive: "PERMISSIVE", cmd: "ALL", qual: POLICY_TEXT, with_check: POLICY_TEXT }],
        );
        s.note(
          "(f) its triggers",
          (await db.query(`SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.audit_events'::regclass AND NOT tgisinternal ORDER BY 1`)).map(
            (r) => r.tgname,
          ),
          [],
        );

        // No function the role may execute reaches the table for it. The
        // search is done here, in JavaScript; the control shows the same
        // search finds a table name that is there.
        const functions = await db.query(
          `SELECT p.proname, p.prosrc FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'public' AND has_function_privilege('mada_app', p.oid, 'EXECUTE')`,
        );
        const naming = (word: string) => [...new Set(functions.filter((f) => String(f.prosrc).includes(word)).map((f) => f.proname as string))].sort();
        s.note("(f) control: functions mada_app may execute whose source names staff_events include staff_add", naming("staff_events").includes("staff_add"), true);
        s.note("(f) functions mada_app may execute whose source names audit_events", naming("audit_events"), []);

        s.verify("AE3, (b) to (f)");
      }),
    ONE_SERVER_MS,
  );

  it(
    "AE4: once mada_app is granted SELECT, the policy shows each clinic only its own rows and nothing without a clinic context, and UPDATE and DELETE stay refused; with the policy loosened a clinic sees another's row",
    () =>
      withCleanup(async (defer) => {
        // Done-when 2: the grant is what #113 will add. No server of its own.
        // On main the setup's insert fails 42P01.
        const C1_ROWS = [patientOpened("c1", "th1", "p1"), sessionOpened("c1", "own1", "p1", "sA")];
        const C2_ROW = patientOpened("c2", "own2", "pZ");

        /** A fixture copy with AE3 (a)'s two c1 rows and one c2 row, inserted as admin. */
        const setUp = async (tag: string) => {
          const db = await fixtureDb(defer, tag);
          const failed = await pgError(async () => {
            for (const row of [...C1_ROWS, C2_ROW]) await db.query(INSERT_EVENT, row);
          });
          return { db, inserted: failed === null ? "inserted" : `${failed.code} ${failed.message}` };
        };

        const { db, inserted } = await setUp("ae4a");
        expect(inserted, "setup: two c1 rows and one c2 row, as admin").toBe("inserted");
        await db.query(`GRANT SELECT ON audit_events TO mada_app`);

        const s = steps();
        s.note("c1 context sees", await readAsApp(db, "c1"), C1_ROWS);
        s.note("c1 context, WHERE clinic_id = 'c2'", await readAsApp(db, "c1", `WHERE clinic_id = 'c2'`), []);
        s.note("c2 context sees", await readAsApp(db, "c2"), [C2_ROW]);
        s.note("no context sees", await readAsApp(db, null), []);
        s.note("an empty app.clinic_id sees", await readAsApp(db, ""), []);
        s.note("UPDATE audit_events SET at = '2000-01-01', c1 context", outcomeOf(await asApp(db, "c1", [`UPDATE audit_events SET at = '2000-01-01'`])), "42501");
        s.note("DELETE FROM audit_events, c1 context", outcomeOf(await asApp(db, "c1", [`DELETE FROM audit_events`])), "42501");

        // Control: it is the policy that hides c2's row, not the grant.
        const loose = await setUp("ae4b");
        s.note("control setup: two c1 rows and one c2 row, as admin", loose.inserted, "inserted");
        await loose.db.query(`GRANT SELECT ON audit_events TO mada_app`);
        await loose.db.query(`DROP POLICY clinic_isolation ON audit_events`);
        await loose.db.query(`CREATE POLICY ae4_open ON audit_events FOR ALL USING (true)`);
        s.note("control: with the policy replaced by FOR ALL USING (true), c1 context sees", await readAsApp(loose.db, "c1"), [...C1_ROWS, C2_ROW]);

        s.verify("AE4");
      }),
    ONE_SERVER_MS,
  );

  it(
    "AE5: while the audit row can't be written, all four recorded requests answer 503 access_not_recorded with no-store, no patient data and no row, for every account; 401 and 404 keep their order, an empty list is still 200, the log names the SQLSTATE and no patient, and after the repair the same requests are 200 with their rows",
    () =>
      withCleanup(async (defer) => {
        // Done-when 4 (D11, D12, D16). One server; four ways of breaking the
        // insert, each repaired before the next. On main step 1's row count,
        // before the control, is { error: "42P01" }.
        const db = await fixtureDb(defer, "ae5");
        const cookie = await cookiesFor(db);
        const server = await startOn(db, defer);

        const BREAKS = [
          {
            name: "a CHECK (false) constraint",
            sql: `ALTER TABLE audit_events ADD CONSTRAINT ae_refuse CHECK (false) NOT VALID`,
            code: "23514",
            table: "audit_events",
            repair: [`ALTER TABLE audit_events DROP CONSTRAINT ae_refuse`],
          },
          {
            name: "INSERT revoked from mada_app",
            sql: `REVOKE INSERT ON audit_events FROM mada_app`,
            code: "42501",
            table: "audit_events",
            repair: [`GRANT INSERT ON audit_events TO mada_app`],
          },
          {
            name: "the table renamed",
            sql: `ALTER TABLE audit_events RENAME TO audit_events_gone`,
            code: "42P01",
            table: "audit_events_gone",
            repair: [`ALTER TABLE audit_events_gone RENAME TO audit_events`],
          },
          {
            name: "the policy dropped",
            sql: `DROP POLICY clinic_isolation ON audit_events`,
            code: "42501",
            table: "audit_events",
            repair: [CREATE_POLICY],
          },
        ];

        // 1 (its red-on-main part). The row count before the first control.
        expect(await countIn(db, "audit_events"), "1. the row count before the first control").toBe(0);

        const s = steps();
        const want = ledger();
        /** The four recorded requests with `who`'s cookie: each one's status. */
        const fourAs = async (who: string) => {
          const out: Record<string, number> = {};
          for (const url of RECORDED_REQUESTS) out[`GET ${url}`] = (await call(server, "GET", url, who)).status;
          return out;
        };
        const allOf = <T>(value: T) => Object.fromEntries(RECORDED_REQUESTS.map((url) => [`GET ${url}`, value]));

        for (const b of BREAKS) {
          const at = (step: number, label: string) => `${b.name}, ${step}. ${label}`;

          // 1. Control: all four are 200 and write their five rows.
          s.note(at(1, "control: th1's four recorded requests"), await fourAs(cookie.th1), allOf(200));
          s.note(at(1, "events: five rows more"), await events(db), want.plus(...recordedRows("th1")));

          // 2. Break, and count.
          const logMark = server.log().length;
          await db.query(b.sql);
          const rowsAtBreak = await countIn(db, b.table);
          s.note(at(2, `rows in ${b.table} once broken`), rowsAtBreak, want.now().length);

          // 3. Refused, with nothing in the body but the error.
          const asTherapist: Record<string, unknown> = {};
          for (const url of RECORDED_REQUESTS) {
            const a = await call(server, "GET", url, cookie.th1);
            asTherapist[`GET ${url}`] = { ...shape(a), raw: told(a).body };
          }
          s.note(at(3, "th1's four recorded requests"), asTherapist, allOf({ ...REFUSED, raw: REFUSED_BODY }));

          // 4. Refused for the owner too.
          const asOwner: Record<string, unknown> = {};
          for (const url of RECORDED_REQUESTS) asOwner[`GET ${url}`] = shape(await call(server, "GET", url, cookie.own1));
          s.note(at(4, "own1's four recorded requests"), asOwner, allOf(REFUSED));

          // 5. Order kept: 401 first, then 404, and an empty list is not an open.
          const signedOutAnswers: Record<string, unknown> = {};
          for (const url of RECORDED_REQUESTS) signedOutAnswers[`GET ${url}`] = shape(await call(server, "GET", url, null));
          s.note(at(5, "no cookie on all four"), signedOutAnswers, allOf(SIGNED_OUT));
          for (const url of ["/api/patients/nope", "/api/sessions/nope", "/api/patients/pZ", "/api/sessions/sZ"]) {
            s.note(at(5, `th1 GET ${url}`), statusBody(await call(server, "GET", url, cookie.th1)), NOT_FOUND);
          }
          for (const url of ["/api/sessions?patientId=nope", "/api/sessions?patientId=pZ"]) {
            s.note(at(5, `th1 GET ${url}`), statusText(await call(server, "GET", url, cookie.th1)), NO_SESSIONS);
          }

          // 6. The database is up: an exempt list still answers.
          s.note(at(6, "th1 GET /api/patients"), (await call(server, "GET", "/api/patients", cookie.th1)).status, 200);

          // 7. Nothing was written while it was broken.
          s.note(at(7, `rows in ${b.table}`), await countIn(db, b.table), rowsAtBreak);

          // 8. The log says why, and names no patient. The line is looked
          // for in what was logged since step 2 (two breaks share a
          // SQLSTATE and the log is cumulative); the names in all of it.
          const line = await logLine(() => server.log().slice(logMark), "[access]", b.code);
          s.note(at(8, `a log line since step 2 with [access] and ${b.code}`), line === null ? "none" : "found", "found");
          s.note(at(8, "patient data in the whole log"), found(server.log(), [P1_NAME, P1_PHONE, SA_DIALOGUE]), []);

          // 9. Repair: the same four requests are 200 again, with their rows.
          for (const sql of b.repair) await db.query(sql);
          s.note(at(9, "after the repair: th1's four recorded requests"), await fourAs(cookie.th1), allOf(200));
          s.note(at(9, "events: five rows more"), await events(db), want.plus(...recordedRows("th1")));
        }

        s.verify("AE5, steps 1 to 9 for each of the four breaks");
      }),
    ONE_SERVER_MS,
  );

  it(
    "AE6: every recorded handler writes exactly its stated rows and every exempt handler, the handout page and the server-rendered documents write none; the handlers requested are exactly the inventory's recorded and exempt ones",
    () =>
      withCleanup(async (defer) => {
        // Done-when 3 (D1, D2, D14, D16). One server, as th1 unless said. On
        // main the first row count, before the first request, is
        // { error: "42P01" }.
        const db = await fixtureDb(defer, "ae6");
        const cookie = await cookiesFor(db);
        const server = await startOn(db, defer);
        const th1 = cookie.th1;

        expect(await events(db), "the rows before the first request").toEqual([]);

        const s = steps();
        const requested = new Set<string>();
        let seen = 0;
        /**
         * One request, then the rows it added. `handler` is its inventory
         * key (null for a document). `rows` is the rows expected, or a
         * function of the answer that gives them, called after the request
         * (#112: a patient_created row carries the reply's id). `error`,
         * when given, is the answer's expected `error` code.
         */
        const ask = async (
          handler: string | null,
          label: string,
          run: () => Promise<Answer>,
          status: number,
          rows: EventRow[] | ((a: Answer) => EventRow[]) = [],
          error?: string,
        ): Promise<Answer> => {
          if (handler !== null) requested.add(handler);
          const a = await run();
          const now = await events(db);
          const fresh = Array.isArray(now) ? now.slice(seen) : now;
          if (Array.isArray(now)) seen = now.length;
          const code = (a.json as { error?: unknown } | undefined)?.error;
          s.note(
            label,
            { status: a.status, ...(error === undefined ? {} : { error: code }), "new rows": fresh },
            { status, ...(error === undefined ? {} : { error }), "new rows": typeof rows === "function" ? rows(a) : rows },
          );
          return a;
        };
        const get = (url: string, who: string | null = th1) => () => call(server, "GET", url, who);
        const post = (url: string, body?: unknown, who: string | null = th1) => () => call(server, "POST", url, who, body);
        const patch = (url: string, body: unknown) => () => call(server, "PATCH", url, th1, body);

        // The three patient lists.
        await ask("GET /api/patients", "GET /api/patients", get("/api/patients"), 200);
        await ask("GET /api/dashboard", "GET /api/dashboard", get("/api/dashboard"), 200);
        await ask("GET /api/followup", "GET /api/followup", get("/api/followup"), 200);

        // The session list, recorded: the fixture's c1 sessions are sA (p1) and sF (p2).
        await ask("GET /api/sessions", "GET /api/sessions", get("/api/sessions"), 200, [
          patientOpened("c1", "th1", "p1"),
          patientOpened("c1", "th1", "p2"),
        ]);
        await ask("GET /api/sessions", "GET /api/sessions?patientId=p1", get("/api/sessions?patientId=p1"), 200, [
          patientOpened("c1", "th1", "p1"),
        ]);

        // Changes. #112 records the create, a PATCH that changes the
        // diagnosis and the finish (below); the session start, the other
        // PATCHes and consent stay write replies with no row.
        const createdPatient = await ask(
          "POST /api/patients",
          "POST /api/patients",
          post("/api/patients", { name: "مريض جديد", caseKey: "back" }),
          201,
          (a) => [["c1", "th1", String(idIn(a, "patient") ?? "no-patient-id"), "patient_created", null]],
        );
        const created = await ask("POST /api/sessions", "POST /api/sessions {patientId: p1}", post("/api/sessions", { patientId: "p1" }), 201);
        const sN = String(idIn(created, "session") ?? "no-session-id");
        await ask("PATCH /api/sessions/x", "PATCH /api/sessions/sN {dialogue}", patch(`/api/sessions/${sN}`, { dialogue: "نص" }), 200);
        await ask("PATCH /api/sessions/x", "PATCH /api/sessions/sN {}", patch(`/api/sessions/${sN}`, {}), 200);
        await ask("PATCH /api/sessions/x", "PATCH /api/sessions/sN {dx}", patch(`/api/sessions/${sN}`, { dx: "تشخيص" }), 200, [
          ["c1", "th1", "p1", "diagnosis_changed", sN],
        ]);
        await ask("POST /api/sessions/x/consent", "POST /api/sessions/sN/consent", post(`/api/sessions/${sN}/consent`), 200);

        // In-session requests. No model key in tests, so suggest is 502.
        await ask(
          "POST /api/sessions/x/suggest",
          "POST /api/sessions/sN/suggest",
          post(`/api/sessions/${sN}/suggest`, { dialogue: "نص" }),
          502,
          [],
          "not_configured",
        );
        const recording = await ask(
          "POST /api/recordings",
          "POST /api/recordings",
          post("/api/recordings", { sessionId: sN, mime: "audio/webm" }),
          201,
        );
        const r = String((recording.json as { id?: unknown } | undefined)?.id ?? "no-recording-id");
        await ask(
          "PUT /api/recordings/x/segments/x",
          "PUT /api/recordings/r/segments/0 (2048 raw bytes)",
          () =>
            send(server.base, "PUT", `/api/recordings/${r}/segments/0`, {
              headers: { ...nextIp(), ...cookieHeader(th1) },
              raw: new Uint8Array(2048).fill(7),
            }),
          200,
        );
        await ask("GET /api/recordings/x", "GET /api/recordings/r", get(`/api/recordings/${r}`), 200);
        // The worker is done with the segment before the retry puts it back.
        s.note("the segment settles after the upload", await segmentsSettled(db, r), "settled");
        await ask(
          "POST /api/recordings/x/segments/x/retry",
          "POST /api/recordings/r/segments/0/retry",
          post(`/api/recordings/${r}/segments/0/retry`),
          200,
        );

        // Model text from the request's own package: 503 with no model key.
        await ask("POST /api/report", "POST /api/report", post("/api/report", { pkg: "نص" }), 503, [], "not_configured");

        await ask("POST /api/sessions/x/finish", "POST /api/sessions/sN/finish", post(`/api/sessions/${sN}/finish`), 200, [
          ["c1", "th1", "p1", "session_finished", sN],
        ]);

        // The protected screens' routes.
        await ask("GET /api/appointments", "GET /api/appointments", get("/api/appointments"), 200);
        await ask(
          "POST /api/appointments",
          "POST /api/appointments",
          post("/api/appointments", { patientId: "p1", date: "2026-01-15", time: "09:00", type: "كشف" }),
          201,
        );
        await ask("PATCH /api/appointments/x", "PATCH /api/appointments/a1", patch("/api/appointments/a1", { status: "حضر" }), 200);
        await ask("GET /api/invoices", "GET /api/invoices", get("/api/invoices"), 200);
        await ask("POST /api/invoices", "POST /api/invoices", post("/api/invoices", { patientId: "p1", amount: 10 }), 201);
        await ask("PATCH /api/invoices/x", "PATCH /api/invoices/i1", patch("/api/invoices/i1", { paid: true }), 200);

        // The handout, with no cookie.
        await ask("POST /api/handout/x/log", "no cookie: POST /api/handout/tok_ae_a/log", post("/api/handout/tok_ae_a/log", { pain: 3 }, null), 200);
        await ask(null, "no cookie: GET /h/tok_ae_a", get("/h/tok_ae_a", null), 200);

        // Documents: the server renders them without recording.
        await ask(null, "document GET /session?id=sA", get("/session?id=sA"), 200);
        await ask(null, "document GET /session", get("/session"), 200);
        await ask(null, "document GET /patients/p1", get("/patients/p1"), 200);

        // The owner's audit view (#113): refused to a therapist with no row,
        // one audit_opened row for the owner, and the document records none.
        await ask("GET /api/patients/x/audit", "GET /api/patients/p1/audit as th1", get("/api/patients/p1/audit"), 403, [], "forbidden");
        await ask("GET /api/patients/x/audit", "GET /api/patients/p1/audit as own1", get("/api/patients/p1/audit", cookie.own1), 200, [
          ["c1", "own1", "p1", "audit_opened", null],
        ]);
        await ask(null, "document GET /patients/p1/audit as own1", get("/patients/p1/audit", cookie.own1), 200);

        // The owner's export (#132): refused to a therapist with no row; for
        // the owner one clinic_exported row per c1 patient (the seed's p1, p2
        // and p3 and the one created above), in ascending patient id.
        const newPatientId = String(idIn(createdPatient, "patient") ?? "no-patient-id");
        await ask("GET /api/export", "GET /api/export as th1", get("/api/export"), 403, [], "forbidden");
        await ask(
          "GET /api/export",
          "GET /api/export as own1",
          get("/api/export", cookie.own1),
          200,
          ["p1", "p2", "p3", newPatientId].sort().map((patient): EventRow => ["c1", "own1", patient, "clinic_exported", null]),
        );

        // The two by-id opens.
        await ask("GET /api/patients/x", "GET /api/patients/p1", get("/api/patients/p1"), 200, [patientOpened("c1", "th1", "p1")]);
        await ask("GET /api/sessions/x", "GET /api/sessions/sA", get("/api/sessions/sA"), 200, [sessionOpened("c1", "th1", "p1", "sA")]);

        // A handler listed as recorded or exempt with no request above fails here.
        const listed = Object.entries(INVENTORY.handlers)
          .filter(([, cls]) => RECORDED_CLASSES.includes(cls) || EXEMPT_CLASSES.includes(cls))
          .map(([key]) => key)
          .sort();
        s.note("the handler keys requested, against the inventory's recorded and exempt handlers", [...requested].sort(), listed);

        // The retried segment settles before the database is dropped.
        s.note("the segment settles after the retry", await segmentsSettled(db, r), "settled");

        s.verify("AE6");
      }),
    ONE_SERVER_MS,
  );

  it(
    "AE7: 0014_audit_events.sql applies under a BYPASSRLS owner that isn't a superuser to a database that already has data, changes no existing row, and leaves an empty audit_events owned by that role that mada_app can insert into only in a clinic's context",
    () =>
      withCleanup(async (defer) => {
        // The upgrade path (SCOPE 1). No server; SE10 (b)'s pattern. On main
        // the 0001–0013 control passes, then reading
        // migrations/0014_audit_events.sql gives ENOENT, not "applied".
        const o = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(o.url, BEFORE_0014), `control: 0001–0013 as ${o.role}`).toEqual(applied(BEFORE_0014));

        // As admin: c2, an owner, a patient and a session in each clinic
        // (c1 exists from 0002).
        await o.db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('c2', $1, $2)`, [C2_NAME, CREATED_AT]);
        for (const [clinic, staff, patient, session] of [
          ["c1", "o7a", "p7a", "s7a"],
          ["c2", "o7b", "p7b", "s7b"],
        ]) {
          await o.db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, 'حساب قائم', NULL, $2, $3)`, [
            staff,
            `${staff}@ae7.test`,
            CREATED_AT,
          ]);
          await o.db.query(`INSERT INTO memberships(staff_id, clinic_id, role, "createdAt") VALUES ($1, $2, 'owner', $3)`, [
            staff,
            clinic,
            CREATED_AT,
          ]);
          await o.db.query(`INSERT INTO patients(id, name, "caseKey", "createdAt", clinic_id) VALUES ($1, 'مريض قائم', 'back', $2, $3)`, [
            patient,
            CREATED_AT,
            clinic,
          ]);
          await insertSession(o.db, { id: session, clinic, patient, status: "draft", token: `tok_ae7_${session}`, staffId: staff });
        }
        const before = await snapshotRows(o.db);

        expect(await applyEach(o.url, [MIGRATION]), `${MIGRATION} as ${o.role}`).toEqual(applied([MIGRATION]));

        const s = steps();
        s.note("every table's rows after 0014: unchanged, plus an empty audit_events", await snapshotRows(o.db), { ...before, audit_events: [] });
        s.note(
          "audit_events' owner",
          (await o.db.query(`SELECT pg_get_userbyid(relowner) AS owner FROM pg_class WHERE oid = 'public.audit_events'::regclass`))[0]?.owner,
          o.role,
        );
        const row = insertEvent(patientOpened("c1", "o7a", "p7a"));
        s.note("as mada_app, c1 context: a valid insert", outcomeOf(await asApp(o.db, "c1", [row])), "ok");
        s.note("as mada_app, no context: the same insert", outcomeOf(await asApp(o.db, null, [row])), "42501");

        s.verify("AE7, after 0014");
      }),
    NO_SERVER_MS,
  );

  it(
    "AE9: listing sessions writes one patient_opened row for each distinct patient listed, in patient-id order, naming the signed-in account; an empty answer writes none; and if one patient's row can't be written the whole list is refused and no row is kept",
    () =>
      withCleanup(async (defer) => {
        // Done-when 1, 3 and 4 (D16, D17). One server. On main step 1's
        // first `events` is { error: "42P01" }.
        const db = await fixtureDb(defer, "ae9");
        const cookie = await cookiesFor(db);

        // Setup: a second draft for p1, and fixed list order [sF, sA2, sA]:
        // p2's session heads the list.
        await insertSession(db, { id: "sA2", clinic: "c1", patient: "p1", status: "draft", token: "tok_ae_a2" });
        for (const [id, createdAt] of [
          ["sA", "2026-01-01T00:00:00.000Z"],
          ["sA2", "2026-01-02T00:00:00.000Z"],
          ["sF", "2026-01-03T00:00:00.000Z"],
        ]) {
          await db.query(`UPDATE sessions SET "createdAt" = $2 WHERE id = $1`, [id, createdAt]);
        }
        expect(
          (await db.query(`SELECT id FROM sessions WHERE clinic_id = 'c1' ORDER BY "createdAt" COLLATE "C" DESC`)).map((r) => r.id),
          `setup: c1's sessions in listSessions' order`,
        ).toEqual(["sF", "sA2", "sA"]);

        const server = await startOn(db, defer);
        const LIST = "/api/sessions";
        const P1_LIST = "/api/sessions?patientId=p1";
        const WHOLE = ["sF", "sA2", "sA"];

        // 1. Nothing is recorded before the first request.
        expect(await events(db), "1. events before any request").toEqual([]);

        const s = steps();
        const want = ledger();

        // 1. Three sessions, two patients, one row each, p1 first.
        const before = await dbClock(db);
        const whole = await call(server, "GET", LIST, cookie.th1);
        const after = await dbClock(db);
        s.note(
          "1. th1 GET /api/sessions",
          {
            status: whole.status,
            keys: keysOf(whole),
            ids: sessionIds(whole),
            "sA's dialogue": sessionIn(whole, "sA")?.dialogue,
            "sF's report": sessionIn(whole, "sF")?.report,
          },
          { status: 200, keys: ["sessions"], ids: WHOLE, "sA's dialogue": SA_DIALOGUE, "sF's report": SF_REPORT },
        );
        s.note("1. events: p1 then p2", await events(db), want.plus(patientOpened("c1", "th1", "p1"), patientOpened("c1", "th1", "p2")));
        s.note("1. the rows' at", await atWindow(db, before, after), { rows: 2, "with at between the two clock readings": 2 });

        // 2. The per-patient form.
        const listed = async (url: string, who: string) => {
          const a = await call(server, "GET", url, who);
          return { status: a.status, ids: sessionIds(a) };
        };
        s.note("2. th1 GET /api/sessions?patientId=p1", await listed(P1_LIST, cookie.th1), { status: 200, ids: ["sA2", "sA"] });
        s.note("2. events: two sessions, one row", await events(db), want.plus(patientOpened("c1", "th1", "p1")));
        s.note("2. own1 GET /api/sessions?patientId=p2", await listed("/api/sessions?patientId=p2", cookie.own1), { status: 200, ids: ["sF"] });
        s.note("2. events", await events(db), want.plus(patientOpened("c1", "own1", "p2")));
        s.note("2. th1 GET /api/sessions?patientId= (an empty value)", await listed("/api/sessions?patientId=", cookie.th1), {
          status: 200,
          ids: WHOLE,
        });
        s.note("2. events: the whole list's two rows", await events(db), want.plus(patientOpened("c1", "th1", "p1"), patientOpened("c1", "th1", "p2")));

        // 3. Nothing returned, nothing recorded.
        for (const [who, url, why] of [
          ["th1", "/api/sessions?patientId=p3", "a patient with no session"],
          ["th1", "/api/sessions?patientId=nope", "no such patient"],
          ["th1", "/api/sessions?patientId=pZ", "c2's patient"],
          ["own2", "/api/sessions?patientId=p1", "c1's patient"],
        ] as const) {
          s.note(`3. ${who} GET ${url} (${why})`, statusText(await call(server, "GET", url, cookie[who])), NO_SESSIONS);
        }
        s.note("3. events: unchanged", await events(db), want.now());

        // 4. Nothing in the request chooses the account or the clinic.
        for (const { way, ask } of fourWays(server, cookie.th1, P1_LIST)) {
          const a = await ask();
          s.note(`4. th1 GET /api/sessions?patientId=p1 with ${way}`, { status: a.status, ids: sessionIds(a) }, { status: 200, ids: ["sA2", "sA"] });
          s.note(`4. events after ${way}`, await events(db), want.plus(patientOpened("c1", "th1", "p1")));
        }

        // 5. Signed out, and the other clinic.
        for (const url of [LIST, P1_LIST]) {
          s.note(`5. no cookie, GET ${url}`, shape(await call(server, "GET", url, null)), SIGNED_OUT);
          s.note(`5. the unknown cookie, GET ${url}`, shape(await call(server, "GET", url, UNKNOWN_SESSION_COOKIE)), SIGNED_OUT);
        }
        s.note("5. events: unchanged", await events(db), want.now());
        s.note("5. own2 GET /api/sessions", await listed(LIST, cookie.own2), { status: 200, ids: ["sZ"] });
        s.note("5. events", await events(db), want.plus(patientOpened("c2", "own2", "pZ")));

        // 6. One refused patient refuses the list: all the rows or none.
        await db.query(`ALTER TABLE audit_events ADD CONSTRAINT ae_refuse_one CHECK (patient_id <> 'p2') NOT VALID`);
        const rowsAtBreak = await countIn(db, "audit_events");
        s.note("6. rows once p2's row is refused", rowsAtBreak, want.now().length);
        const refusedWhole = await call(server, "GET", LIST, cookie.th1);
        s.note("6. th1 GET /api/sessions", { ...shape(refusedWhole), raw: told(refusedWhole).body }, { ...REFUSED, raw: REFUSED_BODY });
        s.note("6. rows: p1's row, inserted before p2's was refused, is not kept", await countIn(db, "audit_events"), rowsAtBreak);
        s.note("6. th1 GET /api/sessions?patientId=p2", shape(await call(server, "GET", "/api/sessions?patientId=p2", cookie.th1)), REFUSED);
        s.note("6. rows: unchanged", await countIn(db, "audit_events"), rowsAtBreak);
        s.note("6. th1 GET /api/sessions?patientId=p1", (await call(server, "GET", P1_LIST, cookie.th1)).status, 200);
        s.note("6. events: one row more", await events(db), want.plus(patientOpened("c1", "th1", "p1")));
        s.note(
          "6. th1 GET /api/sessions?patientId=p3",
          statusText(await call(server, "GET", "/api/sessions?patientId=p3", cookie.th1)),
          NO_SESSIONS,
        );
        s.note("6. events: unchanged", await events(db), want.now());
        const line = await logLine(() => server.log(), "[access]", "23514");
        s.note("6. a log line with [access] and 23514", line === null ? "none" : "found", "found");
        s.note("6. patient data in the log", found(server.log(), [P1_NAME, P1_PHONE, SA_DIALOGUE, SF_REPORT]), []);
        await db.query(`ALTER TABLE audit_events DROP CONSTRAINT ae_refuse_one`);
        s.note("6. after the constraint is dropped: th1 GET /api/sessions", (await call(server, "GET", LIST, cookie.th1)).status, 200);
        s.note("6. events: two rows more", await events(db), want.plus(patientOpened("c1", "th1", "p1"), patientOpened("c1", "th1", "p2")));

        s.verify("AE9, steps 1 to 6");
      }),
    ONE_SERVER_MS,
  );
});
