import { createHash, randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import {
  SERVER_START_MS,
  createTestDb,
  makeDataDir,
  migrate,
  startServer,
  testDatabaseUrl,
  withCleanup,
  type Server,
  type TestDb,
} from "./pg/harness.mjs";

// SL1–SL8 of #109 (a seat limit per clinic, set by the founder script),
// written before the implementation, in a separate session, from the approved
// spec (v2). PR 109-0 ships them with no app code and no migration, so every
// one is red on main by design, until 109a merges. SL9 is in
// pg-seats-client.test.ts.
//
// What each does on main, where neither 0012_seat_limit.sql,
// clinics.seat_limit, seat_limit_events nor the `seats` field of
// GET /api/staff exists:
//  - SL1: (a)'s 0001–0011 control passes, then reading
//    migrations/0012_seat_limit.sql gives ENOENT, not "applied".
//  - SL2: (a)'s 0001–0011 control passes, then reading
//    migrations/0012_seat_limit.sql throws ENOENT.
//  - SL3: to_regclass('public.seat_limit_events') is NULL.
//  - SL4: (1), mada_app's SELECT seat_limit, fails 42703 (no column).
//  - SL5, SL6: (1), own1's GET /api/staff, has no `seats`.
//  - SL7: (a), admin's UPDATE of seat_limit, fails 42703.
//  - SL8: to_regclass('public.seat_limit_events') is NULL.
//
// SL5 and SL6 assert their first HTTP answer on its own, before any SQL that
// names seat_limit, so on main they fail on the body, never with 42703.
// Times stay text and are compared in SQL.
//
// "Admin" is the harness's admin URL (`db.query`, `db.ownerUrl`), a
// superuser; its session_user is read with `SELECT session_user`. "As
// mada_app" is `db.url`, through `asApp`.
//
// The tests import no app code: everything goes through HTTP or SQL (SL1 and
// SL2 read the migration files as text). The helpers are copied from
// pg-staff-admin.test.ts. Nothing is shared.
//
// SE1–SE10 of #110 (adding or reactivating a therapist respects the seat
// limit), written before the implementation, in a separate session, from the
// approved spec (v2). PR 110-0 ships them with no app code and no migration,
// so every one is red on main by design, until 110a merges. SE11 is in
// pg-seats-client.test.ts.
//
// What each does on main, where staff_add and staff_reactivate (0011) never
// read clinics.seat_limit and 0013_seat_enforce.sql doesn't exist:
//  - SE1: step 3, the add at 5 of 5, answers 201.
//  - SE2: step 3, the reactivation at 5 of 5, answers 200 {"ok":true}.
//  - SE3: step 2, the add at 5 of 5, answers 201.
//  - SE4: step 1, the add at 4 of 2, answers 201.
//  - SE5: step 1's staff_add returns `added`.
//  - SE6: the seat_limit_reached entries read `added`, `taken`,
//    `taken_deactivated` and `reactivated`.
//  - SE7: (b)'s first probe succeeds, because main's staff_add holds no lock
//    on the clinic's row.
//  - SE8: step 1 gives eight 201s.
//  - SE9: the eleven-line block appears 0 times in staff_add's prosrc.
//  - SE10: (a)'s 0001–0012 control passes, then reading
//    migrations/0013_seat_enforce.sql throws ENOENT.
//
// #110 also edits SL4, on purpose: from 0013 staff_add and staff_reactivate
// read seat_limit, so step (8) expects exactly those two names, and the new
// step (8b) says no function mada_app may execute writes clinics or
// seat_limit_events. On main (8) gives [], so SL4 is red until 110a merges.
//
// #130 (PR 130-0) edits this file too, on purpose, each place marked "#130":
// SL3 gains the clinics_seat_limit_guard trigger and SL4 (10) expects the guard
// to refuse mada_app's update until the owner disables it; SL7 is rewritten for
// a limit that moves only with the subscription's seats, with its source; SL8
// (b) names `source` in every insert. These are red on main until 130a merges,
// by design. The `setLimit` helper (used by SL5 (6) and (7) and by SE1–SE9)
// becomes a dual write, and SE6's NULL-limit case disables every user trigger:
// both are GREEN on main and on 130a.
//
// In SE1–SE10 the step that is red on main has its own `expect`, before the
// test goes on. "Refused" over HTTP is 409 {"error":"seat_limit_reached"}
// with no-store. "Seats" is `seats` from own1's GET /api/staff. A "direct
// call" is one statement as mada_app on `db.url` with no clinic context
// (`outcome`). Every session is minted before any deactivation.

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** One server on a template copy: the first test in a run also pays for the migrating server start. */
const ONE_SERVER_MS = 2 * SERVER_START_MS + 120_000;
/** A test with no server. */
const NO_SERVER_MS = 120_000;

/** The fixed "createdAt" of the fixture's rows. */
const CREATED_AT = "2026-12-01T09:00:00.000Z";

/** Every clinic's limit unless set otherwise, and the floor of 0012's backfill (Q2). */
const STARTING_LIMIT = 5;
const MIGRATION = "0012_seat_limit.sql";

/** The migrations before 0012, in the runner's order. */
const BEFORE_0012 = [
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
];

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

type Account = {
  id: string;
  clinic: string;
  role: "owner" | "therapist";
  name: string;
  phone: string | null;
  email: string | null;
  /** The membership's deactivated_at; absent for an active account. */
  deactivatedAt?: string;
};

/** pg-staff-admin's six accounts, in its order, plus th1c, a deactivated c1 therapist (#109). */
const ACCOUNTS: Account[] = [
  { id: "own1", clinic: "c1", role: "owner", name: "مالكة العيادة", phone: "+966500000101", email: null },
  { id: "own1b", clinic: "c1", role: "owner", name: "مالك ثانٍ", phone: null, email: "own1b@clinic.test" },
  { id: "th1", clinic: "c1", role: "therapist", name: "د. ليلى الحربي", phone: "+966500000102", email: "th1@clinic.test" },
  { id: "th1b", clinic: "c1", role: "therapist", name: "د. فهد الدوسري", phone: "+966500000103", email: null },
  { id: "own2", clinic: "c2", role: "owner", name: "مالك العيادة الثانية", phone: "+966500000201", email: null },
  { id: "th2", clinic: "c2", role: "therapist", name: "د. سلمان العنزي", phone: null, email: "th2@clinic.test" },
  {
    id: "th1c",
    clinic: "c1",
    role: "therapist",
    name: "د. منى الشمري",
    phone: "+966500000104",
    email: null,
    deactivatedAt: CREATED_AT,
  },
];

/**
 * One test's database: a template copy (c1 with p1, p2 and p3), and as admin
 * clinic c2 and the fixture's seven accounts and memberships, every
 * "createdAt" CREATED_AT. Active seats: c1 4 (th1c is deactivated), c2 2.
 * `tag` keeps the copies' names apart.
 */
async function fixtureDb(defer: Defer, tag: string): Promise<Db> {
  const db = await templateCopy(defer, tag);
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, ["c2", C2_NAME, CREATED_AT]);
  for (const a of ACCOUNTS) {
    await db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, $2, $3, $4, $5)`, [
      a.id,
      a.name,
      a.phone,
      a.email,
      CREATED_AT,
    ]);
    await db.query(
      `INSERT INTO memberships(staff_id, clinic_id, role, "createdAt", deactivated_at) VALUES ($1, $2, $3, $4, $5)`,
      [a.id, a.clinic, a.role, CREATED_AT, a.deactivatedAt ?? null],
    );
  }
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
  contentType: string | null;
  headers: Headers;
  setCookies: string[];
};

/**
 * One request with the given headers and `redirect: "manual"`. `body`, when
 * given, is sent as it is, as application/json. Times out rather than
 * hanging.
 */
async function send(
  base: string,
  method: string,
  urlPath: string,
  { headers = {}, body }: { headers?: Record<string, string>; body?: string } = {},
): Promise<Answer> {
  const all: Record<string, string> = { ...headers };
  if (body !== undefined) all["content-type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(base + urlPath, { method, headers: all, body, redirect: "manual", signal: AbortSignal.timeout(15_000) });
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

/** A fresh X-Real-IP for each request: no two requests share an address. */
let ipCount = 0;
function nextIp(): Record<string, string> {
  ipCount++;
  return { "X-Real-IP": `10.109.${Math.floor(ipCount / 250)}.${(ipCount % 250) + 1}` };
}

/** A Cookie header for a cookie string, or none. */
const cookieHeader = (cookie: string | null): Record<string, string> => (cookie === null ? {} : { Cookie: cookie });

/** One request with a fresh address, the given cookie (or none), no Origin, and an optional JSON body (a string is sent as it is). */
const call = (server: Server, method: string, urlPath: string, cookie: string | null, body?: unknown) =>
  send(server.base, method, urlPath, {
    headers: { ...nextIp(), ...cookieHeader(cookie) },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });

/** An answer's status and body text. A long body (an HTML page) is cut short. */
const told = (a: Answer) => ({ status: a.status, body: a.text.length > 200 ? `${a.text.slice(0, 200)}…` : a.text });
const noStore = (a: Answer) => (a.headers.get("cache-control") ?? "").includes("no-store");

/** An answer as the assertions compare it: status, the JSON body (or the text, cut short), and whether it is no-store. */
const shape = (a: Answer) => ({ status: a.status, body: a.json !== undefined ? a.json : told(a).body, "no-store": noStore(a) });
/** A JSON error answer with no-store. */
const refusal = (status: number, error: string) => ({ status, body: { error }, "no-store": true });
const FORBIDDEN = refusal(403, "forbidden");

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

/** The rows of one table, as text, sorted. */
const tableText = async (db: Db, table: string) =>
  (await db.query(`SELECT t::text AS r FROM ${quoteIdent(table)} t ORDER BY 1`)).map((r) => r.r as string);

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

/** The admin's session_user on `db`. */
const adminRole = async (db: Db) => (await db.query(`SELECT session_user AS r`))[0].r as string;

/** Every seat-limit event, as admin, in id order. */
const eventsOf = (db: Db) => db.query(`SELECT clinic_id, old_limit, new_limit, actor, db_role FROM seat_limit_events ORDER BY id`);

/** One seat_limit_events row as `eventsOf` reads it. */
const event = (clinicId: string, oldLimit: number | null, newLimit: number, actor: string, dbRole: string) => ({
  clinic_id: clinicId,
  old_limit: oldLimit,
  new_limit: newLimit,
  actor,
  db_role: dbRole,
});

/* ─── As mada_app ──────────────────────────────────────────────────────── */

/** A statement for `asApp`: SQL text, or SQL with its parameters. */
type Statement = string | { sql: string; params?: unknown[] };
/** What `asApp` gives: the last statement's rows, or the first failure. */
type AppOutcome = { rows: Row[] } | { code: string | undefined; message: string };

/**
 * One transaction as mada_app on its own connection: BEGIN, then
 * app.clinic_id (transaction-local) when `clinic` is given, then each
 * statement in order, then COMMIT. At the first failure it rolls back and
 * returns the error's code and message. The connection is ended either way.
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
    return { code: err.code, message: err.message };
  } finally {
    await client.end();
  }
}

/* ─── Applying migrations as a chosen owner (W7's helpers) ─────────────── */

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

/* ─── The staff API ────────────────────────────────────────────────────── */

const listStaff = (server: Server, cookie: string | null) => call(server, "GET", "/api/staff", cookie);

/** A GET /api/staff answer's status, no-store and `seats` (or "no seats"). */
const seatsOf = (a: Answer) => ({
  status: a.status,
  "no-store": noStore(a),
  seats: (a.json as { seats?: unknown } | undefined)?.seats ?? "no seats",
});
/** A 200 no-store GET /api/staff with these seats. */
const SEATS = (used: number, limit: number) => ({ status: 200, "no-store": true, seats: { used, limit } });

/* ─── #110: what SE1–SE10 add ──────────────────────────────────────────── */

/** 0013 (#110): staff_add and staff_reactivate refuse at the seat limit. */
const ENFORCE_MIGRATION = "0013_seat_enforce.sql";
/** The migrations before 0013, in the runner's order. */
const BEFORE_0013 = [...BEFORE_0012, MIGRATION];

/** "Refused" over HTTP (#110 D5). */
const SEAT_REFUSAL = refusal(409, "seat_limit_reached");
/** A 200 `{"ok":true}` with no-store, as shape() gives it. */
const OK_NO_STORE = { status: 200, body: { ok: true }, "no-store": true };

/** One account of GET /api/staff's list, as far as these tests read it. */
type Listed = { id: string; name: string; phone: string | null; email: string | null; role: string; active: boolean };

const addStaff = (server: Server, cookie: string | null, body: unknown) => call(server, "POST", "/api/staff", cookie, body);
const deactivate = (server: Server, cookie: string | null, id: string) =>
  call(server, "POST", `/api/staff/${encodeURIComponent(id)}/deactivate`, cookie);
/** POST /api/staff/<id>/reactivate, with an optional body (the route must ignore it). */
const reactivate = (server: Server, cookie: string | null, id: string, body?: unknown) =>
  call(server, "POST", `/api/staff/${encodeURIComponent(id)}/reactivate`, cookie, body);

/** The `staff` array of a 200 GET /api/staff, or [] for any other answer. */
const staffOf = (a: Answer): Listed[] =>
  a.status === 200 && Array.isArray((a.json as { staff?: unknown } | undefined)?.staff) ? (a.json as { staff: Listed[] }).staff : [];

/** GET /api/auth/session's status for a cookie. */
const sessionStatus = async (server: Server, cookie: string | null) => (await call(server, "GET", "/api/auth/session", cookie)).status;

/**
 * An add's answer as the assertions compare it: 201 alone for a created
 * account (its body holds a generated id), otherwise its shape.
 */
const addAnswer = (a: Answer) => (a.status === 201 ? 201 : shape(a));

/** The Cookie header value's token hash. */
const hashOf = (cookie: string) => tokenHash(cookie.slice("mada_session=".length));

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

/** The rows of the named tables, as text, by table. */
async function tablesText(db: Db, tables: string[]): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const table of tables) out[table] = await tableText(db, table);
  return out;
}

/** The clinic's active memberships (#109's count), as admin. */
const activeIn = async (db: Db, clinic: string) =>
  (await db.query(`SELECT count(*)::int AS n FROM memberships WHERE clinic_id = $1 AND deactivated_at IS NULL`, [clinic]))[0].n as number;

/**
 * As admin, sets a clinic's seat limit, edited for #130 (PR 130-0) as a dual
 * write in one transaction: the cause `founder`, `UPDATE subscriptions SET
 * seats`, then `UPDATE clinics SET seat_limit`. On main the second write does
 * the work. From 130a the first one moves the limit and the second is a
 * no-op that passes the guard (its WHEN is false). GREEN on main and on
 * 130a, by design.
 */
async function setLimit(db: Db, clinic: string, limit: number): Promise<void> {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
    await client.query(`UPDATE subscriptions SET seats = $2, reason = 'اختبار' WHERE clinic_id = $1`, [clinic, limit]);
    await client.query(`UPDATE clinics SET seat_limit = $2 WHERE id = $1`, [clinic, limit]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/**
 * #134 (PR 134-0): a clinic inserted after migration is a 3-seat trial from
 * 134a on. This restores the old precondition (comped, 5 seats, no end) with
 * a founder write and a reason, so the test is green on main and on 134a. Run
 * it before any snapshot of the events.
 */
async function restoreComped(db: Db, clinic: string): Promise<void> {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
    await client.query(
      `UPDATE subscriptions SET status = 'comped', seats = $2, current_period_end = NULL, reason = 'اختبار' WHERE clinic_id = $1`,
      [clinic, STARTING_LIMIT],
    );
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/** Every staff_events row, as admin, in id order. */
const staffEventsOf = (db: Db) => db.query(`SELECT clinic_id, staff_id, kind, actor_id FROM staff_events ORDER BY id`);

/** One staff_events row as `staffEventsOf` reads it. */
const staffEvent = (clinicId: string, staffId: string, kind: string, actorId: string) => ({
  clinic_id: clinicId,
  staff_id: staffId,
  kind,
  actor_id: actorId,
});

/* Direct calls, as mada_app with no clinic context. */

const ADD = "SELECT staff_add($1, $2, $3, $4, $5, $6) AS r";
const DEACTIVATE = "SELECT staff_deactivate($1, $2, $3) AS r";
const REACTIVATE = "SELECT staff_reactivate($1, $2, $3) AS r";

/** One statement as `url`: the first row's `r`, or `ERR <code>: <message>` when it fails. */
async function outcome(url: string, sql: string, params: unknown[]): Promise<unknown> {
  try {
    return (await runOn(url, sql, params))[0]?.r ?? null;
  } catch (e) {
    const err = e as PgErr;
    return `ERR ${err.code}: ${err.message}`;
  }
}

/** A direct call that must fail with SQLSTATE `code`. */
const failsWith = (code: string) => expect.stringMatching(new RegExp(`^ERR ${code}:`));

/**
 * The body of the last `CREATE [OR REPLACE] FUNCTION public.<name>(` in a
 * migration file: the text after the next `AS $$`, up to the next `\n$$;`.
 * Throws when there is no such header, or no `AS $$` or `\n$$;` after it.
 */
function functionBody(file: string, name: string): string {
  const text = readMigration(file);
  const headers = [...text.matchAll(new RegExp("^CREATE(?: OR REPLACE)? FUNCTION public\\." + name + "\\(", "gm"))];
  const header = headers.at(-1);
  if (header?.index === undefined) {
    throw new Error(`functionBody: migrations/${file} has no CREATE FUNCTION public.${name}( line`);
  }
  const open = text.indexOf("AS $$", header.index);
  if (open === -1) {
    throw new Error(`functionBody: migrations/${file} has no AS $$ after the last public.${name} header`);
  }
  const start = open + "AS $$".length;
  const close = text.indexOf("\n$$;", start);
  if (close === -1) {
    throw new Error(`functionBody: migrations/${file} has no closing $$; for public.${name}`);
  }
  return text.slice(start, close);
}

/** A function body's lines, each trimmed, the blank ones dropped (O27's). */
const linesOf = (body: string) =>
  body
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");

/** Where `run` appears in `lines` as consecutive lines: each index it starts at. */
const runsOf = (lines: string[], run: string[]) => lines.flatMap((_, j) => (run.every((l, k) => lines[j + k] === l) ? [j] : []));

/* Held connections (SE7). */

/** A connection kept open, with its backend's pid. */
type Held = { client: pg.Client; pid: number };

/**
 * A `pg.Client` as mada_app on `db`, kept open, with its pg_backend_pid().
 * Closed by `defer`; a statement still waiting then ends with an error, which
 * `sendOn` turns into an answer.
 */
async function held(db: Db, defer: Defer): Promise<Held> {
  const client = new pg.Client({ connectionString: db.url });
  // A connection the server closes first must not raise an unhandled 'error'.
  client.on("error", () => {});
  await client.connect();
  defer(() => client.end());
  const pid = (await client.query(`SELECT pg_backend_pid() AS pid`)).rows[0].pid as number;
  return { client, pid };
}

/** What `sendOn`'s `state` gives until the statement answers. */
const PENDING = "pending";

/**
 * Sends one statement on a held connection without awaiting it. `state()` is
 * PENDING until it answers, then the first row's `r` (or `ERR <code>:
 * <message>`); `answer` resolves with the same and never rejects.
 */
function sendOn(h: Held, sql: string, params: unknown[]) {
  let state: unknown = PENDING;
  const answer: Promise<unknown> = h.client.query(sql, params).then(
    (res) => (state = (res.rows[0] as Row | undefined)?.r ?? null),
    (e: PgErr) => (state = `ERR ${e.code}: ${e.message}`),
  );
  return { answer, state: () => state };
}

/** One statement on a held connection, awaited: the first row's `r`, or `ERR <code>: <message>`. */
const runHeld = (h: Held, sql: string, params: unknown[] = []) => sendOn(h, sql, params).answer;

/** `p`'s value, or "no answer within <ms> ms". The timer is cleared either way. */
async function within(p: Promise<unknown>, ms: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve(`no answer within ${ms} ms`), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * As admin, on one connection, polls pg_stat_activity every 50 ms for up to
 * 10 s until backend `pid` has wait_event_type 'Lock'. Gives what it last
 * saw, so the caller asserts on it.
 */
async function waitingOnLock(db: Db, pid: number): Promise<{ type: string | null; event: string | null }> {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const [row] = (await client.query(`SELECT wait_event_type, wait_event FROM pg_stat_activity WHERE pid = $1`, [pid])).rows as Row[];
      const seen = { type: (row?.wait_event_type as string | null | undefined) ?? null, event: (row?.wait_event as string | null | undefined) ?? null };
      if (seen.type === "Lock" || Date.now() > deadline) return seen;
      await sleep(50);
    }
  } finally {
    await client.end();
  }
}

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("a seat limit per clinic (#109)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "SL1: 0012_seat_limit.sql under a BYPASSRLS owner starts each existing clinic at the larger of 5 and its active memberships, records one backfill event per clinic, changes no membership, and leaves an integer NOT NULL column with default 5 and a non-negative check",
    () =>
      withCleanup(async (defer) => {
        // Done-when "every clinic has a limit" and "every change recorded".
        // No server. On main (a)'s control passes, then reading
        // migrations/0012_seat_limit.sql gives ENOENT, not "applied".

        // (a) A BYPASSRLS owner that isn't a superuser: the control.
        const a = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(a.url, BEFORE_0012), `(a) control: 0001–0011 as ${a.role}`).toEqual(applied(BEFORE_0012));

        // (b) As admin: cA with an owner, an active and a deactivated
        // therapist; cB with an owner, six active and two deactivated
        // therapists. c1 has no members.
        await a.db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('cA', 'عيادة أ', $1), ('cB', 'عيادة ب', $1)`, [
          CREATED_AT,
        ]);
        const members: [string, string, "owner" | "therapist", boolean][] = [
          ["oA", "cA", "owner", true],
          ["tA", "cA", "therapist", true],
          ["tA2", "cA", "therapist", false],
          ["oB", "cB", "owner", true],
          ...[1, 2, 3, 4, 5, 6].map((n): [string, string, "therapist", boolean] => [`tB${n}`, "cB", "therapist", true]),
          ["tB7", "cB", "therapist", false],
          ["tB8", "cB", "therapist", false],
        ];
        for (const [id, clinic, role, active] of members) {
          await a.db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, 'حساب اختبار', NULL, $2, $3)`, [
            id,
            `${id.toLowerCase()}@sl1.test`,
            CREATED_AT,
          ]);
          await a.db.query(
            `INSERT INTO memberships(staff_id, clinic_id, role, "createdAt", deactivated_at) VALUES ($1, $2, $3, $4, $5)`,
            [id, clinic, role, CREATED_AT, active ? null : CREATED_AT],
          );
        }
        const membershipsBefore = await tableText(a.db, "memberships");
        const staffEventsBefore = await tableText(a.db, "staff_events");

        // (c)
        expect(await applyEach(a.url, [MIGRATION]), `(c) ${MIGRATION} as ${a.role}`).toEqual(applied([MIGRATION]));

        // (d)
        const ids = (await a.db.query(`SELECT id FROM clinics ORDER BY id`)).map((r) => r.id as string);
        const limits: Record<string, number> = { c1: STARTING_LIMIT, cA: STARTING_LIMIT, cB: 7 };
        expect(
          {
            "seat_limit by clinic": await a.db.query(`SELECT id, seat_limit FROM clinics ORDER BY id`),
            events: await eventsOf(a.db),
            memberships: await tableText(a.db, "memberships"),
            staff_events: await tableText(a.db, "staff_events"),
            "the column": await a.db.query(
              `SELECT data_type, is_nullable, column_default FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'clinics' AND column_name = 'seat_limit'`,
            ),
            "constraint clinics_seat_limit_check": await a.db.query(
              `SELECT contype FROM pg_constraint WHERE conrelid = 'public.clinics'::regclass AND conname = 'clinics_seat_limit_check'`,
            ),
          },
          `(d) after ${MIGRATION}`,
        ).toEqual({
          "seat_limit by clinic": [
            { id: "c1", seat_limit: STARTING_LIMIT },
            { id: "cA", seat_limit: STARTING_LIMIT },
            { id: "cB", seat_limit: 7 },
          ],
          events: ids.map((id) => event(id, null, limits[id], MIGRATION, a.role)),
          memberships: membershipsBefore,
          staff_events: staffEventsBefore,
          "the column": [{ data_type: "integer", is_nullable: "NO", column_default: String(STARTING_LIMIT) }],
          "constraint clinics_seat_limit_check": [{ contype: "c" }],
        });

        // (e) As admin.
        const admin = await adminRole(a.db);
        const eventsBefore = await eventsOf(a.db);
        const insertClinic = async (id: string, limit?: number | null) => {
          const err = await pgError(() =>
            limit === undefined
              ? a.db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, 'عيادة', $2)`, [id, CREATED_AT])
              : a.db.query(`INSERT INTO clinics(id, name, "createdAt", seat_limit) VALUES ($1, 'عيادة', $2, $3)`, [id, CREATED_AT, limit]),
          );
          return err === null ? "inserted" : err;
        };
        const cN = await insertClinic("cN");
        const cX = await insertClinic("cX", null);
        const cY = await insertClinic("cY", -1);
        expect(
          {
            "cN, no seat_limit": cN,
            "cN's seat_limit": await a.db.query(`SELECT seat_limit FROM clinics WHERE id = 'cN'`),
            "cX, seat_limit NULL": typeof cX === "string" ? cX : cX.code,
            "cY, seat_limit -1": typeof cY === "string" ? cY : { code: cY.code, constraint: cY.constraint ?? null },
            events: await eventsOf(a.db),
          },
          `(e) admin (${admin}) inserts clinics`,
        ).toEqual({
          "cN, no seat_limit": "inserted",
          "cN's seat_limit": [{ seat_limit: STARTING_LIMIT }],
          "cX, seat_limit NULL": "23502",
          "cY, seat_limit -1": { code: "23514", constraint: "clinics_seat_limit_check" },
          events: [...eventsBefore, event("cN", null, STARTING_LIMIT, admin, admin)],
        });
      }),
    NO_SERVER_MS,
  );

  it(
    "SL2: 0012_seat_limit.sql refuses a migrating role that is neither superuser nor BYPASSRLS with P0001 and leaves no column, table or function behind",
    () =>
      withCleanup(async (defer) => {
        // Done-when "every clinic has a limit" (the guard). No server. O28's
        // pattern. On main (a)'s control passes, then reading
        // migrations/0012_seat_limit.sql throws ENOENT.
        const a = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(a.url, BEFORE_0012), `(a) control: 0001–0011 as ${a.role}`).toEqual(applied(BEFORE_0012));
        await runOn(testDatabaseUrl(), `ALTER ROLE ${a.role} NOBYPASSRLS`);
        const seatSql = readMigration(MIGRATION);
        const refused = await pgError(() => applyAs(a.url, seatSql));
        const message = refused?.message ?? "";
        expect(
          {
            code: refused?.code ?? null,
            "message contains the role's name": message.includes(a.role),
            "message contains seat_limit": message.includes("seat_limit"),
            "message matches /superuser/i": /superuser/i.test(message),
            "message matches /BYPASSRLS/i": /BYPASSRLS/i.test(message),
            "clinics.seat_limit": await a.db.query(
              `SELECT column_name FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'clinics' AND column_name = 'seat_limit'`,
            ),
            "to_regclass('public.seat_limit_events')": (await a.db.query(`SELECT to_regclass('public.seat_limit_events')::text AS t`))[0].t,
            "to_regprocedure('public.seat_limit_record()')": (
              await a.db.query(`SELECT to_regprocedure('public.seat_limit_record()')::text AS p`)
            )[0].p,
          },
          `${MIGRATION} as ${a.role} after NOBYPASSRLS: ${refused === null ? "applied" : message}`,
        ).toEqual({
          code: "P0001",
          "message contains the role's name": true,
          "message contains seat_limit": true,
          "message matches /superuser/i": true,
          "message matches /BYPASSRLS/i": true,
          "clinics.seat_limit": [],
          "to_regclass('public.seat_limit_events')": null,
          "to_regprocedure('public.seat_limit_record()')": null,
        });
      }),
    NO_SERVER_MS,
  );

  it(
    "SL3: a fresh database has c1 at 5 with one backfill event, the two triggers calling an invoker function with a pinned search_path that only the owner may execute, and seat_limit_events under ENABLE and FORCE row-level security with no privilege for mada_app",
    () =>
      withCleanup(async (defer) => {
        // Done-when "every clinic has a limit" and "every change recorded"
        // (D4, D6). No server of its own: a template copy.
        // On main to_regclass('public.seat_limit_events') is NULL.
        const db = await templateCopy(defer, "sl3");
        expect(
          (await db.query(`SELECT to_regclass('public.seat_limit_events')::text AS t`))[0].t,
          "to_regclass('public.seat_limit_events')",
        ).not.toBeNull();

        const admin = await adminRole(db);
        const [fn] = await db.query(
          `SELECT p.prosecdef, p.proconfig, p.prosrc,
                  ARRAY(SELECT DISTINCT a.grantee::regrole::text FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                        WHERE a.grantee <> 0 AND a.grantee <> p.proowner ORDER BY 1) AS "other grantees",
                  EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0) AS "PUBLIC holds a privilege",
                  has_function_privilege('mada_app', p.oid, 'EXECUTE') AS "mada_app may execute"
           FROM pg_proc p WHERE p.oid = to_regprocedure('public.seat_limit_record()')`,
        );
        const src = String(fn?.prosrc ?? "");
        const [rls] = await db.query(
          `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = to_regclass('public.seat_limit_events')`,
        );
        const [privileges] = await db.query(
          `SELECT ARRAY(SELECT p FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) WITH ORDINALITY AS t(p, n)
                        WHERE has_table_privilege('mada_app', 'public.seat_limit_events', p) ORDER BY n) AS held`,
        );
        expect(
          {
            "c1's seat_limit": await db.query(`SELECT seat_limit FROM clinics WHERE id = 'c1'`),
            events: await eventsOf(db),
            "non-internal triggers on clinics": await db.query(
              `SELECT t.tgname, t.tgenabled, p.proname FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
               WHERE t.tgrelid = 'public.clinics'::regclass AND NOT t.tgisinternal ORDER BY t.tgname`,
            ),
            seat_limit_record:
              fn === undefined
                ? "no such function"
                : {
                    prosecdef: fn.prosecdef,
                    proconfig: fn.proconfig,
                    "other grantees": fn["other grantees"],
                    "PUBLIC holds a privilege": fn["PUBLIC holds a privilege"],
                    "mada_app may execute": fn["mada_app may execute"],
                    "prosrc contains public.seat_limit_events": src.includes("public.seat_limit_events"),
                    "prosrc matches /\\bdelete\\b/i": /\bdelete\b/i.test(src),
                    "prosrc matches /\\btruncate\\b/i": /\btruncate\b/i.test(src),
                  },
            "seat_limit_events relrowsecurity, relforcerowsecurity": rls ?? null,
            "mada_app's privileges on seat_limit_events": privileges.held,
          },
          `a fresh database (admin ${admin}); seat_limit_record's prosrc: ${src}`,
        ).toEqual({
          "c1's seat_limit": [{ seat_limit: STARTING_LIMIT }],
          events: [event("c1", null, STARTING_LIMIT, MIGRATION, admin)],
          "non-internal triggers on clinics": [
            { tgname: "clinics_seat_limit_changed", tgenabled: "O", proname: "seat_limit_record" },
            // 0019_seat_limit_follows_subscription.sql (#130, PR 130-0): red
            // on main until 130a merges, by design.
            { tgname: "clinics_seat_limit_guard", tgenabled: "O", proname: "seat_limit_guard" },
            { tgname: "clinics_seat_limit_inserted", tgenabled: "O", proname: "seat_limit_record" },
            // 0018_subscriptions.sql (#129, PR 129-0): red on main until
            // 129a merges, by design.
            { tgname: "clinics_subscription_created", tgenabled: "O", proname: "subscription_create_default" },
          ],
          seat_limit_record: {
            prosecdef: false,
            proconfig: ["search_path=public, pg_temp"],
            "other grantees": [],
            "PUBLIC holds a privilege": false,
            "mada_app may execute": false,
            "prosrc contains public.seat_limit_events": true,
            "prosrc matches /\\bdelete\\b/i": false,
            "prosrc matches /\\btruncate\\b/i": false,
          },
          "seat_limit_events relrowsecurity, relforcerowsecurity": { relrowsecurity: true, relforcerowsecurity: true },
          "mada_app's privileges on seat_limit_events": [],
        });
      }),
    ONE_SERVER_MS,
  );

  it(
    "SL4: mada_app can read the limit but can't update it (with or without a clinic context or the setting), insert a clinic, alter the column or disable a trigger, and may execute no function that names seat_limit except staff_add and staff_reactivate, and none but clinic_profile_save (name only) and signup_complete that writes clinics or seat_limit_events; with the grants added on a copy the same update is refused by the seat-limit guard, and succeeds and is recorded with the source owner only when the owner disables it",
    () =>
      withCleanup(async (defer) => {
        // Done-when "the app role can't change the limit" (D1). R4 (not
        // edited) holds the exact grants. A template copy, no server.
        // On main (1) fails 42703 (no column), not with c1's limit.
        const db = await templateCopy(defer, "sl4");
        const UPDATE_C1 = `UPDATE clinics SET seat_limit = 99 WHERE id = 'c1'`;

        // (1)
        expect(
          await asApp(db, "c1", [`SELECT seat_limit FROM clinics WHERE id = 'c1'`]),
          "(1) mada_app with c1 context: SELECT seat_limit FROM clinics WHERE id = 'c1'",
        ).toEqual({ rows: [{ seat_limit: STARTING_LIMIT }] });

        const c1Limit = () => db.query(`SELECT seat_limit FROM clinics WHERE id = 'c1'`);
        const limitBefore = await c1Limit();
        const eventsBefore = await tableText(db, "seat_limit_events");
        const DENIED = { code: "42501", message: "permission denied for table clinics" };
        const NOT_OWNER = { code: "42501", message: expect.stringMatching(/must be owner of table clinics/) };

        // (8) and (8b), edited for #110 (PR 110-0): from 0013 staff_add and
        // staff_reactivate read seat_limit, so the guard is "may read it, may
        // not write it". Red on main until 110a merges, by design: on main
        // (8) gives [].
        // (8b) tests each prosrc in JavaScript: in a Postgres regex `\b` is a
        // backspace, so this pattern would never match with SQL `~*`.
        const WRITES_SEATS = /(insert\s+into|update|delete\s+from|truncate)\s+(only\s+)?(public\.)?"?(clinics|seat_limit_events)\b/i;
        /** As admin: every function in public whose prosrc matches WRITES_SEATS, with whether mada_app may execute it. */
        const seatWriters = async () =>
          (
            await db.query(
              `SELECT p.proname, p.prosrc, has_function_privilege('mada_app', p.oid, 'EXECUTE') AS executable
               FROM pg_proc p
               WHERE p.pronamespace = 'public'::regnamespace
               ORDER BY 1`,
            )
          )
            .filter((f) => WRITES_SEATS.test(String(f.prosrc)))
            .map((f) => ({ proname: f.proname, "mada_app may execute": f.executable }));

        // (2)–(9)
        expect(
          {
            "(2) c1 context: UPDATE": await asApp(db, "c1", [UPDATE_C1]),
            "(3) no context: UPDATE": await asApp(db, null, [UPDATE_C1]),
            "(4) c1 context: set_config('mada.seat_limit_by', 'x', true), then UPDATE": await asApp(db, "c1", [
              `SELECT set_config('mada.seat_limit_by', 'x', true)`,
              UPDATE_C1,
            ]),
            "(5) c1 context: INSERT INTO clinics with seat_limit 99": await asApp(db, "c1", [
              `INSERT INTO clinics(id, name, "createdAt", seat_limit) VALUES ('c9', 'x', '2026-12-07T00:00:00.000Z', 99)`,
            ]),
            "(6) c1 context: ALTER COLUMN seat_limit SET DEFAULT 99": await asApp(db, "c1", [
              `ALTER TABLE clinics ALTER COLUMN seat_limit SET DEFAULT 99`,
            ]),
            "(7) c1 context: DISABLE TRIGGER clinics_seat_limit_changed": await asApp(db, "c1", [
              `ALTER TABLE clinics DISABLE TRIGGER clinics_seat_limit_changed`,
            ]),
            "(8) as admin: functions in public mada_app may execute whose prosrc matches /seat_limit/i": await db.query(
              `SELECT p.proname FROM pg_proc p
               WHERE p.pronamespace = 'public'::regnamespace
                 AND has_function_privilege('mada_app', p.oid, 'EXECUTE') AND p.prosrc ~* 'seat_limit'
               ORDER BY 1`,
            ),
            "(8b) as admin: functions in public mada_app may execute whose prosrc writes clinics or seat_limit_events": (
              await seatWriters()
            )
              .filter((f) => f["mada_app may execute"] === true)
              .map((f) => f.proname),
            "(8b) control: seat_limit_record among the functions whose prosrc matches": (await seatWriters()).filter(
              (f) => f.proname === "seat_limit_record",
            ),
            "(9) c1's seat_limit": await c1Limit(),
            "(9) seat_limit_events": await tableText(db, "seat_limit_events"),
          },
          "(2)–(9) as mada_app",
        ).toEqual({
          "(2) c1 context: UPDATE": DENIED,
          "(3) no context: UPDATE": DENIED,
          "(4) c1 context: set_config('mada.seat_limit_by', 'x', true), then UPDATE": DENIED,
          "(5) c1 context: INSERT INTO clinics with seat_limit 99": DENIED,
          "(6) c1 context: ALTER COLUMN seat_limit SET DEFAULT 99": NOT_OWNER,
          "(7) c1 context: DISABLE TRIGGER clinics_seat_limit_changed": NOT_OWNER,
          "(8) as admin: functions in public mada_app may execute whose prosrc matches /seat_limit/i": [
            { proname: "staff_add" },
            { proname: "staff_reactivate" },
          ],
          // #267 (PR 267-0): clinic_profile_save writes clinics, name only. Red on main
          // until 267a merges, by design.
          "(8b) as admin: functions in public mada_app may execute whose prosrc writes clinics or seat_limit_events": [
            "clinic_profile_save",
            // #271 (PR 271-0): red on main until 271a merges, by design.
            "signup_complete",
          ],
          "(8b) control: seat_limit_record among the functions whose prosrc matches": [
            { proname: "seat_limit_record", "mada_app may execute": false },
          ],
          "(9) c1's seat_limit": limitBefore,
          "(9) seat_limit_events": eventsBefore,
        });

        // (10) Control, on the same copy, edited for #130 (PR 130-0): with the
        // grants, (2) is refused by the guard on seat_limit (55000, nothing
        // changed). Only with that trigger disabled by the owner, and the
        // cause `owner` set in the mada_app transaction, does it succeed and
        // get recorded with that source, so the refusal above can fail. Red
        // on main until 130a merges, by design: on main the grants alone let
        // (2) through.
        await db.query(`GRANT UPDATE (seat_limit) ON clinics TO mada_app`);
        await db.query(`GRANT INSERT ON seat_limit_events TO mada_app`);
        expect(await asApp(db, "c1", [UPDATE_C1]), "(10) (2) with the grants: refused by the guard").toMatchObject({ code: "55000" });
        expect(
          { "c1's seat_limit": await c1Limit(), "seat_limit_events": await tableText(db, "seat_limit_events") },
          "(10) after the refused update",
        ).toEqual({ "c1's seat_limit": limitBefore, seat_limit_events: eventsBefore });
        await db.query(`ALTER TABLE clinics DISABLE TRIGGER clinics_seat_limit_guard`);
        const granted = await asApp(db, "c1", [`SELECT set_config('mada.subscription_cause', 'owner', true)`, UPDATE_C1]);
        expect(
          {
            "(2) again": granted,
            "c1's seat_limit": await c1Limit(),
            "the last event": (await eventsOf(db)).at(-1) ?? null,
            "its source": (await db.query(`SELECT source FROM seat_limit_events ORDER BY id DESC LIMIT 1`)).map((r) => r.source),
          },
          "(10) control: (2) with the guard disabled and the cause owner",
        ).toEqual({
          "(2) again": { rows: [] },
          "c1's seat_limit": [{ seat_limit: 99 }],
          "the last event": event("c1", STARTING_LIMIT, 99, "mada_app", "mada_app"),
          "its source": ["owner"],
        });
      }),
    ONE_SERVER_MS,
  );

  it(
    "SL5: GET /api/staff gives the owner seats { used, limit }: active memberships in the clinic, owners included, deactivated ones not, following deactivation, reactivation and an add, not capped by the limit; a therapist gets 403 and a signed-out request 401, without seats",
    () =>
      withCleanup(async (defer) => {
        // Done-when "seats used = active memberships" and "the owner sees used
        // and limit on /staff" (D2, D9).
        // On main (1), own1's GET /api/staff, has no `seats`.
        const db = await fixtureDb(defer, "sl5");
        await restoreComped(db, "c2"); // #134 (PR 134-0): precondition restored, green on main and on 134a.
        const server = await startOn(db, defer);
        const own1 = await sessionFor(db, "own1");
        const own2 = await sessionFor(db, "own2");
        const th1b = await sessionFor(db, "th1b");

        // (1) On its own, before any SQL that names seat_limit.
        const first = await listStaff(server, own1);
        const body = first.json as Record<string, unknown> | undefined;
        expect(
          {
            status: first.status,
            "no-store": noStore(first),
            "body keys, sorted": Object.keys(body ?? {}).sort(),
            seats: body?.seats ?? "no seats",
          },
          `(1) own1: GET /api/staff ${JSON.stringify(told(first))}`,
        ).toEqual({
          status: 200,
          "no-store": true,
          "body keys, sorted": ["seats", "staff"],
          seats: { used: 4, limit: STARTING_LIMIT },
        });

        const s = steps();
        s.note("(2) own2: GET /api/staff", seatsOf(await listStaff(server, own2)), SEATS(2, STARTING_LIMIT));

        s.note("(3) own1: POST /api/staff/th1/deactivate", (await call(server, "POST", "/api/staff/th1/deactivate", own1)).status, 200);
        s.note("(3) own1: GET /api/staff", seatsOf(await listStaff(server, own1)), SEATS(3, STARTING_LIMIT));

        s.note("(4) own1: POST /api/staff/th1c/reactivate", (await call(server, "POST", "/api/staff/th1c/reactivate", own1)).status, 200);
        s.note("(4) own1: GET /api/staff", seatsOf(await listStaff(server, own1)), SEATS(4, STARTING_LIMIT));

        s.note(
          "(5) own1: POST /api/staff",
          (await call(server, "POST", "/api/staff", own1, { name: "د. ريم العتيبي", identifier: "+966500000105" })).status,
          201,
        );
        s.note("(5) own1: GET /api/staff", seatsOf(await listStaff(server, own1)), SEATS(5, STARTING_LIMIT));

        await setLimit(db, "c2", 9);
        s.note("(6) after admin sets c2's limit to 9: own2 GET /api/staff", seatsOf(await listStaff(server, own2)), SEATS(2, 9));
        s.note("(6) own1: GET /api/staff", seatsOf(await listStaff(server, own1)), SEATS(5, STARTING_LIMIT));

        await setLimit(db, "c1", 2);
        s.note("(7) after admin sets c1's limit to 2: own1 GET /api/staff (not capped)", seatsOf(await listStaff(server, own1)), SEATS(5, 2));

        s.note("(8) th1b: GET /api/staff", shape(await listStaff(server, th1b)), FORBIDDEN);
        s.note("(9) no cookie: GET /api/staff", shape(await listStaff(server, null)), refusal(401, "signed_out"));
        s.verify();
      }),
    ONE_SERVER_MS,
  );

  it(
    "SL6: a seat is a membership, not an account: with the one-clinic rule dropped, an account active in two clinics counts in each, and a membership deactivated here doesn't count even if the account is active elsewhere",
    () =>
      withCleanup(async (defer) => {
        // Done-when "seats used = active memberships; deactivated don't
        // count" (D2).
        // On main (1), own1's GET /api/staff, has no `seats`.
        const db = await fixtureDb(defer, "sl6");
        await restoreComped(db, "c2"); // #134 (PR 134-0): precondition restored, green on main and on 134a.
        const server = await startOn(db, defer);
        const own1 = await sessionFor(db, "own1");
        const own2 = await sessionFor(db, "own2");

        // (1) The control, on its own.
        expect(seatsOf(await listStaff(server, own1)), "(1) own1: GET /api/staff").toEqual(SEATS(4, STARTING_LIMIT));

        // (2) As admin.
        await db.query(`ALTER TABLE memberships DROP CONSTRAINT memberships_one_clinic_per_staff`);
        await db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ('x1', 'حساب في عيادتين', '+966500000106', NULL, $1)`, [
          CREATED_AT,
        ]);
        await db.query(
          `INSERT INTO memberships(staff_id, clinic_id, role, "createdAt", deactivated_at)
           VALUES ('x1', 'c1', 'therapist', $1, NULL), ('x1', 'c2', 'therapist', $1, NULL),
                  ('th2', 'c1', 'therapist', $1, now()), ('th1b', 'c2', 'therapist', $1, now())`,
          [CREATED_AT],
        );

        // (3)
        expect(
          { own1: seatsOf(await listStaff(server, own1)), own2: seatsOf(await listStaff(server, own2)) },
          "(3) GET /api/staff as own1 and own2",
        ).toEqual({ own1: SEATS(5, STARTING_LIMIT), own2: SEATS(3, STARTING_LIMIT) });
      }),
    ONE_SERVER_MS,
  );

  it(
    "SL7: every change of a clinic's limit is recorded with its source, by the subscription's change: a direct update is refused, the role or the transaction's mada.seat_limit_by is the actor, the setting doesn't outlive its transaction, a same-value or name-only update records nothing, and each new clinic is recorded",
    () =>
      withCleanup(async (defer) => {
        // Done-when "every change recorded" (D4, D5), rewritten for #130 (PR
        // 130-0): from 130a the limit changes only with the subscription's
        // seats. A template copy, no server. As admin, on one held
        // connection. Red on main until 130a merges, by design: on main (a)
        // succeeds, not 55000.
        const db = await templateCopy(defer, "sl7");
        const client = new pg.Client({ connectionString: db.ownerUrl });
        await client.connect();
        defer(() => client.end());
        const R = (await client.query(`SELECT session_user AS r`)).rows[0].r as string;
        const run = (sql: string, params?: unknown[]) => pgError(() => client.query(sql, params));
        const withSource = () =>
          db.query(`SELECT clinic_id, old_limit, new_limit, actor, db_role, source FROM seat_limit_events ORDER BY id`);

        // (a) A direct update is refused by the guard.
        expect(
          (await run(`UPDATE clinics SET seat_limit = 7 WHERE id = 'c1'`))?.code ?? "ok",
          "(a) UPDATE clinics SET seat_limit = 7",
        ).toBe("55000");

        // (b)–(e)
        const t0 = await dbClock(db);
        const founder = `UPDATE subscriptions SET seats = 8, reason = 'اختبار' WHERE clinic_id = 'c1'`;
        const owner = `UPDATE subscriptions SET seats = 9, reason = 'اختبار' WHERE clinic_id = 'c1'`;
        const results = {
          "(b) BEGIN": await run(`BEGIN`),
          "(b) set_config cause": await run(`SELECT set_config('mada.subscription_cause', 'founder', true)`),
          "(b) set_config by": await run(`SELECT set_config('mada.seat_limit_by', 'مشرف المنصة', true)`),
          "(b) seats 8": await run(founder),
          "(b) COMMIT": await run(`COMMIT`),
          "(c) BEGIN": await run(`BEGIN`),
          "(c) set_config cause": await run(`SELECT set_config('mada.subscription_cause', 'owner', true)`),
          "(c) seats 9, same connection": await run(owner),
          "(c) COMMIT": await run(`COMMIT`),
          "(d) BEGIN": await run(`BEGIN`),
          "(d) set_config cause": await run(`SELECT set_config('mada.subscription_cause', 'owner', true)`),
          "(d) seats 9 again": await run(owner),
          "(d) COMMIT": await run(`COMMIT`),
          "(d) UPDATE name = name": await run(`UPDATE clinics SET name = name WHERE id = 'c1'`),
          "(e) INSERT cx": await run(`INSERT INTO clinics(id, name, "createdAt") VALUES ('cx', 'عيادة', $1)`, [CREATED_AT]),
          "(e) INSERT cy, seat_limit 3": await run(`INSERT INTO clinics(id, name, "createdAt", seat_limit) VALUES ('cy', 'عيادة', $1, 3)`, [
            CREATED_AT,
          ]),
        };
        const t1 = await dbClock(db);
        expect(results, "(b)–(e) as admin").toEqual(Object.fromEntries(Object.keys(results).map((k) => [k, null])));

        // (f)
        expect(
          {
            events: await withSource(),
            "(b)'s at in [t0, t1]": (
              await db.query(
                `SELECT at BETWEEN $1::timestamptz AND $2::timestamptz AS "in" FROM seat_limit_events
                 WHERE clinic_id = 'c1' AND old_limit = 5 AND new_limit = 8`,
                [t0, t1],
              )
            ).map((r) => r.in),
          },
          `(f) seat_limit_events (R = ${R}, t0 ${t0}, t1 ${t1})`,
        ).toEqual({
          events: [
            { ...event("c1", null, STARTING_LIMIT, MIGRATION, R), source: "migration" },
            { ...event("c1", STARTING_LIMIT, 8, "مشرف المنصة", R), source: "founder" },
            { ...event("c1", 8, 9, R, R), source: "owner" },
            { ...event("cx", null, STARTING_LIMIT, R, R), source: "clinic_created" },
            // #134 (PR 134-0): red on main until 134a merges, by design. cx's
            // 3-seat trial moves its limit from 5 to 3. cy's limit 3 is
            // already 3, so it has one event.
            { ...event("cx", STARTING_LIMIT, 3, R, R), source: "clinic_created" },
            { ...event("cy", null, 3, R, R), source: "clinic_created" },
          ],
          "(b)'s at in [t0, t1]": [true],
        });
      }),
    ONE_SERVER_MS,
  );

  it(
    "SL8: mada_app can't read, insert, update, delete or truncate seat_limit_events with or without a clinic context; the table refuses missing values, an unknown clinic and an explicit id; with SELECT granted on a copy each clinic sees only its own events",
    () =>
      withCleanup(async (defer) => {
        // Done-when "every change recorded, append-only" (D6). A template
        // copy, no server. O26's pattern.
        // On main to_regclass('public.seat_limit_events') is NULL.
        const db = await templateCopy(defer, "sl8");
        expect(
          (await db.query(`SELECT to_regclass('public.seat_limit_events')::text AS t`))[0].t,
          "to_regclass('public.seat_limit_events')",
        ).not.toBeNull();

        // (a)
        const before = await tableText(db, "seat_limit_events");
        const DENIED = { code: "42501", message: "permission denied for table seat_limit_events" };
        const statements: Record<string, string> = {
          SELECT: `SELECT * FROM seat_limit_events`,
          INSERT: `INSERT INTO seat_limit_events(clinic_id, old_limit, new_limit, actor, db_role, at) VALUES ('c1', 5, 6, 'x', 'x', now())`,
          UPDATE: `UPDATE seat_limit_events SET new_limit = 1`,
          DELETE: `DELETE FROM seat_limit_events`,
          TRUNCATE: `TRUNCATE seat_limit_events`,
        };
        const got: Record<string, unknown> = {};
        const want: Record<string, unknown> = {};
        for (const [context, clinic] of [
          ["c1 context", "c1"],
          ["no context", null],
        ] as const) {
          for (const [kind, sql] of Object.entries(statements)) {
            got[`${context}: ${kind}`] = await asApp(db, clinic, [sql]);
            want[`${context}: ${kind}`] = DENIED;
          }
        }
        got["seat_limit_events afterwards"] = await tableText(db, "seat_limit_events");
        want["seat_limit_events afterwards"] = before;
        expect(got, "(a) mada_app on seat_limit_events").toEqual(want);

        // (b) As admin.
        // #130 (PR 130-0): COLS gains `source`, with the value 'founder' in every
        // row below. Red on main until 130a merges, by design: on main every
        // insert fails 42703.
        const COLS = `clinic_id, old_limit, new_limit, actor, db_role, at, source`;
        const codeOf = async (sql: string) => (await pgError(() => db.query(sql)))?.code ?? "inserted";
        const fkErr = await pgError(() => db.query(`INSERT INTO seat_limit_events(${COLS}) VALUES ('nope', 5, 6, 'x', 'x', now(), 'founder')`));
        expect(
          {
            "new_limit NULL": await codeOf(`INSERT INTO seat_limit_events(${COLS}) VALUES ('c1', 5, NULL, 'x', 'x', now(), 'founder')`),
            "clinic_id 'nope'": fkErr === null ? "inserted" : { code: fkErr.code, constraint: fkErr.constraint ?? null },
            "actor NULL": await codeOf(`INSERT INTO seat_limit_events(${COLS}) VALUES ('c1', 5, 6, NULL, 'x', now(), 'founder')`),
            "db_role NULL": await codeOf(`INSERT INTO seat_limit_events(${COLS}) VALUES ('c1', 5, 6, 'x', NULL, now(), 'founder')`),
            "at NULL": await codeOf(`INSERT INTO seat_limit_events(${COLS}) VALUES ('c1', 5, 6, 'x', 'x', NULL, 'founder')`),
            "an explicit id": await codeOf(`INSERT INTO seat_limit_events(id, ${COLS}) VALUES (1000, 'c1', 5, 6, 'x', 'x', now(), 'founder')`),
          },
          "(b) admin inserts bad rows",
        ).toEqual({
          "new_limit NULL": "23502",
          "clinic_id 'nope'": { code: "23503", constraint: "seat_limit_events_clinic_id_fkey" },
          "actor NULL": "23502",
          "db_role NULL": "23502",
          "at NULL": "23502",
          "an explicit id": "428C9",
        });

        // (c) Control, on this copy only.
        await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('c2', $1, $2)`, [C2_NAME, CREATED_AT]);
        await db.query(`GRANT SELECT ON seat_limit_events TO mada_app`);
        const SELECT_CLINICS = `SELECT clinic_id FROM seat_limit_events ORDER BY id`;
        expect(
          {
            c1: await asApp(db, "c1", [SELECT_CLINICS]),
            c2: await asApp(db, "c2", [SELECT_CLINICS]),
            "no context": await asApp(db, null, [SELECT_CLINICS]),
          },
          "(c) mada_app with SELECT granted",
        ).toEqual({
          c1: { rows: [{ clinic_id: "c1" }] },
          // #134 (PR 134-0): red on main until 134a merges, by design. c2's
          // two events: NULL to 5 and, for the 3-seat trial, 5 to 3.
          c2: { rows: [{ clinic_id: "c2" }, { clinic_id: "c2" }] },
          "no context": { rows: [] },
        });
        for (const { policyname } of await db.query(
          `SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'seat_limit_events'`,
        )) {
          await db.query(`DROP POLICY ${quoteIdent(policyname as string)} ON seat_limit_events`);
        }
        await db.query(`CREATE POLICY sl8_open ON seat_limit_events FOR ALL USING (true)`);
        expect(await asApp(db, "c1", [SELECT_CLINICS]), "(c) c1's select with the policy replaced by sl8_open").toEqual({
          // #134 (PR 134-0): red on main until 134a merges, by design.
          rows: [{ clinic_id: "c1" }, { clinic_id: "c2" }, { clinic_id: "c2" }],
        });
      }),
    ONE_SERVER_MS,
  );

  /* ─── #110: SE1–SE10 ─────────────────────────────────────────────────── */

  it(
    "SE1: at the limit an add is refused with 409 seat_limit_reached, no-store, and writes nothing, whoever the owner and whatever the identifier or the body's clinicId; the last seat is still usable, the other refusals answer as before, another clinic's add isn't refused, and with the limit raised by one the same request succeeds",
    () =>
      withCleanup(async (defer) => {
        // Done-when 1 (D3, D4, D5).
        // On main (3), the add at 5 of 5, answers 201.
        const db = await fixtureDb(defer, "se1");
        const server = await startOn(db, defer);
        const own1 = await sessionFor(db, "own1");
        const own1b = await sessionFor(db, "own1b");
        const own2 = await sessionFor(db, "own2");
        const th1 = await sessionFor(db, "th1");
        const REEM = { name: "د. ريم العتيبي", identifier: "+966500000105" };
        const NOUF = { name: "د. نوف السالم", identifier: "+966500000106" };

        // (1) The last seat is still usable.
        expect(
          { add: addAnswer(await addStaff(server, own1, REEM)), seats: seatsOf(await listStaff(server, own1)) },
          "(1) own1: POST /api/staff at 4 of 5, then GET /api/staff",
        ).toEqual({ add: 201, seats: SEATS(5, STARTING_LIMIT) });

        // (2)
        const before = await snapshotRows(db);

        // (3) On its own.
        expect(addAnswer(await addStaff(server, own1, NOUF)), "(3) own1: POST /api/staff at 5 of 5").toEqual(SEAT_REFUSAL);

        // (4), (5)
        const s = steps();
        s.note(
          "(4) own1b: POST /api/staff with nouf@clinic.test",
          addAnswer(await addStaff(server, own1b, { name: NOUF.name, identifier: "nouf@clinic.test" })),
          SEAT_REFUSAL,
        );
        s.note(
          "(4) own1: POST /api/staff with th1's phone",
          addAnswer(await addStaff(server, own1, { name: NOUF.name, identifier: "+966500000102" })),
          SEAT_REFUSAL,
        );
        s.note(
          "(4) own1: POST /api/staff with th1c's phone",
          addAnswer(await addStaff(server, own1, { name: NOUF.name, identifier: "+966500000104" })),
          SEAT_REFUSAL,
        );
        s.note(
          '(4) own1: POST /api/staff with clinicId "c2" in the body',
          addAnswer(await addStaff(server, own1, { ...NOUF, clinicId: "c2" })),
          SEAT_REFUSAL,
        );
        s.note('(5) own1: POST /api/staff, the body "x"', addAnswer(await addStaff(server, own1, "x")), refusal(400, "invalid_json"));
        s.note(
          '(5) own1: POST /api/staff, name "   "',
          addAnswer(await addStaff(server, own1, { name: "   ", identifier: NOUF.identifier })),
          refusal(400, "invalid_name"),
        );
        s.note(
          '(5) own1: POST /api/staff, identifier "0501234567"',
          addAnswer(await addStaff(server, own1, { name: NOUF.name, identifier: "0501234567" })),
          refusal(400, "invalid_identifier"),
        );
        s.note("(5) th1: POST /api/staff, a valid body", addAnswer(await addStaff(server, th1, NOUF)), FORBIDDEN);
        s.note("(5) no cookie: POST /api/staff, a valid body", addAnswer(await addStaff(server, null, NOUF)), refusal(401, "signed_out"));
        s.verify("(4)–(5) at 5 of 5");

        // (6)
        expect(await snapshotRows(db), "(6) every table in public after (3)–(5), against (2)").toEqual(before);

        // (7) The list, whatever its order.
        const brief = (m: { name: string; phone: string | null; email: string | null; role: string; active: boolean }) => ({
          name: m.name,
          phone: m.phone,
          email: m.email,
          role: m.role,
          active: m.active,
        });
        const contact = (m: { phone: string | null; email: string | null }) => `${m.phone ?? ""}|${m.email ?? ""}`;
        const byContact = (a: ReturnType<typeof brief>, b: ReturnType<typeof brief>) =>
          contact(a) < contact(b) ? -1 : contact(a) > contact(b) ? 1 : 0;
        const list = await listStaff(server, own1);
        expect(
          { seats: seatsOf(list), accounts: staffOf(list).map(brief).sort(byContact) },
          `(7) own1: GET /api/staff ${JSON.stringify(told(list))}`,
        ).toEqual({
          seats: SEATS(5, STARTING_LIMIT),
          accounts: [
            ...ACCOUNTS.filter((a) => a.clinic === "c1").map((a) => brief({ ...a, active: a.deactivatedAt === undefined })),
            { name: REEM.name, phone: REEM.identifier, email: null, role: "therapist", active: true },
          ].sort(byContact),
        });

        // (8) Another clinic's add isn't refused.
        expect(
          addAnswer(await addStaff(server, own2, { name: "د. هند القحطاني", identifier: "+966500000202" })),
          "(8) own2: POST /api/staff (c2 is 2 of 5)",
        ).toBe(201);

        // (9) With the limit raised by one, (3)'s request succeeds.
        await setLimit(db, "c1", 6);
        expect(
          { add: addAnswer(await addStaff(server, own1, NOUF)), seats: seatsOf(await listStaff(server, own1)) },
          "(9) after admin sets c1's limit to 6: own1 repeats (3), then GET /api/staff",
        ).toEqual({ add: 201, seats: SEATS(6, 6) });
      }),
    ONE_SERVER_MS,
  );

  it(
    "SE2: at the limit a reactivation is refused with 409 seat_limit_reached, no-store, and writes nothing: the account stays deactivated, its session isn't revoked, its code isn't retired and no event is recorded; the other answers are as before, and with the limit raised by one the same request succeeds",
    () =>
      withCleanup(async (defer) => {
        // Done-when 1 (D4, D5).
        // On main (3), the reactivation at 5 of 5, answers 200 {"ok":true}.
        const db = await fixtureDb(defer, "se2");
        const server = await startOn(db, defer);
        const own1 = await sessionFor(db, "own1");
        const own1b = await sessionFor(db, "own1b");
        const th1 = await sessionFor(db, "th1");

        // Setup: 5 of 5, and as admin th1c gets one unrevoked session (O14's
        // insert) and one unused code.
        expect(
          addAnswer(await addStaff(server, own1, { name: "د. ريم العتيبي", identifier: "+966500000105" })),
          "setup: own1: POST /api/staff at 4 of 5",
        ).toBe(201);
        const token = randomBytes(32).toString("base64url");
        await db.query(
          `INSERT INTO auth_sessions(token_hash, staff_id, created_at, expires_at) VALUES ($1, $2, now(), now() + interval '1 hour')`,
          [tokenHash(token), "th1c"],
        );
        const th1c = `mada_session=${token}`;
        await db.query(
          `INSERT INTO login_codes(staff_id, code_hash, created_at, expires_at) VALUES ($1, $2, now(), now() + interval '10 minutes')`,
          ["th1c", createHash("sha256").update("se2", "utf8").digest("hex")],
        );
        /** One column of the matching rows, each as "NULL" or "set". */
        const nullOrSet = async (sql: string, params: unknown[] = []) =>
          (await db.query(sql, params)).map((r) => (r.v === null ? "NULL" : "set"));
        const th1cMembership = () =>
          nullOrSet(`SELECT deactivated_at::text AS v FROM memberships WHERE staff_id = 'th1c' AND clinic_id = 'c1'`);
        const th1cSession = () => nullOrSet(`SELECT revoked_at::text AS v FROM auth_sessions WHERE token_hash = $1`, [hashOf(th1c)]);
        const th1cCode = () => nullOrSet(`SELECT used_at::text AS v FROM login_codes WHERE staff_id = 'th1c'`);
        const staffEvents = async () => (await db.query(`SELECT count(*)::int AS n FROM staff_events`))[0].n as number;

        // (1)
        const before = await snapshotRows(db);
        const eventsBefore = await staffEvents();

        // (2)
        expect(seatsOf(await listStaff(server, own1)), "(2) own1: GET /api/staff").toEqual(SEATS(5, STARTING_LIMIT));

        // (3) On its own.
        expect(shape(await reactivate(server, own1, "th1c")), "(3) own1: POST /api/staff/th1c/reactivate at 5 of 5").toEqual(SEAT_REFUSAL);

        // (4)
        const s = steps();
        s.note("(4) own1b: POST /api/staff/th1c/reactivate", shape(await reactivate(server, own1b, "th1c")), SEAT_REFUSAL);
        s.note(
          '(4) own1: POST /api/staff/th1c/reactivate with the body {"clinicId":"c2"}',
          shape(await reactivate(server, own1, "th1c", { clinicId: "c2" })),
          SEAT_REFUSAL,
        );
        s.note("(4) own1: POST /api/staff/th1/reactivate (active)", shape(await reactivate(server, own1, "th1")), OK_NO_STORE);
        s.note(
          "(4) own1: POST /api/staff/own1b/reactivate (an owner)",
          shape(await reactivate(server, own1, "own1b")),
          refusal(409, "not_therapist"),
        );
        s.note("(4) own1: POST /api/staff/nobody/reactivate", shape(await reactivate(server, own1, "nobody")), refusal(404, "not_found"));
        s.note("(4) own1: POST /api/staff/th2/reactivate (c2's)", shape(await reactivate(server, own1, "th2")), refusal(404, "not_found"));
        s.note("(4) th1: POST /api/staff/th1c/reactivate", shape(await reactivate(server, th1, "th1c")), FORBIDDEN);
        s.note("(4) no cookie: POST /api/staff/th1c/reactivate", shape(await reactivate(server, null, "th1c")), refusal(401, "signed_out"));
        s.verify("(4) at 5 of 5");

        // (5)
        expect(
          {
            "every table in public": await snapshotRows(db),
            "th1c's deactivated_at": await th1cMembership(),
            "its session's revoked_at": await th1cSession(),
            "its code's used_at": await th1cCode(),
            "staff_events rows": await staffEvents(),
          },
          "(5) the rows after (3)–(4), against (1)",
        ).toEqual({
          "every table in public": before,
          "th1c's deactivated_at": ["set"],
          "its session's revoked_at": ["NULL"],
          "its code's used_at": ["NULL"],
          "staff_events rows": eventsBefore,
        });

        // (6) The account is still deactivated, so its session is refused.
        expect(await sessionStatus(server, th1c), "(6) th1c's hand-made session: GET /api/auth/session").toBe(401);

        // (7) With the limit raised by one, (3)'s request succeeds.
        await setLimit(db, "c1", 6);
        expect(
          {
            "own1: POST /api/staff/th1c/reactivate": (await reactivate(server, own1, "th1c")).status,
            seats: seatsOf(await listStaff(server, own1)),
            "th1c's session's revoked_at": await th1cSession(),
            "th1c's code's used_at": await th1cCode(),
          },
          "(7) after admin sets c1's limit to 6",
        ).toEqual({
          "own1: POST /api/staff/th1c/reactivate": 200,
          seats: SEATS(6, 6),
          "th1c's session's revoked_at": ["set"],
          "th1c's code's used_at": ["set"],
        });
      }),
    ONE_SERVER_MS,
  );

  it(
    "SE3: deactivating frees a seat immediately: the same add is 409 before the deactivation and 201 in the very next request, a reactivation needs a free seat too, and a deactivation in another clinic frees nothing here",
    () =>
      withCleanup(async (defer) => {
        // Done-when 3 (D7).
        // On main (2), the add at 5 of 5, answers 201.
        const db = await fixtureDb(defer, "se3");
        const server = await startOn(db, defer);
        const own1 = await sessionFor(db, "own1");
        const own2 = await sessionFor(db, "own2");
        const A = { name: "د. ريم العتيبي", identifier: "+966500000105" };
        const B = { name: "د. نوف السالم", identifier: "+966500000106" };
        const C = { name: "د. هند القحطاني", identifier: "+966500000107" };
        const seats = async () => seatsOf(await listStaff(server, own1));

        // (1)
        expect(
          { add: addAnswer(await addStaff(server, own1, A)), seats: await seats() },
          "(1) own1: POST /api/staff (A) at 4 of 5, then GET /api/staff",
        ).toEqual({ add: 201, seats: SEATS(5, STARTING_LIMIT) });

        // (2) On its own.
        expect(addAnswer(await addStaff(server, own1, B)), "(2) own1: POST /api/staff (B) at 5 of 5").toEqual(SEAT_REFUSAL);

        const s = steps();
        // (3) The add is the next request after the deactivation.
        s.note("(3) own1: POST /api/staff/th1/deactivate", (await deactivate(server, own1, "th1")).status, 200);
        s.note("(3) the next request, own1: POST /api/staff (B)", addAnswer(await addStaff(server, own1, B)), 201);
        s.note("(3) own1: GET /api/staff", await seats(), SEATS(5, STARTING_LIMIT));

        // (4)
        s.note("(4) own1: POST /api/staff (C)", addAnswer(await addStaff(server, own1, C)), SEAT_REFUSAL);
        s.note("(4) own1: POST /api/staff/th1/reactivate", shape(await reactivate(server, own1, "th1")), SEAT_REFUSAL);

        // (5) A deactivation in another clinic frees nothing here.
        s.note("(5) own2: POST /api/staff/th2/deactivate (c2)", (await deactivate(server, own2, "th2")).status, 200);
        s.note("(5) own1: POST /api/staff (C)", addAnswer(await addStaff(server, own1, C)), SEAT_REFUSAL);

        // (6)
        s.note("(6) own1: POST /api/staff/th1b/deactivate", (await deactivate(server, own1, "th1b")).status, 200);
        s.note("(6) own1: POST /api/staff/th1/reactivate", (await reactivate(server, own1, "th1")).status, 200);
        s.note("(6) own1: GET /api/staff", await seats(), SEATS(5, STARTING_LIMIT));
        s.note("(6) own1: POST /api/staff/th1c/reactivate", shape(await reactivate(server, own1, "th1c")), SEAT_REFUSAL);
        s.verify("(3)–(6)");
      }),
    ONE_SERVER_MS,
  );

  it(
    "SE4: lowering the limit below the seats in use deactivates no one: memberships, sessions and events are unchanged and every account stays signed in; it only refuses adds and reactivations until used is below the limit, deactivation still works, and a limit of 0 refuses both and nothing else",
    () =>
      withCleanup(async (defer) => {
        // Done-when 4 (D3, D7).
        // On main (1), the add at 4 of 2, answers 201.
        const db = await fixtureDb(defer, "se4");
        const server = await startOn(db, defer);
        const cookies = {
          own1: await sessionFor(db, "own1"),
          own1b: await sessionFor(db, "own1b"),
          th1: await sessionFor(db, "th1"),
          th1b: await sessionFor(db, "th1b"),
        };
        const { own1 } = cookies;
        const admin = await adminRole(db);
        const THREE = ["memberships", "auth_sessions", "staff_events"];
        const before = await tablesText(db, THREE);
        await setLimit(db, "c1", 2);

        let added = 0;
        /** own1 adds a new therapist, each with its own email. */
        const add = async () =>
          addAnswer(await addStaff(server, own1, { name: "د. سارة المطيري", identifier: `se4.${++added}@clinic.test` }));
        const seats = async () => seatsOf(await listStaff(server, own1));
        const reactivateTh1c = async () => shape(await reactivate(server, own1, "th1c"));

        // (1) On its own.
        expect(await add(), "(1) own1: POST /api/staff at 4 of 2").toEqual(SEAT_REFUSAL);

        // (2)
        expect(await tablesText(db, THREE), "(2) memberships, auth_sessions and staff_events after the limit went to 2 and (1)").toEqual(before);

        const s = steps();
        // (3) Everyone is still signed in.
        for (const [who, cookie] of Object.entries(cookies)) {
          s.note(`(3) ${who}: GET /api/auth/session`, await sessionStatus(server, cookie), 200);
        }
        s.note("(3) a new session for th1b: GET /api/auth/session", await sessionStatus(server, await sessionFor(db, "th1b")), 200);

        // (4)
        s.note("(4) own1: GET /api/staff", await seats(), SEATS(4, 2));
        s.note("(4) own1: POST /api/staff/th1c/reactivate", await reactivateTh1c(), SEAT_REFUSAL);

        // (5) Deactivation still works; an add needs used below the limit.
        s.note("(5) own1: POST /api/staff/th1/deactivate", (await deactivate(server, own1, "th1")).status, 200);
        s.note("(5) own1: GET /api/staff", await seats(), SEATS(3, 2));
        s.note("(5) own1: POST /api/staff at 3 of 2", await add(), SEAT_REFUSAL);
        s.note("(5) own1: POST /api/staff/th1b/deactivate", (await deactivate(server, own1, "th1b")).status, 200);
        s.note("(5) own1: GET /api/staff", await seats(), SEATS(2, 2));
        s.note("(5) own1: POST /api/staff at 2 of 2", await add(), SEAT_REFUSAL);

        // (6)
        await setLimit(db, "c1", 3);
        s.note("(6) after admin sets c1's limit to 3: own1 POST /api/staff", await add(), 201);
        s.note("(6) own1: GET /api/staff", await seats(), SEATS(3, 3));
        s.note("(6) own1: the next POST /api/staff", await add(), SEAT_REFUSAL);

        // (7)
        await setLimit(db, "c1", 0);
        s.note("(7) after admin sets c1's limit to 0: own1 POST /api/staff", await add(), SEAT_REFUSAL);
        s.note("(7) own1: POST /api/staff/th1c/reactivate", await reactivateTh1c(), SEAT_REFUSAL);
        s.note("(7) own1: GET /api/auth/session", await sessionStatus(server, own1), 200);
        s.note("(7) own1: GET /api/staff", await seats(), SEATS(3, 0));

        // (8)
        s.note(
          `(8) as admin (${admin}): seat_limit_events with old_limit IS NOT NULL`,
          await db.query(
            `SELECT clinic_id, old_limit, new_limit, actor, db_role FROM seat_limit_events WHERE old_limit IS NOT NULL ORDER BY id`,
          ),
          [
            // #134 (PR 134-0): red on main until 134a merges, by design. The
            // fixture's c2 is a 3-seat trial, so its limit moved 5 to 3 when
            // it was inserted.
            event("c2", STARTING_LIMIT, 3, admin, admin),
            event("c1", STARTING_LIMIT, 2, admin, admin),
            event("c1", 2, 3, admin, admin),
            event("c1", 3, 0, admin, admin),
          ],
        );
        s.verify("(3)–(8)");
      }),
    ONE_SERVER_MS,
  );

  it(
    "SE5: the count is #109's: active memberships of the clinic, owners included; a deactivated membership doesn't count even when the account is active elsewhere, and another clinic's seats don't count",
    () =>
      withCleanup(async (defer) => {
        // Done-when 1 (D3). Direct calls as mada_app with no clinic context;
        // no server of its own.
        // On main (1)'s staff_add returns `added`.
        const db = await fixtureDb(defer, "se5");
        await restoreComped(db, "c2"); // #134 (PR 134-0): precondition restored, green on main and on 134a.
        const add = (clinic: string, actor: string, id: string, phone: string) =>
          outcome(db.url, ADD, [clinic, actor, id, "معالج اختبار", phone, null]);

        // (1) On its own: owners count (the therapists alone are 2).
        await setLimit(db, "c1", 4);
        expect(
          await add("c1", "own1", "u_se5a", "+966500000601"),
          "(1) c1 at 4 of 4 (two owners, two therapists): staff_add('c1', 'own1', 'u_se5a', …) as mada_app",
        ).toBe("seat_limit_reached");

        const s = steps();
        // (2)
        s.note("(2) staff_reactivate('c1', 'own1', 'th1c')", await outcome(db.url, REACTIVATE, ["c1", "own1", "th1c"]), "seat_limit_reached");

        // (3) th1c, deactivated, doesn't count.
        await setLimit(db, "c1", 5);
        s.note("(3) c1's limit 5: staff_add u_se5b", await add("c1", "own1", "u_se5b", "+966500000602"), "added");
        s.note("(3) c1's active memberships", await activeIn(db, "c1"), 5);

        // (4)
        s.note("(4) staff_add u_se5c", await add("c1", "own1", "u_se5c", "+966500000603"), "seat_limit_reached");

        // (5) c1's seats don't count in c2.
        s.note("(5) staff_add('c2', 'own2', 'u_se5d', …)", await add("c2", "own2", "u_se5d", "+966500000604"), "added");
        s.note("(5) c2's active memberships", await activeIn(db, "c2"), 3);

        // (6) As admin, SL6's setup.
        await db.query(`ALTER TABLE memberships DROP CONSTRAINT memberships_one_clinic_per_staff`);
        await db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ('x1', 'حساب في عيادتين', '+966500000106', NULL, $1)`, [
          CREATED_AT,
        ]);
        await db.query(
          `INSERT INTO memberships(staff_id, clinic_id, role, "createdAt", deactivated_at)
           VALUES ('x1', 'c1', 'therapist', $1, NULL), ('x1', 'c2', 'therapist', $1, NULL),
                  ('th2', 'c1', 'therapist', $1, now()), ('th1b', 'c2', 'therapist', $1, now())`,
          [CREATED_AT],
        );
        s.note("(6) active memberships", { c1: await activeIn(db, "c1"), c2: await activeIn(db, "c2") }, { c1: 6, c2: 4 });

        // (7) th1b's deactivated c2 membership doesn't count, though th1b is
        // active in c1; x1 counts in c2.
        s.note("(7) c2 at 4 of 5: staff_add u_se5e", await add("c2", "own2", "u_se5e", "+966500000605"), "added");
        s.note("(7) c2's active memberships", await activeIn(db, "c2"), 5);
        s.note("(7) c2 at 5 of 5: staff_add u_se5f", await add("c2", "own2", "u_se5f", "+966500000606"), "seat_limit_reached");

        // (8) th2's deactivated c1 membership doesn't count.
        await setLimit(db, "c1", 7);
        s.note("(8) c1 at 6 of 7: staff_add u_se5g", await add("c1", "own1", "u_se5g", "+966500000607"), "added");
        s.note("(8) c1 at 7 of 7: staff_add u_se5h", await add("c1", "own1", "u_se5h", "+966500000608"), "seat_limit_reached");

        // (9)
        const KEPT = ["u_se5b", "u_se5d", "u_se5e", "u_se5g"];
        s.note(
          "(9) staff ids starting u_se5",
          (await db.query(`SELECT id FROM staff WHERE starts_with(id, 'u_se5') ORDER BY id`)).map((r) => r.id),
          KEPT,
        );
        s.note(
          "(9) memberships with a staff_id starting u_se5",
          (await db.query(`SELECT staff_id FROM memberships WHERE starts_with(staff_id, 'u_se5') ORDER BY staff_id`)).map((r) => r.staff_id),
          KEPT,
        );
        s.note("(9) staff_events", await staffEventsOf(db), [
          staffEvent("c1", "u_se5b", "added", "own1"),
          staffEvent("c2", "u_se5d", "added", "own2"),
          staffEvent("c2", "u_se5e", "added", "own2"),
          staffEvent("c1", "u_se5g", "added", "own1"),
        ]);
        s.verify("(2)–(9) as mada_app, no clinic context");
      }),
    ONE_SERVER_MS,
  );

  it(
    "SE6: the order of refusals: 22023 and forbidden come before seat_limit_reached, which comes before taken and taken_deactivated on an add and after not_found, not_therapist and already on a reactivation; a refusal writes nothing, a freed seat is usable at once, and a missing limit refuses",
    () =>
      withCleanup(async (defer) => {
        // Done-when 1 (D4, D8). Direct calls as mada_app with no clinic
        // context; no server of its own.
        // On main the seat_limit_reached entries read `added`, `taken`,
        // `taken_deactivated` and `reactivated`.
        const db = await fixtureDb(defer, "se6");
        const NAME = "معالج اختبار";
        const add = (clinic: string, actor: string, id: string, name: string | null, phone: string) =>
          outcome(db.url, ADD, [clinic, actor, id, name, phone, null]);
        const on = (clinic: string | null, actor: string, id: string) => outcome(db.url, REACTIVATE, [clinic, actor, id]);
        await setLimit(db, "c1", 4);
        const FIVE = ["staff", "memberships", "staff_events", "auth_sessions", "login_codes"];
        const before = await tablesText(db, FIVE);

        // Both functions at 4 of 4, in one expect: the step that is red on main.
        expect(
          {
            "staff_add, actor th1": await add("c1", "th1", "u_se6a", NAME, "+966500000611"),
            "staff_add, own2 for c1": await add("c1", "own2", "u_se6b", NAME, "+966500000612"),
            "staff_add, a NULL name": await add("c1", "own1", "u_se6c", null, "+966500000613"),
            "staff_add, own1 with a new phone": await add("c1", "own1", "u_se6d", NAME, "+966500000614"),
            "staff_add, own1 with th1's phone": await add("c1", "own1", "u_se6e", NAME, "+966500000102"),
            "staff_add, own1 with th1c's phone": await add("c1", "own1", "u_se6f", NAME, "+966500000104"),
            "staff_reactivate('c1', 'th1', 'th1c')": await on("c1", "th1", "th1c"),
            "staff_reactivate('c1', 'own1', 'nobody')": await on("c1", "own1", "nobody"),
            "staff_reactivate('c1', 'own1', 'th2')": await on("c1", "own1", "th2"),
            "staff_reactivate('c1', 'own1', 'own1b')": await on("c1", "own1", "own1b"),
            "staff_reactivate('c1', 'own1', 'th1')": await on("c1", "own1", "th1"),
            "staff_reactivate('c1', 'own1', 'th1c')": await on("c1", "own1", "th1c"),
            "staff_reactivate, a NULL clinic": await on(null, "own1", "th1c"),
          },
          "staff_add and staff_reactivate as mada_app, no clinic context, with c1 at 4 of 4",
        ).toEqual({
          "staff_add, actor th1": "forbidden",
          "staff_add, own2 for c1": "forbidden",
          "staff_add, a NULL name": failsWith("22023"),
          "staff_add, own1 with a new phone": "seat_limit_reached",
          "staff_add, own1 with th1's phone": "seat_limit_reached",
          "staff_add, own1 with th1c's phone": "seat_limit_reached",
          "staff_reactivate('c1', 'th1', 'th1c')": "forbidden",
          "staff_reactivate('c1', 'own1', 'nobody')": "not_found",
          "staff_reactivate('c1', 'own1', 'th2')": "not_found",
          "staff_reactivate('c1', 'own1', 'own1b')": "not_therapist",
          "staff_reactivate('c1', 'own1', 'th1')": "already",
          "staff_reactivate('c1', 'own1', 'th1c')": "seat_limit_reached",
          "staff_reactivate, a NULL clinic": failsWith("22023"),
        });

        // Nothing was written.
        expect(await tablesText(db, FIVE), "staff, memberships, staff_events, auth_sessions and login_codes after the calls above").toEqual(
          before,
        );

        // A freed seat is usable at once, and only by one.
        expect(
          {
            "staff_deactivate('c1', 'own1', 'th1b')": await outcome(db.url, DEACTIVATE, ["c1", "own1", "th1b"]),
            "staff_reactivate('c1', 'own1', 'th1c')": await on("c1", "own1", "th1c"),
            "staff_add, own1 with a new phone": await add("c1", "own1", "u_se6g", NAME, "+966500000615"),
            staff_events: await staffEventsOf(db),
          },
          "after a deactivation frees a seat",
        ).toEqual({
          "staff_deactivate('c1', 'own1', 'th1b')": "deactivated",
          "staff_reactivate('c1', 'own1', 'th1c')": "reactivated",
          "staff_add, own1 with a new phone": "seat_limit_reached",
          staff_events: [staffEvent("c1", "th1b", "deactivated", "own1"), staffEvent("c1", "th1c", "reactivated", "own1")],
        });

        // A missing limit refuses (D8), on a hand-broken copy: the triggers
        // would refuse a NULL new_limit, so they are disabled first.
        // #130 (PR 130-0): the seat-limit guard would refuse the NULL too, and
        // so would the sync, so every user trigger is disabled. Green on main
        // and on 130a.
        await db.query(`ALTER TABLE clinics DISABLE TRIGGER USER`);
        await db.query(`ALTER TABLE clinics ALTER COLUMN seat_limit DROP NOT NULL`);
        await db.query(`UPDATE clinics SET seat_limit = NULL WHERE id = 'c1'`);
        expect(
          {
            "c1's seat_limit": await db.query(`SELECT seat_limit FROM clinics WHERE id = 'c1'`),
            "staff_add, own1 with a new phone": await add("c1", "own1", "u_se6h", NAME, "+966500000616"),
            "staff_reactivate('c1', 'own1', 'th1b')": await on("c1", "own1", "th1b"),
          },
          "with c1's seat_limit NULL",
        ).toEqual({
          "c1's seat_limit": [{ seat_limit: null }],
          "staff_add, own1 with a new phone": "seat_limit_reached",
          "staff_reactivate('c1', 'own1', 'th1b')": "seat_limit_reached",
        });
      }),
    ONE_SERVER_MS,
  );

  it(
    "SE7: two calls for one clinic take turns on the clinic's row: while an add or a reactivation is uncommitted the row is locked FOR NO KEY UPDATE (FOR KEY SHARE and other clinics stay free), a second call waits on that lock, and after a commit it sees the seat taken, after a rollback it gets the seat",
    () =>
      withCleanup(async (defer) => {
        // Done-when 2 (D2). Held connections as mada_app; no server of its
        // own.
        // On main (b)'s first probe succeeds, because main's staff_add holds
        // no lock on the clinic's row. (Without the lock B would also answer
        // `added` at once in (c).)
        const db = await fixtureDb(defer, "se7");
        const NAME = "معالج اختبار";
        // Cleanups run in reverse: B is opened first, so A is closed before
        // B, and a failed assertion can't leave B waiting on A's lock.
        const B = await held(db, defer);
        const A = await held(db, defer);
        const addArgs = (clinic: string, actor: string, id: string, phone: string) => [clinic, actor, id, NAME, phone, null];
        /** One autocommit statement as admin: "locked the row", or the SQLSTATE it failed with. */
        const probe = async (sql: string) => (await pgError(() => db.query(sql)))?.code ?? "locked the row";
        /** B's call is seen waiting on a lock, and hasn't answered. */
        const seenWaiting = async (label: string, sent: { state: () => unknown }) => {
          const seen = await waitingOnLock(db, B.pid);
          expect(
            { "B's wait_event_type": seen.type, "B's call": sent.state() },
            `${label}: B (pid ${B.pid}) while A's transaction is open (wait_event ${seen.event})`,
          ).toEqual({ "B's wait_event_type": "Lock", "B's call": PENDING });
        };
        const rowsOf = async (id: string) =>
          (
            await db.query(
              `SELECT (SELECT count(*)::int FROM staff WHERE id = $1) AS staff,
                      (SELECT count(*)::int FROM memberships WHERE staff_id = $1) AS memberships,
                      (SELECT count(*)::int FROM staff_events WHERE staff_id = $1) AS staff_events`,
              [id],
            )
          )[0];
        const NO_ROW = { staff: 0, memberships: 0, staff_events: 0 };

        // (a) A adds at 4 of 5 and doesn't commit.
        expect(
          { BEGIN: await runHeld(A, "BEGIN"), "staff_add u_se7a": await runHeld(A, ADD, addArgs("c1", "own1", "u_se7a", "+966500000701")) },
          "(a) A: BEGIN, then staff_add('c1', 'own1', 'u_se7a', …)",
        ).toEqual({ BEGIN: null, "staff_add u_se7a": "added" });

        // (b) As admin, each its own statement. The first on its own.
        expect(
          await probe(`SELECT 1 FROM clinics WHERE id = 'c1' FOR NO KEY UPDATE NOWAIT`),
          "(b) admin while A's add is uncommitted: SELECT 1 FROM clinics WHERE id = 'c1' FOR NO KEY UPDATE NOWAIT",
        ).toBe("55P03");
        expect(
          {
            "c1 FOR KEY SHARE NOWAIT": await probe(`SELECT 1 FROM clinics WHERE id = 'c1' FOR KEY SHARE NOWAIT`),
            "c2 FOR NO KEY UPDATE NOWAIT": await probe(`SELECT 1 FROM clinics WHERE id = 'c2' FOR NO KEY UPDATE NOWAIT`),
          },
          "(b) admin while A's add is uncommitted",
        ).toEqual({ "c1 FOR KEY SHARE NOWAIT": "locked the row", "c2 FOR NO KEY UPDATE NOWAIT": "locked the row" });

        // (c) B's call is sent, not awaited.
        const b1 = sendOn(B, ADD, addArgs("c1", "own1b", "u_se7b", "+966500000702"));
        await seenWaiting("(c) staff_add('c1', 'own1b', 'u_se7b', …)", b1);

        // (d) Another clinic's add isn't blocked.
        expect(
          await within(outcome(db.url, ADD, addArgs("c2", "own2", "u_se7c", "+966500000703")), 5_000),
          "(d) a third connection while A's transaction is open: staff_add('c2', 'own2', 'u_se7c', …)",
        ).toBe("added");

        // (e)
        expect(
          { COMMIT: await runHeld(A, "COMMIT"), "B's call": await within(b1.answer, 10_000) },
          "(e) A: COMMIT, then B's staff_add of u_se7b",
        ).toEqual({ COMMIT: null, "B's call": "seat_limit_reached" });

        // (f)
        expect({ "c1's active memberships": await activeIn(db, "c1"), "u_se7b's rows": await rowsOf("u_se7b") }, "(f) after (e)").toEqual({
          "c1's active memberships": 5,
          "u_se7b's rows": NO_ROW,
        });

        // (g) After a rollback the second call gets the seat.
        await setLimit(db, "c1", 6);
        expect(
          { BEGIN: await runHeld(A, "BEGIN"), "staff_add u_se7d": await runHeld(A, ADD, addArgs("c1", "own1", "u_se7d", "+966500000704")) },
          "(g) c1's limit 6: A: BEGIN, then staff_add of u_se7d",
        ).toEqual({ BEGIN: null, "staff_add u_se7d": "added" });
        const b2 = sendOn(B, ADD, addArgs("c1", "own1b", "u_se7e", "+966500000705"));
        await seenWaiting("(g) staff_add('c1', 'own1b', 'u_se7e', …)", b2);
        expect(
          {
            ROLLBACK: await runHeld(A, "ROLLBACK"),
            "B's call": await within(b2.answer, 10_000),
            "c1's active memberships": await activeIn(db, "c1"),
            "u_se7d's rows": await rowsOf("u_se7d"),
          },
          "(g) A: ROLLBACK, then B's staff_add of u_se7e",
        ).toEqual({ ROLLBACK: null, "B's call": "added", "c1's active memberships": 6, "u_se7d's rows": NO_ROW });

        // (h) A reactivation holds the same lock.
        await setLimit(db, "c1", 7);
        expect(
          { BEGIN: await runHeld(A, "BEGIN"), "staff_reactivate th1c": await runHeld(A, REACTIVATE, ["c1", "own1", "th1c"]) },
          "(h) c1's limit 7: A: BEGIN, then staff_reactivate('c1', 'own1', 'th1c')",
        ).toEqual({ BEGIN: null, "staff_reactivate th1c": "reactivated" });
        const b3 = sendOn(B, ADD, addArgs("c1", "own1b", "u_se7f", "+966500000706"));
        await seenWaiting("(h) staff_add('c1', 'own1b', 'u_se7f', …)", b3);
        expect(
          { COMMIT: await runHeld(A, "COMMIT"), "B's call": await within(b3.answer, 10_000) },
          "(h) A: COMMIT, then B's staff_add of u_se7f",
        ).toEqual({ COMMIT: null, "B's call": "seat_limit_reached" });

        // (i) A reactivation waits for it too. As admin, th1c is deactivated
        // by hand first (6 of 7).
        await db.query(`UPDATE memberships SET deactivated_at = now() WHERE staff_id = 'th1c' AND clinic_id = 'c1'`);
        expect(
          {
            "c1's active memberships": await activeIn(db, "c1"),
            BEGIN: await runHeld(A, "BEGIN"),
            "staff_add u_se7g": await runHeld(A, ADD, addArgs("c1", "own1", "u_se7g", "+966500000707")),
          },
          "(i) th1c deactivated by hand: A: BEGIN, then staff_add of u_se7g",
        ).toEqual({ "c1's active memberships": 6, BEGIN: null, "staff_add u_se7g": "added" });
        const b4 = sendOn(B, REACTIVATE, ["c1", "own1b", "th1c"]);
        await seenWaiting("(i) staff_reactivate('c1', 'own1b', 'th1c')", b4);
        expect(
          {
            COMMIT: await runHeld(A, "COMMIT"),
            "B's call": await within(b4.answer, 10_000),
            "th1c is deactivated": (
              await db.query(`SELECT deactivated_at IS NOT NULL AS d FROM memberships WHERE staff_id = 'th1c' AND clinic_id = 'c1'`)
            ).map((r) => r.d),
            "c1's active memberships": await activeIn(db, "c1"),
          },
          "(i) A: COMMIT, then B's staff_reactivate of th1c",
        ).toEqual({ COMMIT: null, "B's call": "seat_limit_reached", "th1c is deactivated": [true], "c1's active memberships": 7 });
      }),
    ONE_SERVER_MS,
  );

  it(
    "SE8: a burst over HTTP can't take more seats than are free: of eight adds at once at 4 of 5 exactly one is 201 and seven are refused, with three seats free exactly three, and with one seat free a reactivation and four adds give exactly one success",
    () =>
      withCleanup(async (defer) => {
        // Done-when 2 (D2).
        // On main (1) gives eight 201s.
        const db = await fixtureDb(defer, "se8");
        const server = await startOn(db, defer);
        const own1 = await sessionFor(db, "own1");
        const own1b = await sessionFor(db, "own1b");
        /** `n` adds sent together, the owners taking turns, each with its own email. */
        const adds = (tag: string, n: number) =>
          Array.from({ length: n }, (_, i) =>
            addStaff(server, i % 2 === 0 ? own1 : own1b, { name: "د. سارة المطيري", identifier: `${tag}${i}@se8.test` }),
          );
        const isRefused = (a: Answer) => JSON.stringify(shape(a)) === JSON.stringify(SEAT_REFUSAL);
        const succeeded = (a: Answer) => a.status === 200 || a.status === 201;
        /** How a burst was answered; `other` holds anything that is neither a success nor a refusal. */
        const tally = (answers: Answer[]) => ({
          "200 or 201": answers.filter(succeeded).length,
          "409 seat_limit_reached, no-store": answers.filter(isRefused).length,
          other: answers.filter((a) => !succeeded(a) && !isRefused(a)).map(shape),
        });
        const counts = async () =>
          (await db.query(`SELECT (SELECT count(*)::int FROM staff) AS staff, (SELECT count(*)::int FROM staff_events) AS staff_events`))[0];
        const seats = async () => seatsOf(await listStaff(server, own1));
        const before = await counts();

        // (1) On its own.
        const first = await Promise.all(adds("a", 8));
        expect(
          { ...tally(first), "statuses, sorted": first.map((a) => a.status).sort() },
          "(1) eight POST /api/staff at once (four per owner) at 4 of 5",
        ).toEqual({
          "200 or 201": 1,
          "409 seat_limit_reached, no-store": 7,
          other: [],
          "statuses, sorted": [201, 409, 409, 409, 409, 409, 409, 409],
        });
        expect({ seats: await seats(), ...(await counts()) }, "(1) seats, and the rows of staff and staff_events").toEqual({
          seats: SEATS(5, STARTING_LIMIT),
          staff: (before.staff as number) + 1,
          staff_events: (before.staff_events as number) + 1,
        });

        // (2)
        await setLimit(db, "c1", 8);
        const second = await Promise.all(adds("b", 8));
        expect(
          { ...tally(second), "statuses, sorted": second.map((a) => a.status).sort(), seats: await seats() },
          "(2) c1's limit 8: eight more POST /api/staff at once at 5 of 8",
        ).toEqual({
          "200 or 201": 3,
          "409 seat_limit_reached, no-store": 5,
          other: [],
          "statuses, sorted": [201, 201, 201, 409, 409, 409, 409, 409],
          seats: SEATS(8, 8),
        });

        // (3)
        await setLimit(db, "c1", 9);
        const third = await Promise.all([reactivate(server, own1, "th1c"), ...adds("c", 4)]);
        expect({ ...tally(third), seats: await seats() }, "(3) c1's limit 9: one reactivation of th1c and four adds at once at 8 of 9").toEqual({
          "200 or 201": 1,
          "409 seat_limit_reached, no-store": 4,
          other: [],
          seats: SEATS(9, 9),
        });
      }),
    ONE_SERVER_MS,
  );

  it(
    "SE9: 0013's staff_add and staff_reactivate are 0011's bodies line for line plus only the two DECLARE lines and the eleven-line seat block, each exactly once and at its place; staff_deactivate is still 0011's",
    () =>
      withCleanup(async (defer) => {
        // The copy (SCOPE 1). No server of its own: this reads the catalog
        // of a template copy and the migration files.
        // On main the eleven-line block appears 0 times in staff_add's
        // prosrc.
        const db = await templateCopy(defer, "se9");
        const SOURCE = "0011_staff_events.sql";
        /** The lines 0013 adds to each function, trimmed (the spec's, SCOPE 1). */
        const DECLARED = ["v_limit integer;", "v_used integer;"];
        const BLOCK = [
          "SELECT c.seat_limit INTO v_limit",
          "FROM public.clinics c",
          "WHERE c.id = p_clinic_id",
          "FOR NO KEY UPDATE;",
          "SELECT count(*)::int INTO v_used",
          "FROM public.memberships m",
          "WHERE m.clinic_id = p_clinic_id",
          "AND m.deactivated_at IS NULL;",
          "IF v_limit IS NULL OR v_used >= v_limit THEN",
          "RETURN 'seat_limit_reached';",
          "END IF;",
        ];
        const functions = [
          {
            name: "staff_add",
            signature: "public.staff_add(text,text,text,text,text,text)",
            beforeDeclared: "v_constraint text;",
            beforeBlock: ["RETURN 'forbidden';", "END IF;"],
          },
          {
            name: "staff_reactivate",
            signature: "public.staff_reactivate(text,text,text)",
            beforeDeclared: "v_deactivated_at timestamptz;",
            beforeBlock: ["RETURN 'already';", "END IF;"],
          },
        ] as const;
        const prosrcOf = async (signature: string) => {
          const [row] = await db.query(`SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure($1)`, [signature]);
          return (row?.prosrc as string | null | undefined) ?? "";
        };
        // Every 0011 body first: functionBody throws if one is missing.
        const bodies0011 = functions.map((f) => linesOf(functionBody(SOURCE, f.name)));
        const deactivate0011 = linesOf(functionBody(SOURCE, "staff_deactivate"));

        for (const [i, f] of functions.entries()) {
          const now = linesOf(await prosrcOf(f.signature));
          const blockAt = runsOf(now, BLOCK);
          // On its own.
          expect(blockAt.length, `${f.name}: times the eleven-line block appears in the live prosrc`).toBe(1);

          const declaredAt = runsOf(now, DECLARED);
          expect(declaredAt.length, `${f.name}: times the two DECLARE lines appear together in the live prosrc`).toBe(1);
          const afterBlock = now[blockAt[0] + BLOCK.length] ?? null;
          const neighbours = {
            "the line before the two DECLARE lines": now[declaredAt[0] - 1] ?? null,
            "the two lines before the block": now.slice(Math.max(blockAt[0] - 2, 0), blockAt[0]),
          };
          if (f.name === "staff_add") {
            expect(
              {
                ...neighbours,
                "the line after the two DECLARE lines": now[declaredAt[0] + DECLARED.length] ?? null,
                "the line after the block starts with v_at := to_char(": (afterBlock ?? "").startsWith("v_at := to_char("),
              },
              `${f.name}: the neighbours of the seat lines (the line after the block: ${afterBlock})`,
            ).toEqual({
              "the line before the two DECLARE lines": f.beforeDeclared,
              "the two lines before the block": f.beforeBlock,
              "the line after the two DECLARE lines": "BEGIN",
              "the line after the block starts with v_at := to_char(": true,
            });
          } else {
            expect({ ...neighbours, "the line after the block": afterBlock }, `${f.name}: the neighbours of the seat lines`).toEqual({
              "the line before the two DECLARE lines": f.beforeDeclared,
              "the two lines before the block": f.beforeBlock,
              "the line after the block": "v_now := clock_timestamp();",
            });
          }

          const seatLine = (j: number) =>
            (j >= declaredAt[0] && j < declaredAt[0] + DECLARED.length) || (j >= blockAt[0] && j < blockAt[0] + BLOCK.length);
          expect(
            now.filter((_, j) => !seatLine(j)),
            `${f.name}: the live prosrc without its 13 seat lines, against migrations/${SOURCE}`,
          ).toEqual(bodies0011[i]);
        }

        // Both through linesOf: the raw strings differ, because prosrc ends
        // with a newline that functionBody leaves out.
        expect(
          linesOf(await prosrcOf("public.staff_deactivate(text,text,text)")),
          `staff_deactivate: the live prosrc, against migrations/${SOURCE}`,
        ).toEqual(deactivate0011);
      }),
    ONE_SERVER_MS,
  );

  it(
    "SE10: 0013_seat_enforce.sql refuses a migrating role that is neither superuser nor BYPASSRLS with P0001 and leaves staff_add as it was; under a BYPASSRLS owner it applies to a clinic already over its limit without changing a row, and from then on an add and a reactivation there are refused until used is below the limit",
    () =>
      withCleanup(async (defer) => {
        // The guard and the upgrade path (SCOPE 1). No server. O28's pattern.
        // On main (a)'s 0001–0012 control passes, then reading
        // migrations/0013_seat_enforce.sql throws ENOENT.
        const NAME = "معالج اختبار";

        // (a) An owner that loses BYPASSRLS after 0012.
        const a = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(a.url, BEFORE_0013), `(a) control: 0001–0012 as ${a.role}`).toEqual(applied(BEFORE_0013));
        await runOn(testDatabaseUrl(), `ALTER ROLE ${a.role} NOBYPASSRLS`);
        const enforceSql = readMigration(ENFORCE_MIGRATION);
        const refused = await pgError(() => applyAs(a.url, enforceSql));
        const message = refused?.message ?? "";
        const [addFn] = await a.db.query(
          `SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('public.staff_add(text,text,text,text,text,text)')`,
        );
        expect(
          {
            code: refused?.code ?? null,
            "message contains the role's name": message.includes(a.role),
            "message contains staff_add": message.includes("staff_add"),
            "message matches /superuser/i": /superuser/i.test(message),
            "message matches /BYPASSRLS/i": /BYPASSRLS/i.test(message),
            "staff_add's prosrc contains seat_limit": String(addFn?.prosrc ?? "").includes("seat_limit"),
          },
          `(a) ${ENFORCE_MIGRATION} as ${a.role} after NOBYPASSRLS: ${refused === null ? "applied" : message}`,
        ).toEqual({
          code: "P0001",
          "message contains the role's name": true,
          "message contains staff_add": true,
          "message matches /superuser/i": true,
          "message matches /BYPASSRLS/i": true,
          "staff_add's prosrc contains seat_limit": false,
        });

        // (b) A BYPASSRLS owner. As admin, c1 gets an owner, five active
        // therapists and one deactivated: 6 used, limit 5.
        const b = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(b.url, BEFORE_0013), `(b) 0001–0012 as ${b.role}`).toEqual(applied(BEFORE_0013));
        const members: [string, "owner" | "therapist", boolean][] = [
          ["o1", "owner", true],
          ...[1, 2, 3, 4, 5].map((n): [string, "therapist", boolean] => [`t${n}`, "therapist", true]),
          ["b1", "therapist", false],
        ];
        for (const [id, role, active] of members) {
          await b.db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, 'حساب قائم', NULL, $2, $3)`, [
            id,
            `${id}@se10.test`,
            CREATED_AT,
          ]);
          await b.db.query(
            `INSERT INTO memberships(staff_id, clinic_id, role, "createdAt", deactivated_at) VALUES ($1, 'c1', $2, $3, $4)`,
            [id, role, CREATED_AT, active ? null : CREATED_AT],
          );
        }
        expect(
          { used: await activeIn(b.db, "c1"), limit: (await b.db.query(`SELECT seat_limit FROM clinics WHERE id = 'c1'`))[0].seat_limit },
          "(b) c1 before 0013",
        ).toEqual({ used: 6, limit: STARTING_LIMIT });
        const FIVE = ["staff", "memberships", "staff_events", "clinics", "seat_limit_events"];
        const before = await tablesText(b.db, FIVE);
        expect(await applyEach(b.url, [ENFORCE_MIGRATION]), `(b) ${ENFORCE_MIGRATION} as ${b.role}`).toEqual(applied([ENFORCE_MIGRATION]));
        expect(await tablesText(b.db, FIVE), `(b) staff, memberships, staff_events, clinics and seat_limit_events after ${ENFORCE_MIGRATION}`).toEqual(
          before,
        );
        expect(
          {
            "staff_add as o1": await outcome(b.db.url, ADD, ["c1", "o1", "u_se10a", NAME, "+966500001011", null]),
            "staff_reactivate('c1', 'o1', 'b1')": await outcome(b.db.url, REACTIVATE, ["c1", "o1", "b1"]),
          },
          "(b) as mada_app at 6 of 5",
        ).toEqual({ "staff_add as o1": "seat_limit_reached", "staff_reactivate('c1', 'o1', 'b1')": "seat_limit_reached" });
        await b.db.query(`UPDATE clinics SET seat_limit = 7 WHERE id = 'c1'`);
        expect(
          {
            "staff_add as o1": await outcome(b.db.url, ADD, ["c1", "o1", "u_se10b", NAME, "+966500001012", null]),
            "staff_reactivate('c1', 'o1', 'b1')": await outcome(b.db.url, REACTIVATE, ["c1", "o1", "b1"]),
          },
          "(b) as mada_app after admin sets c1's limit to 7 (6 of 7, then 7 of 7)",
        ).toEqual({ "staff_add as o1": "added", "staff_reactivate('c1', 'o1', 'b1')": "seat_limit_reached" });
      }),
    NO_SERVER_MS,
  );
});
