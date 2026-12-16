import { createHash, randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import {
  APP_ROLE,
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
import { CONTROL, FORMAT_ONLY, KEPT, STRIPPED, points, type RefusedCase, type StoredCase } from "./staff-name-cases";

// O1–O10 of #49 (the owner adds and removes therapists), written before the
// implementation, in a separate session, from the approved spec (v2, with the
// approval's clarifications). PR 49-0 ships them with no app code and no
// migration, so every one is red on main by design, until 49a merges.
//
// What each does on main, where neither /api/staff, /staff,
// 0008_manage_staff.sql, staff_add nor staff_deactivate exists:
//  - O1: own1's first POST /api/staff answers 404.
//  - O2, O3, O7: the first request to /api/staff answers 404.
//  - O4: th1's GET /staff answers 404, not 307.
//  - O5, O6: own1's POST /api/staff/th1/deactivate answers 404.
//  - O8: the first direct call, staff_add, fails 42883 (no such function).
//  - O9: to_regprocedure('public.staff_add(…)') is NULL.
//  - O10: (a)'s 0001–0007 control passes, then reading
//    migrations/0008_manage_staff.sql throws ENOENT.
//
// Every HTTP response is asserted before any SQL that names deactivated_at,
// so on main a test fails on the route or the page, never with 42703.
//
// The tests import no app code: everything goes through HTTP or SQL (O10
// reads the migration files as text). Each server test starts one server on
// its own copy of a database migrated once in this file, with
// RAILWAY_ENVIRONMENT_NAME and SENTRY_DEBUG_ROUTE set to empty strings (which
// win over any env file; the empty Railway name selects the log sender) and
// no MADA_CLINIC_ID. Every request sets its own X-Real-IP and sends no Origin.
//
// Sessions are minted with `sessionFor` (SQL, through the real
// auth_session_create, with the harness's hash rule) or through the real code
// flow (`signInByCode`). Every session a test needs is minted before any
// deactivation; O6 then inserts two session rows by hand, as the spec says.
//
// The database and request helpers follow pg-gate.test.ts; O10's follow W7
// in pg-therapist.test.ts. Nothing is shared.

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** One server on a template copy: the first test in a run also pays for the migrating server start. */
const ONE_SERVER_MS = 2 * SERVER_START_MS + 120_000;
/** A test with no server. */
const NO_SERVER_MS = 120_000;

/** The fixed "createdAt" of the fixture's rows. */
const CREATED_AT = "2026-12-01T09:00:00.000Z";

/** The API's timestamp format (createdAt, deactivatedAt). */
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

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

/* ─── Fixture ──────────────────────────────────────────────────────────── */

const C2_NAME = "عيادة الاختبار الثانية";

type Account = {
  id: string;
  clinic: string;
  role: "owner" | "therapist";
  name: string;
  phone: string | null;
  email: string | null;
};

/** The spec's fixture, in its order. */
const ACCOUNTS: Account[] = [
  { id: "own1", clinic: "c1", role: "owner", name: "مالكة العيادة", phone: "+966500000101", email: null },
  { id: "own1b", clinic: "c1", role: "owner", name: "مالك ثانٍ", phone: null, email: "own1b@clinic.test" },
  { id: "th1", clinic: "c1", role: "therapist", name: "د. ليلى الحربي", phone: "+966500000102", email: "th1@clinic.test" },
  { id: "th1b", clinic: "c1", role: "therapist", name: "د. فهد الدوسري", phone: "+966500000103", email: null },
  { id: "own2", clinic: "c2", role: "owner", name: "مالك العيادة الثانية", phone: "+966500000201", email: null },
  { id: "th2", clinic: "c2", role: "therapist", name: "د. سلمان العنزي", phone: null, email: "th2@clinic.test" },
];
const account = (id: string) => ACCOUNTS.find((a) => a.id === id)!;

/** An active fixture account as GET /api/staff lists it. */
const listed = (id: string) => {
  const a = account(id);
  return {
    id: a.id,
    name: a.name,
    phone: a.phone,
    email: a.email,
    role: a.role,
    active: true,
    createdAt: CREATED_AT,
    deactivatedAt: null,
    addedBy: null,
    deactivatedBy: null,
  };
};

/**
 * One test's database: a template copy (c1 with p1, p2 and p3), and as admin
 * clinic c2 and the fixture's six accounts and memberships, every
 * "createdAt" CREATED_AT. `tag` keeps the copies' names apart.
 */
async function fixtureDb(defer: Defer, tag: string): Promise<Db> {
  const db = await copyOf(await migratedTemplate(), tag);
  defer(db.drop);
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, ["c2", C2_NAME, CREATED_AT]);
  // #110 (PR 110-0): from 0013 an add is refused at the seat limit, and O1,
  // O11, O12 and O22 add more than one therapist to c1, which this fixture
  // leaves at 4 of 5. These tests aren't about seats, so both clinics get
  // room. The limit's own tests are in pg-seats.test.ts.
  // #130 (PR 130-0): a dual write in one transaction (one multi-statement
  // query), because from 130a a clinic's limit moves only with its
  // subscription's seats: the cause `founder`, `UPDATE subscriptions SET
  // seats`, then `UPDATE clinics SET seat_limit`. On main the second write
  // does the work; from 130a it is a no-op that passes the guard. GREEN on
  // main and on 130a.
  await db.query(
    `BEGIN;
     SELECT set_config('mada.subscription_cause', 'founder', true);
     UPDATE subscriptions SET seats = 50, reason = 'اختبار' WHERE clinic_id IN ('c1', 'c2');
     UPDATE clinics SET seat_limit = 50 WHERE id IN ('c1', 'c2');
     COMMIT`,
  );
  for (const a of ACCOUNTS) {
    await db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, $2, $3, $4, $5)`, [
      a.id,
      a.name,
      a.phone,
      a.email,
      CREATED_AT,
    ]);
    await db.query(`INSERT INTO memberships(staff_id, clinic_id, role, "createdAt") VALUES ($1, $2, $3, $4)`, [
      a.id,
      a.clinic,
      a.role,
      CREATED_AT,
    ]);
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
  return { "X-Real-IP": `10.49.${Math.floor(ipCount / 250)}.${(ipCount % 250) + 1}` };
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
const isHtml = (a: Answer) => (a.contentType ?? "").includes("text/html");
const noStore = (a: Answer) => (a.headers.get("cache-control") ?? "").includes("no-store");

/** An answer as the assertions compare it: status, the JSON body (or the text, cut short), and whether it is no-store. */
const shape = (a: Answer) => ({ status: a.status, body: a.json !== undefined ? a.json : told(a).body, "no-store": noStore(a) });
/** A JSON error answer with no-store. */
const refusal = (status: number, error: string) => ({ status, body: { error }, "no-store": true });
const FORBIDDEN = refusal(403, "forbidden");

/** The path a Location header resolves to, against the server's base. */
function location(server: Server, a: Answer) {
  const header = a.headers.get("location");
  if (header === null) return null;
  return new URL(header, server.base).pathname;
}

/** A redirect as the assertions compare it: status and Location path. */
const redirect = (server: Server, a: Answer) => ({ status: a.status, "Location path": location(server, a) });

/** HTML with every `<!-- -->` (React's text-node separator) removed. */
const strip = (html: string) => html.replaceAll("<!-- -->", "");

/** The handout page's closing line, naming the session's therapist (pg-therapist's). */
const handoutLine = (name: string) => `خطة علاجك من ${name} — راجِع`;

/* ─── The staff API ────────────────────────────────────────────────────── */

type Listed = {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  role: string;
  active: boolean;
  createdAt: string;
  deactivatedAt: string | null;
  addedBy: string | null;
  deactivatedBy: string | null;
};

const addStaff = (server: Server, cookie: string | null, body: unknown) => call(server, "POST", "/api/staff", cookie, body);
const listStaff = (server: Server, cookie: string | null) => call(server, "GET", "/api/staff", cookie);
const deactivate = (server: Server, cookie: string | null, id: string) =>
  call(server, "POST", `/api/staff/${encodeURIComponent(id)}/deactivate`, cookie);
/** POST /api/staff/<id>/reactivate (#69), with an optional body (the route must ignore it). */
const reactivate = (server: Server, cookie: string | null, id: string, body?: unknown) =>
  call(server, "POST", `/api/staff/${encodeURIComponent(id)}/reactivate`, cookie, body);

/** The `staff` array of a 200 GET /api/staff, or [] for any other answer. */
const staffOf = (a: Answer): Listed[] =>
  a.status === 200 && Array.isArray((a.json as { staff?: unknown } | undefined)?.staff) ? (a.json as { staff: Listed[] }).staff : [];

/** GET /api/auth/session's status for a cookie. */
const sessionStatus = async (server: Server, cookie: string | null) => (await call(server, "GET", "/api/auth/session", cookie)).status;

/* ─── The code flow ────────────────────────────────────────────────────── */

const logLines = (server: Server) => server.log().split(/\r?\n/);
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The codes in the `[login-code] to=X code=<8 digits>` lines so far, in order. */
const codeLines = (server: Server, to: string) => {
  const pattern = new RegExp(`^\\[login-code\\] to=${escapeRegExp(to)} code=(\\d{8})$`);
  return logLines(server)
    .map((line) => pattern.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => m[1]);
};

/** "The code for X": from the last matching log line, polled for up to 5 seconds. */
async function codeFor(server: Server, to: string, count: number): Promise<string> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const found = codeLines(server, to);
    if (found.length >= count) return found[found.length - 1];
    if (Date.now() > deadline) {
      throw new Error(`the log has ${found.length} line(s) "[login-code] to=${to} code=<8 digits>" after 5 s, not ${count}`);
    }
    await sleep(50);
  }
}

/** The mada_session values a response sets (non-empty ones). */
const sessionCookies = (a: Answer) =>
  a.setCookies
    .map((header) => header.split(";")[0].trim())
    .filter((pair) => pair.startsWith("mada_session=") && pair.length > "mada_session=".length);

/**
 * Signs X in through the real code flow (log sender), with no Origin header:
 * POST /api/auth/code, the code from the log, POST /api/auth/code/check,
 * which must answer 200 with one mada_session cookie. `to` is X's normalised
 * form. Returns the Cookie header value.
 */
async function signInByCode(server: Server, typed: string, to: string): Promise<string> {
  const before = codeLines(server, to).length;
  const asked = await call(server, "POST", "/api/auth/code", null, { identifier: typed });
  if (asked.status !== 200) {
    throw new Error(`signInByCode ${typed}: POST /api/auth/code answered ${JSON.stringify(told(asked))}, not 200`);
  }
  const code = await codeFor(server, to, before + 1);
  const check = await call(server, "POST", "/api/auth/code/check", null, { identifier: typed, code });
  const values = sessionCookies(check);
  if (check.status !== 200 || values.length !== 1) {
    throw new Error(
      `signInByCode ${typed}: POST /api/auth/code/check answered ${JSON.stringify(told(check))} ` +
        `with ${values.length} mada_session cookie(s), not 200 with one. Set-Cookie: ${JSON.stringify(check.setCookies)}`,
    );
  }
  return values[0];
}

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

/** The rows of one table, as text, sorted. */
const tableText = async (db: Db, table: string) =>
  (await db.query(`SELECT t::text AS r FROM ${quoteIdent(table)} t ORDER BY 1`)).map((r) => r.r as string);

/** The row count of every table in public. */
async function rowCounts(db: Db): Promise<Record<string, number>> {
  const tables = await db.query(
    `SELECT table_name AS name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`,
  );
  const out: Record<string, number> = {};
  for (const { name } of tables) {
    const [{ n }] = await db.query(`SELECT count(*)::int AS n FROM ${quoteIdent(name as string)}`);
    out[name as string] = n as number;
  }
  return out;
}

/** The database clock, as text (compared in SQL, never as a JS Date). */
const dbClock = async (db: Db) => (await db.query(`SELECT clock_timestamp()::text AS t`))[0].t as string;

/* ─── Direct calls, as mada_app with no clinic context ─────────────────── */

const ADD = "SELECT staff_add($1, $2, $3, $4, $5, $6) AS r";
const DEACTIVATE = "SELECT staff_deactivate($1, $2, $3) AS r";
const REACTIVATE = "SELECT staff_reactivate($1, $2, $3) AS r";
const SIGN_IN_LOOKUP = "SELECT staff_id, clinic_id, role FROM sign_in_lookup($1)";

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

/* ─── O10: applying migrations as a chosen owner (W7's helpers) ────────── */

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

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("the owner adds and removes therapists (#49)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "O1: an owner adds a therapist by phone (Arabic digits, spaces) and by email, ignoring role, clinic, phone and email in the body; each can sign in as a c1 therapist; the owner's list is no-store, sorted by createdAt then id, and holds them",
    () =>
      withCleanup(async (defer) => {
        // Done-when "an added therapist can sign in".
        // On main own1's first POST /api/staff answers 404.
        const db = await fixtureDb(defer, "o1");
        const server = await startOn(db, defer);
        const own1 = await sessionFor(db, "own1");

        const first = await addStaff(server, own1, {
          name: "  د. نورة السبيعي  ",
          identifier: "+٩٦٦ ٥٠ ٠٠٠ ٠٣٠١",
          role: "owner",
          clinicId: "c2",
          phone: "+966500000999",
          email: "x@y.test",
        });
        expect(shape(first), "own1: POST /api/staff (N, by phone, with role, clinicId, phone and email in the body)").toEqual({
          status: 201,
          body: {
            staff: {
              id: expect.stringMatching(/^u[0-9a-f]{12}$/),
              name: "د. نورة السبيعي",
              phone: "+966500000301",
              email: null,
              role: "therapist",
              active: true,
              createdAt: expect.stringMatching(ISO),
              deactivatedAt: null,
              addedBy: "own1",
              deactivatedBy: null,
            },
          },
          "no-store": true,
        });
        const N = (first.json as { staff: Listed }).staff;

        const second = await addStaff(server, own1, { name: "د. هدى القحطاني", identifier: "Huda.Q@Clinic.Test" });
        expect(shape(second), "own1: POST /api/staff (E, by email)").toEqual({
          status: 201,
          body: {
            staff: {
              id: expect.stringMatching(/^u[0-9a-f]{12}$/),
              name: "د. هدى القحطاني",
              phone: null,
              email: "huda.q@clinic.test",
              role: "therapist",
              active: true,
              createdAt: expect.stringMatching(ISO),
              deactivatedAt: null,
              addedBy: "own1",
              deactivatedBy: null,
            },
          },
          "no-store": true,
        });
        const E = (second.json as { staff: Listed }).staff;

        // Each signs in through the real code flow (signInByCode throws
        // unless the check answers 200 with one cookie).
        const nCookie = await signInByCode(server, "+966500000301", "+966500000301");
        const eCookie = await signInByCode(server, "HUDA.Q@CLINIC.TEST", "huda.q@clinic.test");
        const whoAmI = async (cookie: string) => {
          const a = await call(server, "GET", "/api/auth/session", cookie);
          return { status: a.status, body: a.json ?? told(a).body };
        };
        expect(
          { N: await whoAmI(nCookie), E: await whoAmI(eCookie) },
          "GET /api/auth/session as N and as E",
        ).toEqual({
          N: { status: 200, body: { staffId: N.id, clinicId: "c1", role: "therapist" } },
          E: { status: 200, body: { staffId: E.id, clinicId: "c1", role: "therapist" } },
        });

        const nDashboard = await call(server, "GET", "/dashboard", nCookie);
        const nHtml = strip(nDashboard.text);
        expect(
          {
            status: nDashboard.status,
            "shows N's name": nHtml.includes(N.name),
            'has href="/staff"': nDashboard.text.includes('href="/staff"'),
          },
          "N: GET /dashboard",
        ).toEqual({ status: 200, "shows N's name": true, 'has href="/staff"': false });
        expect((await listStaff(server, nCookie)).status, "N: GET /api/staff").toBe(403);

        const list = await listStaff(server, own1);
        const items = staffOf(list);
        // The sort rule on the raw response: createdAt, then id, byte order.
        // The items are compared keyed by id: two adds can share a
        // millisecond, and then the order comes from the random id.
        const outOfOrder = items.slice(1).flatMap((x, i) => {
          const p = items[i];
          const ok = p.createdAt < x.createdAt || (p.createdAt === x.createdAt && p.id < x.id);
          return ok ? [] : [`${p.id} (${p.createdAt}) before ${x.id} (${x.createdAt})`];
        });
        expect(
          {
            status: list.status,
            "no-store": noStore(list),
            entries: items.length,
            "pairs out of (createdAt, id) order": outOfOrder,
            "by id": Object.fromEntries(items.map((x) => [x.id, x])),
          },
          `own1: GET /api/staff ${JSON.stringify(told(list))}`,
        ).toEqual({
          status: 200,
          "no-store": true,
          entries: 6,
          "pairs out of (createdAt, id) order": [],
          "by id": {
            own1: listed("own1"),
            own1b: listed("own1b"),
            th1: listed("th1"),
            th1b: listed("th1b"),
            [N.id]: N,
            [E.id]: E,
          },
        });

        // Only now, SQL that names deactivated_at.
        const rowsOf = async (id: string) => ({
          staff: await db.query(`SELECT name, phone, email FROM staff WHERE id = $1`, [id]),
          memberships: await db.query(
            `SELECT clinic_id, role, deactivated_at IS NULL AS "deactivated_at is NULL" FROM memberships WHERE staff_id = $1`,
            [id],
          ),
        });
        const snapshot = await snapshotRows(db);
        expect(
          {
            N: await rowsOf(N.id),
            E: await rowsOf(E.id),
            "rows containing +966500000999": Object.entries(snapshot).flatMap(([table, rows]) =>
              rows.filter((r) => r.includes("+966500000999")).map((r) => `${table}: ${r}`),
            ),
          },
          "the rows, in SQL",
        ).toEqual({
          N: {
            staff: [{ name: "د. نورة السبيعي", phone: "+966500000301", email: null }],
            memberships: [{ clinic_id: "c1", role: "therapist", "deactivated_at is NULL": true }],
          },
          E: {
            staff: [{ name: "د. هدى القحطاني", phone: null, email: "huda.q@clinic.test" }],
            memberships: [{ clinic_id: "c1", role: "therapist", "deactivated_at is NULL": true }],
          },
          "rows containing +966500000999": [],
        });
      }),
    ONE_SERVER_MS,
  );

  it(
    "O2: an invalid body is 400 (invalid_json, then invalid_name, then invalid_identifier, in that order), a taken identifier is 409 identifier_taken, whether in this clinic or another clinic, and a deactivated therapist's identifier in this clinic is 409 identifier_deactivated; every one is no-store and writes no row",
    () =>
      withCleanup(async (defer) => {
        // Done-when "an added therapist can sign in" (D5, D7, D9).
        // On main the first POST /api/staff answers 404.
        const db = await fixtureDb(defer, "o2");
        const server = await startOn(db, defer);
        const own1 = await sessionFor(db, "own1");

        const staffBefore = await tableText(db, "staff");
        const membershipsBefore = await db.query(`SELECT * FROM memberships ORDER BY staff_id`);
        const unchanged = async (label: string) => {
          expect(
            { staff: await tableText(db, "staff"), memberships: await db.query(`SELECT * FROM memberships ORDER BY staff_id`) },
            `the staff and memberships rows after ${label}`,
          ).toEqual({ staff: staffBefore, memberships: membershipsBefore });
        };

        const cases: [string, unknown, ReturnType<typeof refusal>][] = [
          ['"x"', "x", refusal(400, "invalid_json")],
          ["[]", "[]", refusal(400, "invalid_json")],
          ["no name", { identifier: "+966500000501" }, refusal(400, "invalid_name")],
          ['name "   "', { name: "   ", identifier: "+966500000502" }, refusal(400, "invalid_name")],
          ['name "د. س\\nع"', { name: "د. س\nع", identifier: "+966500000503" }, refusal(400, "invalid_name")],
          ["name 5", { name: 5, identifier: "+966500000504" }, refusal(400, "invalid_name")],
          ["no identifier", { name: "د. سعد" }, refusal(400, "invalid_identifier")],
          ['identifier "0501234567"', { name: "د. سعد", identifier: "0501234567" }, refusal(400, "invalid_identifier")],
          ["phone only, no identifier", { name: "د. سعد", phone: "+966500000505" }, refusal(400, "invalid_identifier")],
          ["a bad name and a bad identifier", { name: "   ", identifier: "0501234567" }, refusal(400, "invalid_name")],
          ["th1's email as TH1@Clinic.Test", { name: "د. سعد", identifier: "TH1@Clinic.Test" }, refusal(409, "identifier_taken")],
          ["th2's email (c2)", { name: "د. سعد", identifier: "th2@clinic.test" }, refusal(409, "identifier_taken")],
          ["own1's phone", { name: "د. سعد", identifier: "+966500000101" }, refusal(409, "identifier_taken")],
        ];
        for (const [label, body, want] of cases) {
          expect(shape(await addStaff(server, own1, body)), `own1: POST /api/staff, ${label}`).toEqual(want);
          await unchanged(label);
        }

        // A deactivated therapist's phone stays with the account (#49 D9), and
        // in its own clinic the answer says so: identifier_deactivated, so the
        // owner reactivates instead (#69 D8). Red on main until 69a merges, by
        // design: main answers identifier_taken.
        const off = await deactivate(server, own1, "th1b");
        expect({ status: off.status, body: off.json ?? told(off).body }, "own1: POST /api/staff/th1b/deactivate").toEqual({
          status: 200,
          body: { ok: true },
        });
        const staffAfterDeactivation = await tableText(db, "staff");
        const membershipsAfterDeactivation = await db.query(`SELECT * FROM memberships ORDER BY staff_id`);
        expect(
          shape(await addStaff(server, own1, { name: "د. سعد", identifier: "+966500000103" })),
          "own1: POST /api/staff, th1b's phone after th1b is deactivated",
        ).toEqual(refusal(409, "identifier_deactivated"));

        // Only now, SQL that names deactivated_at.
        const membershipsAfter = await db.query(`SELECT * FROM memberships ORDER BY staff_id`);
        const th1bState = (rows: Row[]) =>
          rows.map((r) => (r.staff_id === "th1b" ? { ...r, deactivated_at: r.deactivated_at === null ? "NULL" : "set" } : r));
        expect(
          {
            "staff, unchanged by the last request": await tableText(db, "staff"),
            "memberships, unchanged by the last request": membershipsAfter,
            staff: await tableText(db, "staff"),
            "memberships, th1b's deactivated_at as NULL or set": th1bState(membershipsAfter),
          },
          "the staff and memberships rows at the end",
        ).toEqual({
          "staff, unchanged by the last request": staffAfterDeactivation,
          "memberships, unchanged by the last request": membershipsAfterDeactivation,
          staff: staffBefore,
          "memberships, th1b's deactivated_at as NULL or set": membershipsBefore.map((r) =>
            r.staff_id === "th1b" ? { ...r, deactivated_at: "set" } : r,
          ),
        });
      }),
    ONE_SERVER_MS,
  );

  it(
    "O3: a therapist's list, add (valid or invalid JSON) and deactivate (self, a peer, an owner, another clinic's account, an unknown id) are all 403 forbidden, no-store, and change no row",
    () =>
      withCleanup(async (defer) => {
        // Done-when "a therapist can't add or deactivate anyone" (D2, D7).
        // On main GET /api/staff answers 404.
        const db = await fixtureDb(defer, "o3");
        const server = await startOn(db, defer);
        const th1 = await sessionFor(db, "th1");
        const th1b = await sessionFor(db, "th1b");

        const tables = ["staff", "memberships", "auth_sessions"];
        const rows = async () => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, await tableText(db, t)])));
        const before = await rows();

        const s = steps();
        s.note("th1: GET /api/staff", shape(await listStaff(server, th1)), FORBIDDEN);
        s.note(
          "th1: POST /api/staff with a valid body",
          shape(await addStaff(server, th1, { name: "د. نوال", identifier: "+966500000402" })),
          FORBIDDEN,
        );
        s.note('th1: POST /api/staff "x"', shape(await addStaff(server, th1, "x")), FORBIDDEN);
        for (const id of ["th1b", "th1", "own1", "th2", "nobody"]) {
          s.note(`th1: POST /api/staff/${id}/deactivate`, shape(await deactivate(server, th1, id)), FORBIDDEN);
        }
        s.note("the staff, memberships and auth_sessions rows", await rows(), before);
        s.note(
          "accounts with +966500000402",
          (await db.query(`SELECT id FROM staff WHERE phone = '+966500000402'`)).map((r) => r.id),
          [],
        );
        s.note("th1b: GET /api/auth/session", await sessionStatus(server, th1b), 200);
        s.verify();
      }),
    ONE_SERVER_MS,
  );

  it(
    "O4: /staff redirects a therapist to /dashboard and the nav shows no staff link to a therapist; an owner gets the page and the nav item; an owner turned therapist is redirected on the next load",
    () =>
      withCleanup(async (defer) => {
        // Done-when "a therapist can't add or deactivate anyone" (D8).
        // On main th1's GET /staff answers 404, not 307.
        const db = await fixtureDb(defer, "o4");
        const server = await startOn(db, defer);
        const th1 = await sessionFor(db, "th1");
        const own1 = await sessionFor(db, "own1");
        const own1b = await sessionFor(db, "own1b");

        const page = (a: Answer) => {
          const html = strip(a.text);
          return {
            status: a.status,
            "text/html": isHtml(a),
            'has href="/staff"': a.text.includes('href="/staff"'),
            "has فريق العيادة": html.includes("فريق العيادة"),
          };
        };

        const s = steps();
        s.note("th1: GET /staff", redirect(server, await call(server, "GET", "/staff", th1)), {
          status: 307,
          "Location path": "/dashboard",
        });
        s.note("th1: GET /dashboard", page(await call(server, "GET", "/dashboard", th1)), {
          status: 200,
          "text/html": true,
          'has href="/staff"': false,
          "has فريق العيادة": false,
        });
        s.note("own1: GET /staff", page(await call(server, "GET", "/staff", own1)), {
          status: 200,
          "text/html": true,
          'has href="/staff"': true,
          "has فريق العيادة": true,
        });
        const ownDashboard = await call(server, "GET", "/dashboard", own1);
        s.note(
          "own1: GET /dashboard",
          { status: ownDashboard.status, 'has href="/staff"': ownDashboard.text.includes('href="/staff"') },
          { status: 200, 'has href="/staff"': true },
        );
        await db.query(`UPDATE memberships SET role = 'therapist' WHERE staff_id = 'own1b'`);
        s.note("own1b, after admin makes it a therapist: GET /staff", redirect(server, await call(server, "GET", "/staff", own1b)), {
          status: 307,
          "Location path": "/dashboard",
        });
        s.verify();
      }),
    ONE_SERVER_MS,
  );

  it(
    "O5: deactivating a therapist signs both of their devices out on the next request, revokes every session row at the deactivation time, and deletes nothing; the handout still names them and other accounts stay signed in",
    () =>
      withCleanup(async (defer) => {
        // Done-when "a deactivated therapist is signed out on their next
        // request" and "nothing is deleted" (D1, D3, D4).
        // On main own1's POST /api/staff/th1/deactivate answers 404.
        const db = await fixtureDb(defer, "o5");
        const server = await startOn(db, defer);
        const own1 = await sessionFor(db, "own1");
        const th1b = await sessionFor(db, "th1b");
        const K2 = await sessionFor(db, "th1");
        const K1 = await signInByCode(server, "+966500000102", "+966500000102");

        const made = await call(server, "POST", "/api/sessions", K1, { patientId: "p1" });
        expect(made.status, `th1 (K1): POST /api/sessions ${JSON.stringify(told(made))}`).toBe(201);
        const { id: sessionId, handoutToken } = (made.json as { session: { id: string; handoutToken: string } }).session;

        const countsBefore = await rowCounts(db);
        const staffRowBefore = await db.query(`SELECT t::text AS r FROM staff t WHERE id = 'th1'`);
        const sessionRowBefore = await db.query(`SELECT t::text AS r FROM sessions t WHERE id = $1`, [sessionId]);

        const t0 = await dbClock(db);
        const off = await deactivate(server, own1, "th1");
        expect({ status: off.status, body: off.json ?? told(off).body }, "own1: POST /api/staff/th1/deactivate").toEqual({
          status: 200,
          body: { ok: true },
        });
        const t1 = await dbClock(db);

        for (const [label, cookie] of [
          ["K1 (code flow)", K1],
          ["K2 (minted)", K2],
        ] as const) {
          const dashboard = await call(server, "GET", "/dashboard", cookie);
          expect(
            {
              "GET /api/auth/session": (await call(server, "GET", "/api/auth/session", cookie)).status,
              "GET /api/patients": (await call(server, "GET", "/api/patients", cookie)).status,
              "POST /api/sessions": (await call(server, "POST", "/api/sessions", cookie, { patientId: "p1" })).status,
              "GET /dashboard": redirect(server, dashboard),
            },
            `th1's ${label}, after the deactivation`,
          ).toEqual({
            "GET /api/auth/session": 401,
            "GET /api/patients": 401,
            "POST /api/sessions": 401,
            "GET /dashboard": { status: 307, "Location path": "/signin" },
          });
        }

        const handout = await call(server, "GET", `/h/${handoutToken}`, null);
        expect(
          { status: handout.status, [`contains "${handoutLine("د. ليلى الحربي")}"`]: strip(handout.text).includes(handoutLine("د. ليلى الحربي")) },
          "GET /h/<token>, no cookie",
        ).toEqual({ status: 200, [`contains "${handoutLine("د. ليلى الحربي")}"`]: true });
        expect(
          { own1: await sessionStatus(server, own1), th1b: await sessionStatus(server, th1b) },
          "GET /api/auth/session as own1 and th1b",
        ).toEqual({ own1: 200, th1b: 200 });
        const list = await listStaff(server, own1);
        const th1Listed = staffOf(list).find((x) => x.id === "th1");

        // Only now, SQL that names deactivated_at. t0 and t1 stay text and
        // are compared in SQL.
        const [expectedAt] = await db.query(
          `SELECT to_char(deactivated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at
           FROM memberships WHERE staff_id = 'th1'`,
        );
        expect(
          { status: list.status, "no-store": noStore(list), th1: th1Listed },
          `own1: GET /api/staff ${JSON.stringify(told(list))}`,
        ).toEqual({
          status: 200,
          "no-store": true,
          th1: {
            ...listed("th1"),
            active: false,
            deactivatedAt: expectedAt?.at ?? "th1's membership is gone",
            deactivatedBy: "own1",
          },
        });

        const [membership] = await db.query(
          `SELECT clinic_id, role,
                  deactivated_at IS NOT NULL AS "deactivated_at is set",
                  deactivated_at >= $1::timestamptz AND deactivated_at <= $2::timestamptz AS "deactivated_at in [t0, t1]"
           FROM memberships WHERE staff_id = 'th1'`,
          [t0, t1],
        );
        const [revoked] = await db.query(
          `SELECT count(*)::int AS rows,
                  count(*) FILTER (WHERE s.revoked_at = m.deactivated_at)::int AS "revoked_at = deactivated_at"
           FROM auth_sessions s LEFT JOIN memberships m ON m.staff_id = s.staff_id
           WHERE s.staff_id = 'th1'`,
        );
        const countsAfter = await rowCounts(db);
        expect(
          {
            "th1's membership": membership ?? null,
            "th1's auth_sessions": revoked,
            "th1's staff row": await db.query(`SELECT t::text AS r FROM staff t WHERE id = 'th1'`),
            "the clinical session row": await db.query(`SELECT t::text AS r FROM sessions t WHERE id = $1`, [sessionId]),
            "tables with fewer rows": Object.keys(countsBefore).filter((t) => (countsAfter[t] ?? 0) < countsBefore[t]),
          },
          `the rows, in SQL (t0 ${t0}, t1 ${t1})`,
        ).toEqual({
          "th1's membership": {
            clinic_id: "c1",
            role: "therapist",
            "deactivated_at is set": true,
            "deactivated_at in [t0, t1]": true,
          },
          "th1's auth_sessions": { rows: 2, "revoked_at = deactivated_at": 2 },
          "th1's staff row": staffRowBefore,
          "the clinical session row": sessionRowBefore,
          "tables with fewer rows": [],
        });
      }),
    ONE_SERVER_MS,
  );

  it(
    "O6: a deactivated therapist gets no new code, can't use an old one, can't get a session made for them, and a session row inserted after deactivation is still refused; sign_in_lookup finds nothing; an active account in c2 still signs in",
    () =>
      withCleanup(async (defer) => {
        // Done-when "a deactivated therapist … can't sign in again" (D3,
        // D10): each of the five functions' filters.
        // On main own1's POST /api/staff/th1/deactivate answers 404.
        const db = await fixtureDb(defer, "o6");
        const server = await startOn(db, defer);
        const own1 = await sessionFor(db, "own1");
        const TH1_EMAIL = "th1@clinic.test";
        const TH1_PHONE = "+966500000102";
        const TH2_EMAIL = "th2@clinic.test";

        // C_old: asked for before the deactivation, and never used.
        const askOld = await call(server, "POST", "/api/auth/code", null, { identifier: TH1_EMAIL });
        expect(told(askOld), "POST /api/auth/code for th1's email, before the deactivation").toEqual({
          status: 200,
          body: '{"ok":true}',
        });
        const cOld = await codeFor(server, TH1_EMAIL, 1);

        const off = await deactivate(server, own1, "th1");
        expect({ status: off.status, body: off.json ?? told(off).body }, "own1: POST /api/staff/th1/deactivate").toEqual({
          status: 200,
          body: { ok: true },
        });

        // (a) No new code: th2's line is the proof the requests were handled.
        const asked = {
          "th1's email": told(await call(server, "POST", "/api/auth/code", null, { identifier: TH1_EMAIL })),
          "th1's phone": told(await call(server, "POST", "/api/auth/code", null, { identifier: TH1_PHONE })),
          "th2's email": told(await call(server, "POST", "/api/auth/code", null, { identifier: TH2_EMAIL })),
        };
        const OK = { status: 200, body: '{"ok":true}' };
        expect(asked, "(a) POST /api/auth/code after the deactivation").toEqual({
          "th1's email": OK,
          "th1's phone": OK,
          "th2's email": OK,
        });
        const th2Code = await codeFor(server, TH2_EMAIL, 1);
        expect(
          { "th1's email": codeLines(server, TH1_EMAIL).length, "th1's phone": codeLines(server, TH1_PHONE).length },
          "(a) [login-code] lines, once th2's has appeared",
        ).toEqual({ "th1's email": 1, "th1's phone": 0 });

        // (b) The old code fails, and the failure is recorded.
        const failures = async () =>
          (
            await db.query(`SELECT count(*)::int AS n FROM login_events WHERE kind = 'failure' AND identifier = $1`, [TH1_EMAIL])
          )[0].n as number;
        const failuresBefore = await failures();
        const checked = await call(server, "POST", "/api/auth/code/check", null, { identifier: TH1_EMAIL, code: cOld });
        expect(
          { ...told(checked), "mada_session cookies set": sessionCookies(checked), "failure events added": (await failures()) - failuresBefore },
          "(b) POST /api/auth/code/check with th1's email and C_old",
        ).toEqual({ status: 401, body: '{"error":"invalid_code"}', "mada_session cookies set": [], "failure events added": 1 });

        // (d)'s and (f)'s session rows, inserted by hand after the deactivation.
        const insertSession = async (staffId: string) => {
          const token = randomBytes(32).toString("base64url");
          await db.query(
            `INSERT INTO auth_sessions(token_hash, staff_id, created_at, expires_at) VALUES ($1, $2, now(), now() + interval '1 hour')`,
            [tokenHash(token), staffId],
          );
          return `mada_session=${token}`;
        };
        const th1Row = await insertSession("th1");
        const th2Row = await insertSession("th2");

        // (d) The lookup filter.
        const th1RowSession = await call(server, "GET", "/api/auth/session", th1Row);
        expect(
          {
            "GET /api/auth/session": told(th1RowSession),
            "GET /dashboard": redirect(server, await call(server, "GET", "/dashboard", th1Row)),
          },
          "(d) th1's hand-inserted session row",
        ).toEqual({
          "GET /api/auth/session": { status: 401, body: '{"error":"signed_out"}' },
          "GET /dashboard": { status: 307, "Location path": "/signin" },
        });

        // (f) Controls over HTTP.
        const th2Check = await call(server, "POST", "/api/auth/code/check", null, { identifier: TH2_EMAIL, code: th2Code });
        expect(
          {
            "th2's code": { ...told(th2Check), "mada_session cookies set": sessionCookies(th2Check).length },
            "th2's hand-inserted session row": await sessionStatus(server, th2Row),
          },
          "(f) controls",
        ).toEqual({
          "th2's code": { status: 200, body: '{"ok":true}', "mada_session cookies set": 1 },
          "th2's hand-inserted session row": 200,
        });

        // (c) auth_session_create refuses, as mada_app.
        const th1Sessions = async () =>
          (await db.query(`SELECT count(*)::int AS n FROM auth_sessions WHERE staff_id = 'th1'`))[0].n as number;
        const sessionsBefore = await th1Sessions();
        const created = await pgError(() =>
          runOn(db.url, `SELECT auth_session_create($1, $2)`, [tokenHash(randomBytes(32).toString("base64url")), "th1"]),
        );
        expect(
          { code: created?.code ?? "no error", "th1's auth_sessions rows added": (await th1Sessions()) - sessionsBefore },
          `(c) auth_session_create(h, 'th1') as ${APP_ROLE}: ${created?.message ?? "succeeded"}`,
        ).toEqual({ code: "22023", "th1's auth_sessions rows added": 0 });

        // (e) sign_in_lookup, as mada_app; (f)'s control.
        expect(
          {
            "th1's email": await runOn(db.url, SIGN_IN_LOOKUP, [TH1_EMAIL]),
            "th1's phone": await runOn(db.url, SIGN_IN_LOOKUP, [TH1_PHONE]),
            "th2's email (control)": await runOn(db.url, SIGN_IN_LOOKUP, [TH2_EMAIL]),
          },
          `(e) sign_in_lookup as ${APP_ROLE}`,
        ).toEqual({
          "th1's email": [],
          "th1's phone": [],
          "th2's email (control)": [{ staff_id: "th2", clinic_id: "c2", role: "therapist" }],
        });
      }),
    ONE_SERVER_MS,
  );

  it(
    "O7: another clinic's owner sees only their own clinic's accounts, gets 404 deactivating c1's accounts, adds into their own clinic whatever the body says, and the functions refuse them for c1",
    () =>
      withCleanup(async (defer) => {
        // Done-when "cross-clinic" (D2).
        // On main own2's GET /api/staff answers 404.
        const db = await fixtureDb(defer, "o7");
        const server = await startOn(db, defer);
        const own2 = await sessionFor(db, "own2");
        const own1 = await sessionFor(db, "own1");
        const th1 = await sessionFor(db, "th1");

        const own2List = await listStaff(server, own2);
        expect(
          { status: own2List.status, ids: staffOf(own2List).map((x) => x.id).sort() },
          `own2: GET /api/staff ${JSON.stringify(told(own2List))}`,
        ).toEqual({ status: 200, ids: ["own2", "th2"] });

        const NOT_FOUND = { status: 404, body: { error: "not_found" } };
        const plain = (a: Answer) => ({ status: a.status, body: a.json ?? told(a).body });
        expect(
          {
            "own2: POST /api/staff/th1/deactivate": plain(await deactivate(server, own2, "th1")),
            "own2: POST /api/staff/own1/deactivate": plain(await deactivate(server, own2, "own1")),
            "th1: GET /api/auth/session": await sessionStatus(server, th1),
          },
          "own2 deactivates c1's accounts",
        ).toEqual({
          "own2: POST /api/staff/th1/deactivate": NOT_FOUND,
          "own2: POST /api/staff/own1/deactivate": NOT_FOUND,
          "th1: GET /api/auth/session": 200,
        });

        const added = await addStaff(server, own2, { name: "د. منى", identifier: "mona@clinic.test", clinicId: "c1" });
        expect(added.status, `own2: POST /api/staff with clinicId c1 ${JSON.stringify(told(added))}`).toBe(201);
        const mona = (added.json as { staff: Listed }).staff.id;
        expect(
          {
            "in own1's list": staffOf(await listStaff(server, own1)).some((x) => x.id === mona),
            "in own2's list": staffOf(await listStaff(server, own2)).some((x) => x.id === mona),
          },
          "the added account in each owner's GET /api/staff",
        ).toEqual({ "in own1's list": false, "in own2's list": true });

        // Only now, SQL that names deactivated_at, and the direct calls.
        const th1Active = async () =>
          (await db.query(`SELECT deactivated_at IS NULL AS active FROM memberships WHERE staff_id = 'th1'`)).map((r) => r.active);
        expect(
          {
            "th1's deactivated_at is NULL": await th1Active(),
            "the added account's memberships": await db.query(`SELECT clinic_id FROM memberships WHERE staff_id = $1`, [mona]),
          },
          "the rows, in SQL",
        ).toEqual({ "th1's deactivated_at is NULL": [true], "the added account's memberships": [{ clinic_id: "c2" }] });

        expect(
          {
            "staff_deactivate('c1', 'own2', 'th1')": await outcome(db.url, DEACTIVATE, ["c1", "own2", "th1"]),
            "staff_deactivate('c2', 'own2', 'th1')": await outcome(db.url, DEACTIVATE, ["c2", "own2", "th1"]),
            "staff_add('c1', 'own2', 'u_o7x', …)": await outcome(db.url, ADD, ["c1", "own2", "u_o7x", "اسم", "+966500000701", null]),
            "u_o7x rows (staff, memberships)": [
              (await db.query(`SELECT id FROM staff WHERE id = 'u_o7x'`)).length,
              (await db.query(`SELECT staff_id FROM memberships WHERE staff_id = 'u_o7x'`)).length,
            ],
            "th1's deactivated_at is NULL": await th1Active(),
          },
          `direct calls as ${APP_ROLE}, no clinic context`,
        ).toEqual({
          "staff_deactivate('c1', 'own2', 'th1')": "forbidden",
          "staff_deactivate('c2', 'own2', 'th1')": "not_found",
          "staff_add('c1', 'own2', 'u_o7x', …)": "forbidden",
          "u_o7x rows (staff, memberships)": [0, 0],
          "th1's deactivated_at is NULL": [true],
        });
      }),
    ONE_SERVER_MS,
  );

  it(
    "O8: the functions refuse a therapist actor and a deactivated owner, never deactivate an owner (self included), keep the first deactivation's time, map a taken identifier, and refuse bad arguments; the routes say the same with no-store",
    () =>
      withCleanup(async (defer) => {
        // Done-when "a therapist can't add or deactivate anyone" (D2, D6, D9).
        // On main the first direct call fails 42883: staff_add doesn't exist.
        const db = await fixtureDb(defer, "o8");
        const server = await startOn(db, defer);
        const own1 = await sessionFor(db, "own1");
        const own1b = await sessionFor(db, "own1b");
        // Two sessions for th1b, so "every revoked_at" has rows to compare.
        await sessionFor(db, "th1b");
        await sessionFor(db, "th1b");

        const add = (clinic: string | null, actor: string, id: string, name: string, phone: string | null, email: string | null) =>
          outcome(db.url, ADD, [clinic, actor, id, name, phone, email]);
        const off = (clinic: string, actor: string, id: string) => outcome(db.url, DEACTIVATE, [clinic, actor, id]);
        const rowsFor = async (ids: string[]) => [
          (await db.query(`SELECT id FROM staff WHERE id = ANY($1)`, [ids])).length,
          (await db.query(`SELECT staff_id FROM memberships WHERE staff_id = ANY($1)`, [ids])).length,
        ];

        expect(await add("c1", "th1", "u_o8a", "اسم", "+966500000801", null), "staff_add with actor th1").toBe("forbidden");
        expect(await off("c1", "th1", "th1b"), "staff_deactivate('c1', 'th1', 'th1b')").toBe("forbidden");
        expect(await off("c1", "own1", "own1"), "staff_deactivate('c1', 'own1', 'own1')").toBe("not_therapist");
        expect(await off("c1", "own1", "own1b"), "staff_deactivate('c1', 'own1', 'own1b')").toBe("not_therapist");
        expect(await off("c1", "own1", "nobody"), "staff_deactivate('c1', 'own1', 'nobody')").toBe("not_found");

        // th1b twice: the second call changes nothing.
        expect(await off("c1", "own1", "th1b"), "staff_deactivate('c1', 'own1', 'th1b'), first").toBe("deactivated");
        const th1bTimes = async () => ({
          deactivated_at: (await db.query(`SELECT deactivated_at::text AS t FROM memberships WHERE staff_id = 'th1b'`)).map((r) => r.t),
          revoked_at: (await db.query(`SELECT revoked_at::text AS t FROM auth_sessions WHERE staff_id = 'th1b' ORDER BY id`)).map((r) => r.t),
        });
        const firstTimes = await th1bTimes();
        expect(await off("c1", "own1", "th1b"), "staff_deactivate('c1', 'own1', 'th1b'), second").toBe("already");
        expect(await th1bTimes(), "th1b's deactivated_at and revoked_at after the second call").toEqual(firstTimes);

        expect(await add("c1", "own1", "u_o8b", "اسم", "+966500000102", null), "staff_add with th1's phone").toBe("taken");
        expect(await add("c1", "own1", "u_o8c", "اسم", null, "th1@clinic.test"), "staff_add with th1's email").toBe("taken");
        expect(await rowsFor(["u_o8b", "u_o8c"]), "u_o8b and u_o8c rows (staff, memberships)").toEqual([0, 0]);
        expect(await add("c1", "own1", "u_o8d", "اسم", null, null), "staff_add with phone and email both NULL").toEqual(failsWith("22023"));
        expect(await add("c1", "own1", "u_o8e", "", "+966500000802", null), "staff_add with an empty name").toEqual(failsWith("22023"));
        expect(await add(null, "own1", "u_o8f", "اسم", "+966500000803", null), "staff_add with a NULL clinic").toEqual(failsWith("22023"));

        // A deactivated owner.
        await db.query(`UPDATE memberships SET deactivated_at = now() WHERE staff_id = 'own1b'`);
        expect(await add("c1", "own1b", "u_o8g", "اسم", "+966500000804", null), "staff_add with actor own1b, deactivated").toBe("forbidden");
        expect(await off("c1", "own1b", "th1"), "staff_deactivate('c1', 'own1b', 'th1'), own1b deactivated").toBe("forbidden");
        expect(
          (await db.query(`SELECT deactivated_at IS NULL AS active FROM memberships WHERE staff_id = 'th1'`)).map((r) => r.active),
          "th1's deactivated_at is NULL",
        ).toEqual([true]);
        expect(shape(await call(server, "GET", "/api/auth/session", own1b)), "own1b's minted cookie, own1b deactivated: GET /api/auth/session").toEqual(refusal(401, "signed_out"));

        // The routes, as own1.
        expect(shape(await deactivate(server, own1, "own1")), "own1: POST /api/staff/own1/deactivate").toEqual(
          refusal(409, "not_therapist"),
        );
        await db.query(`UPDATE memberships SET deactivated_at = NULL WHERE staff_id = 'own1b'`);
        expect(shape(await deactivate(server, own1, "own1b")), "own1: POST /api/staff/own1b/deactivate, own1b re-activated").toEqual(
          refusal(409, "not_therapist"),
        );
        expect(shape(await deactivate(server, own1, "nobody")), "own1: POST /api/staff/nobody/deactivate").toEqual(
          refusal(404, "not_found"),
        );
        const OK = { status: 200, body: { ok: true }, "no-store": true };
        expect(shape(await deactivate(server, own1, "th1")), "own1: POST /api/staff/th1/deactivate, first").toEqual(OK);
        const th1At = async () =>
          (await db.query(`SELECT deactivated_at::text AS t FROM memberships WHERE staff_id = 'th1'`)).map((r) => r.t);
        const th1First = await th1At();
        expect(shape(await deactivate(server, own1, "th1")), "own1: POST /api/staff/th1/deactivate, second").toEqual(OK);
        expect(
          { "th1's deactivated_at": await th1At(), "is set": th1First[0] !== null && th1First.length === 1 },
          "th1's deactivated_at after the second request",
        ).toEqual({ "th1's deactivated_at": th1First, "is set": true });
      }),
    ONE_SERVER_MS,
  );

  it(
    "O9: staff_add and staff_deactivate are SECURITY DEFINER and VOLATILE with search_path pinned, schema-qualified bodies with no DELETE or TRUNCATE, the stated arguments and result, and only mada_app (besides the owner) may execute them",
    () =>
      withCleanup(async (defer) => {
        // No server of its own: this reads the catalog of a template copy.
        // On main to_regprocedure('public.staff_add(…)') is NULL.
        const db = await copyOf(await migratedTemplate(), "o9");
        defer(db.drop);
        const functions = [
          {
            name: "staff_add",
            signature: "public.staff_add(text,text,text,text,text,text)",
            arguments: "p_clinic_id text, p_actor_id text, p_staff_id text, p_name text, p_phone text, p_email text",
            tables: ["staff", "memberships"],
          },
          {
            name: "staff_deactivate",
            signature: "public.staff_deactivate(text,text,text)",
            arguments: "p_clinic_id text, p_actor_id text, p_staff_id text",
            tables: ["memberships", "auth_sessions"],
          },
        ];
        for (const f of functions) {
          const [{ oid }] = await db.query(`SELECT to_regprocedure($1)::oid::int AS oid`, [f.signature]);
          expect(oid, `to_regprocedure('${f.signature}')`).not.toBeNull();
        }

        const TABLE_NAMES = ["auth_sessions", "memberships", "staff"];
        const unqualified = new RegExp(`\\b(?:from|join|into|update)\\s+"?(?:${TABLE_NAMES.join("|")})\\b`, "i");

        for (const f of functions) {
          const [fn] = await db.query(
            `SELECT p.prosecdef, p.provolatile, p.proconfig, pg_get_function_result(p.oid) AS result,
                    pg_get_function_identity_arguments(p.oid) AS arguments, p.prosrc,
                    (SELECT count(*)::int FROM pg_proc x
                     WHERE x.pronamespace = 'public'::regnamespace AND x.proname = $2) AS named
             FROM pg_proc p WHERE p.oid = to_regprocedure($1)`,
            [f.signature, f.name],
          );
          const grants = await db.query(
            `SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE COALESCE(r.rolname, a.grantee::text) END AS grantee,
                    a.privilege_type AS privilege
             FROM pg_proc p
             CROSS JOIN LATERAL aclexplode(p.proacl) a
             LEFT JOIN pg_roles r ON r.oid = a.grantee
             WHERE p.oid = to_regprocedure($1) AND a.grantee <> p.proowner
             ORDER BY 1, 2`,
            [f.signature],
          );
          const src = (fn.prosrc as string | null) ?? "";

          expect(
            {
              [`functions in public named ${f.name}`]: fn.named,
              prosecdef: fn.prosecdef,
              provolatile: fn.provolatile,
              proconfig: fn.proconfig,
              pg_get_function_result: fn.result,
              pg_get_function_identity_arguments: fn.arguments,
              ...Object.fromEntries(f.tables.map((t) => [`prosrc contains public.${t}`, src.includes(`public.${t}`)])),
              "prosrc has FROM, JOIN, INTO or UPDATE followed directly by a bare auth_sessions, memberships or staff":
                unqualified.test(src),
              "prosrc matches /\\bdelete\\b/i": /\bdelete\b/i.test(src),
              "prosrc matches /\\btruncate\\b/i": /\btruncate\b/i.test(src),
              "grantees other than the owner": grants,
              "PUBLIC (grantee 0) holds a grant": grants.some((g) => g.grantee === "PUBLIC"),
            },
            `${f.name} prosrc: ${src}`,
          ).toEqual({
            [`functions in public named ${f.name}`]: 1,
            prosecdef: true,
            provolatile: "v",
            proconfig: ["search_path=public, pg_temp"],
            pg_get_function_result: "text",
            pg_get_function_identity_arguments: f.arguments,
            ...Object.fromEntries(f.tables.map((t) => [`prosrc contains public.${t}`, true])),
            "prosrc has FROM, JOIN, INTO or UPDATE followed directly by a bare auth_sessions, memberships or staff": false,
            "prosrc matches /\\bdelete\\b/i": false,
            "prosrc matches /\\btruncate\\b/i": false,
            "grantees other than the owner": [{ grantee: APP_ROLE, privilege: "EXECUTE" }],
            "PUBLIC (grantee 0) holds a grant": false,
          });
        }

        // A role with nothing but USAGE on the schema can't call either.
        // Roles are cluster-wide: this one is dropped with its grant, before
        // the database (cleanups run in reverse).
        const stranger = `mada_test_stranger_${randomBytes(4).toString("hex")}`;
        const adminUrl = testDatabaseUrl();
        await runOn(adminUrl, `CREATE ROLE ${stranger} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
        defer(async () => {
          await runOn(db.ownerUrl, `DROP OWNED BY ${stranger}`);
          await runOn(adminUrl, `DROP ROLE IF EXISTS ${stranger}`);
        });
        await db.query(`GRANT USAGE ON SCHEMA public TO ${stranger}`);
        const strangerUrl = asRole(db.url, stranger);
        const said = (e: PgErr | null) => (e === null ? "succeeded" : `${e.code} ${e.message}`);
        expect(
          {
            staff_add: said(await pgError(() => runOn(strangerUrl, ADD, ["c1", "own1", "u_o9", "اسم", "+966500000901", null]))),
            staff_deactivate: said(await pgError(() => runOn(strangerUrl, DEACTIVATE, ["c1", "own1", "th1"]))),
          },
          "a fresh role with only USAGE on public calls each function",
        ).toEqual({
          staff_add: "42501 permission denied for function staff_add",
          staff_deactivate: "42501 permission denied for function staff_deactivate",
        });
      }),
    ONE_SERVER_MS,
  );

  it(
    "O10: 0008_manage_staff.sql refuses a migrating role that is neither superuser nor BYPASSRLS with P0001 and changes nothing, and under a BYPASSRLS owner it adds a nullable deactivated_at with no default, leaving existing accounts active",
    () =>
      withCleanup(async (defer) => {
        // No server. Under FORCE only a superuser or a BYPASSRLS owner sees
        // past the policies: with a plain owner every add would silently be
        // forbidden. So 0008 must refuse such an owner (a), and with a
        // BYPASSRLS owner apply without deactivating anyone (b) (D1, D13).
        // On main the control in (a) passes, then reading
        // migrations/0008_manage_staff.sql throws ENOENT.
        const before = [
          "0001_init.sql",
          "0002_clinics.sql",
          "0003_rls.sql",
          "0004_staff.sql",
          "0005_login_codes.sql",
          "0006_auth_sessions.sql",
          "0007_session_staff.sql",
        ];
        const manageMigration = "0008_manage_staff.sql";
        const adminUrl = testDatabaseUrl();

        const column = async (db: TestDb) =>
          (
            await db.query(
              `SELECT data_type, is_nullable, column_default FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'memberships' AND column_name = 'deactivated_at'`,
            )
          ).map((r) => ({ type: r.data_type, nullable: r.is_nullable, default: r.column_default }));

        // (a) An owner that loses BYPASSRLS after 0007.
        const a = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(a.url, before), `(a) control: 0001–0007 as ${a.role}`).toEqual(applied(before));
        await runOn(adminUrl, `ALTER ROLE ${a.role} NOBYPASSRLS`);
        const manageSql = readMigration(manageMigration);
        const refused = await pgError(() => applyAs(a.url, manageSql));
        const message = refused?.message ?? "";
        const [lookupFn] = await a.db.query(`SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('public.auth_session_lookup(text)')`);
        expect(
          {
            code: refused?.code ?? null,
            "message matches /superuser/i": /superuser/i.test(message),
            "message matches /BYPASSRLS/i": /BYPASSRLS/i.test(message),
            "message contains the role's name": message.includes(a.role),
            "message contains staff_add": message.includes("staff_add"),
            "message contains staff_deactivate": message.includes("staff_deactivate"),
            "memberships.deactivated_at": await column(a.db),
            "to_regprocedure('public.staff_add(text,text,text,text,text,text)')": (
              await a.db.query(`SELECT to_regprocedure('public.staff_add(text,text,text,text,text,text)')::text AS p`)
            )[0].p,
            "auth_session_lookup's prosrc contains deactivated_at": String(lookupFn?.prosrc ?? "").includes("deactivated_at"),
          },
          `(a) ${manageMigration} as ${a.role}: ${refused === null ? "applied" : message}`,
        ).toEqual({
          code: "P0001",
          "message matches /superuser/i": true,
          "message matches /BYPASSRLS/i": true,
          "message contains the role's name": true,
          "message contains staff_add": true,
          "message contains staff_deactivate": true,
          "memberships.deactivated_at": [],
          "to_regprocedure('public.staff_add(text,text,text,text,text,text)')": null,
          "auth_session_lookup's prosrc contains deactivated_at": false,
        });

        // (b) A BYPASSRLS owner, with an account already in c1.
        const b = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(b.url, before), `(b) 0001–0007 as ${b.role}`).toEqual(applied(before));
        await b.db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ('b1', 'حساب قائم', '+966500001001', NULL, $1)`, [
          CREATED_AT,
        ]);
        await b.db.query(`INSERT INTO memberships(staff_id, clinic_id, role, "createdAt") VALUES ('b1', 'c1', 'therapist', $1)`, [
          CREATED_AT,
        ]);
        expect(await applyEach(b.url, [manageMigration]), `(b) ${manageMigration} as ${b.role}`).toEqual(applied([manageMigration]));
        expect(
          {
            "memberships.deactivated_at": await column(b.db),
            "b1's deactivated_at": (await b.db.query(`SELECT deactivated_at FROM memberships WHERE staff_id = 'b1'`)).map(
              (r) => r.deactivated_at,
            ),
            [`sign_in_lookup('+966500001001') as ${APP_ROLE}`]: await runOn(b.db.url, SIGN_IN_LOOKUP, ["+966500001001"]),
          },
          `(b) after ${manageMigration}`,
        ).toEqual({
          "memberships.deactivated_at": [{ type: "timestamp with time zone", nullable: "YES", default: null }],
          "b1's deactivated_at": [null],
          [`sign_in_lookup('+966500001001') as ${APP_ROLE}`]: [{ staff_id: "b1", clinic_id: "c1", role: "therapist" }],
        });
      }),
    NO_SERVER_MS,
  );

  /* ─── #71: invisible format characters in a name ─────────────────────── */

  // O11 and O12 of #71 (T3 and T4 of the approved spec v2), written before
  // the implementation. The cases come from tests/staff-name-cases.ts, the
  // same table T1, T2 and F16–F18 use, so the API and the founder script are
  // held to one rule. Every name is compared by its code points.
  //
  // What each does on main, where normalizeStaffName only trims and refuses
  // \p{Cc}:
  //  - O11 is red: S1's 201 answer keeps U+202E, and E1 gets 201 instead of
  //    400 invalid_name.
  //  - O12 is green: the K rows are stored as today and the C rows are
  //    refused as today.
  //
  // No SQL here names deactivated_at.

  /** An add made by `addsAs`: its case, the id the answer gave, and the name it must be stored as. */
  type Added = { label: string; id: string | undefined; stored: string };

  /** One add through POST /api/staff, checked as 201 no-store and in SQL, the name by code points. */
  async function addsAs(
    s: ReturnType<typeof steps>,
    server: Server,
    db: Db,
    cookie: string,
    test: string,
    c: StoredCase,
  ): Promise<Added> {
    const identifier = `${test}.${c.label.toLowerCase()}@clinic.test`;
    const a = await addStaff(server, cookie, { name: c.typed, identifier });
    const staff = (a.json as { staff?: Listed } | undefined)?.staff;
    const got = shape(a);
    s.note(
      `${c.label} (${c.why}): POST /api/staff, the name as code points`,
      staff === undefined ? got : { ...got, body: { staff: { ...staff, name: points(staff.name) } } },
      {
        status: 201,
        body: {
          staff: {
            id: expect.stringMatching(/^u[0-9a-f]{12}$/),
            name: points(c.stored),
            phone: null,
            email: identifier,
            role: "therapist",
            active: true,
            createdAt: expect.stringMatching(ISO),
            deactivatedAt: null,
            addedBy: "own1",
            deactivatedBy: null,
          },
        },
        "no-store": true,
      },
    );
    const rows = await db.query(`SELECT name FROM staff WHERE id = $1`, [staff?.id ?? null]);
    s.note(
      `${c.label}: SELECT name FROM staff WHERE id = $1, as code points`,
      rows.map((r) => points(r.name as string)),
      [points(c.stored)],
    );
    return { label: c.label, id: staff?.id, stored: c.stored };
  }

  /** Every added id is in GET /api/staff with its stored name (by code points). */
  async function listedAs(s: ReturnType<typeof steps>, server: Server, cookie: string, added: Added[]) {
    const list = await listStaff(server, cookie);
    s.note("GET /api/staff", { status: list.status, "no-store": noStore(list) }, { status: 200, "no-store": true });
    const items = staffOf(list);
    for (const x of added) {
      const found = items.filter((item) => item.id === x.id);
      s.note(
        `${x.label}: GET /api/staff holds the new id, with the name as code points`,
        found.map((item) => points(item.name)),
        [points(x.stored)],
      );
    }
  }

  /** One refused add through POST /api/staff: 400 invalid_name with no-store, and the staff and memberships rows unchanged (as O2 checks). */
  async function refusedAs(s: ReturnType<typeof steps>, server: Server, db: Db, cookie: string, test: string, c: RefusedCase) {
    const rows = async () => ({
      staff: await tableText(db, "staff"),
      memberships: await db.query(`SELECT * FROM memberships ORDER BY staff_id`),
    });
    const before = await rows();
    const a = await addStaff(server, cookie, { name: c.typed, identifier: `${test}.${c.label.toLowerCase()}@clinic.test` });
    s.note(`${c.label} (${c.why}): POST /api/staff`, shape(a), refusal(400, "invalid_name"));
    s.note(`${c.label}: the staff and memberships rows afterwards`, await rows(), before);
  }

  it(
    "O11: POST /api/staff removes every invisible format character (\\p{Cf}) from the name before trimming, in the answer, the row and the list, and refuses a name made only of them with 400 invalid_name and no row",
    () =>
      withCleanup(async (defer) => {
        // T3 of #71: S1–S7 and E1–E2.
        // On main S1's 201 answer keeps U+202E, and E1 gets 201.
        const db = await fixtureDb(defer, "o11");
        const server = await startOn(db, defer);
        const own1 = await sessionFor(db, "own1");

        const s = steps();
        const added: Added[] = [];
        for (const c of STRIPPED) added.push(await addsAs(s, server, db, own1, "o11", c));
        await listedAs(s, server, own1, added);
        for (const c of FORMAT_ONLY) await refusedAs(s, server, db, own1, "o11", c);
        s.verify();
      }),
    ONE_SERVER_MS,
  );

  it(
    "O12: POST /api/staff keeps marks, tatweel and an inner NBSP, trims Cc at the ends, and still refuses a control character inside with 400 invalid_name and no row",
    () =>
      withCleanup(async (defer) => {
        // T4 of #71: K1–K3 and C1–C3, the controls. Green on main.
        const db = await fixtureDb(defer, "o12");
        const server = await startOn(db, defer);
        const own1 = await sessionFor(db, "own1");

        const s = steps();
        for (const c of KEPT) await addsAs(s, server, db, own1, "o12", c);
        for (const c of CONTROL) await refusedAs(s, server, db, own1, "o12", c);
        s.verify();
      }),
    ONE_SERVER_MS,
  );

  /* ─── #69: reactivating a therapist ──────────────────────────────────── */

  // O13–O21 of #69 (the approved spec v2, with the approval's amendments),
  // written before the implementation, in a separate session. PR 69-0 ships
  // them with no app code and no migration, so each is red on main by design,
  // until 69a merges. O2's fourth 409 changes with them (above).
  //
  // What each does on main, where neither /api/staff/[id]/reactivate,
  // 0010_reactivate_staff.sql nor staff_reactivate exists:
  //  - O13: steps (1) to (5) pass; own1's POST /api/staff/th1/reactivate
  //    answers 404.
  //  - O14: the minted and code-flow sessions, C_old, the deactivation and
  //    the hand-inserted row pass; the reactivate answers 404.
  //  - O15: own1's first POST /api/staff/th1/reactivate answers 404.
  //  - O16: th1's first POST /api/staff/th1b/reactivate answers 404, not 403.
  //  - O17: own2's control, POST /api/staff/th2/reactivate, answers 404.
  //  - O18: the first direct call returns ERR 42883 (no staff_reactivate).
  //  - O19: to_regprocedure('public.staff_reactivate(text,text,text)') is NULL.
  //  - O20: the three POSTs and direct calls (i) and (ii) pass (Q1 = A keeps
  //    today's answer); (iii) returns taken, not taken_deactivated.
  //  - O21: (a)'s 0001–0009 control passes, then reading
  //    migrations/0010_reactivate_staff.sql throws ENOENT.
  //
  // Every HTTP response is asserted before any SQL that names
  // staff_reactivate or taken_deactivated, except in O17, O18 and O20, whose
  // direct calls come first: on main the direct call either is the intended
  // first failure or returns its value (outcome() turns 42883 into a value,
  // and main's staff_add exists and answers taken). Times stay text and are
  // compared in SQL. Every session is minted before any deactivation, except
  // the code-flow sign-ins after a reactivation, which the spec names. "No
  // code sent" is proved by asking for th2's code afterwards and counting
  // once th2's line has appeared. No identifier gets more than two code
  // requests, and every request has a fresh address.

  const TH1_PHONE = "+966500000102";
  const TH1_EMAIL = "th1@clinic.test";
  const TH1B_PHONE = "+966500000103";
  const TH2_EMAIL = "th2@clinic.test";
  /** A 200 `{"ok":true}` with no-store, as shape() gives it. */
  const OK_NO_STORE = { status: 200, body: { ok: true }, "no-store": true };
  /** An answer's status and JSON body (or text). */
  const plain = (a: Answer) => ({ status: a.status, body: a.json ?? told(a).body });
  const DEACTIVATED = { status: 200, body: { ok: true } };
  /** A POST /api/auth/code that was handled. */
  const CODE_ASKED = { status: 200, body: '{"ok":true}' };
  const askCode = async (server: Server, identifier: string) =>
    told(await call(server, "POST", "/api/auth/code", null, { identifier }));
  /** One row of `table` for the staff id, as text. */
  const rowText = async (db: Db, table: "staff" | "memberships", staffId: string) =>
    (
      await db.query(`SELECT t::text AS r FROM ${quoteIdent(table)} t WHERE ${table === "staff" ? "id" : "staff_id"} = $1`, [staffId])
    ).map((r) => r.r as string);
  /** The Cookie header value's token hash. */
  const hashOf = (cookie: string) => tokenHash(cookie.slice("mada_session=".length));

  it(
    "O13: an owner reactivates a deactivated therapist: the same account and history, old sessions stay dead, a new code sign-in works, nothing else changes and no row is lost",
    () =>
      withCleanup(async (defer) => {
        // Done-when "an owner reactivates … and they can sign in again" (D4, D6).
        // On main own1's POST /api/staff/th1/reactivate answers 404.
        const db = await fixtureDb(defer, "o13");
        const server = await startOn(db, defer);
        const own1 = await sessionFor(db, "own1");

        // (1) Sessions, before any deactivation, and a clinical session.
        const K2 = await sessionFor(db, "th1");
        const K1 = await signInByCode(server, TH1_PHONE, TH1_PHONE);
        const made = await call(server, "POST", "/api/sessions", K1, { patientId: "p1" });
        expect(made.status, `th1 (K1): POST /api/sessions ${JSON.stringify(told(made))}`).toBe(201);
        const { id: sessionId, handoutToken } = (made.json as { session: { id: string; handoutToken: string } }).session;

        // (2) Before any deactivation.
        const th1StaffBefore = await rowText(db, "staff", "th1");
        const th1MembershipBefore = await rowText(db, "memberships", "th1");
        const sessionRowBefore = await db.query(`SELECT t::text AS r FROM sessions t WHERE id = $1`, [sessionId]);
        const countsBefore = await rowCounts(db);

        // (3) th1b first, and its membership right after.
        expect(plain(await deactivate(server, own1, "th1b")), "own1: POST /api/staff/th1b/deactivate").toEqual(DEACTIVATED);
        const th1bMembership = await rowText(db, "memberships", "th1b");

        // (4)
        expect(plain(await deactivate(server, own1, "th1")), "own1: POST /api/staff/th1/deactivate").toEqual(DEACTIVATED);

        // (5) No code while deactivated, against th2's control.
        expect(
          { "th1's email": await askCode(server, TH1_EMAIL), "th2's email": await askCode(server, TH2_EMAIL) },
          "(5) POST /api/auth/code for th1's email, then th2's",
        ).toEqual({ "th1's email": CODE_ASKED, "th2's email": CODE_ASKED });
        await codeFor(server, TH2_EMAIL, 1);
        expect(codeLines(server, TH1_EMAIL).length, "(5) th1's email [login-code] lines, once th2's has appeared").toBe(0);

        // (6)
        expect(shape(await reactivate(server, own1, "th1")), "(6) own1: POST /api/staff/th1/reactivate").toEqual(OK_NO_STORE);

        // (7) The old sessions stay dead.
        expect(
          { K1: await sessionStatus(server, K1), K2: await sessionStatus(server, K2) },
          "(7) GET /api/auth/session with K1 (code flow) and K2 (minted)",
        ).toEqual({ K1: 401, K2: 401 });

        // (8) A new code sign-in, and the history.
        const K3 = await signInByCode(server, TH1_PHONE, TH1_PHONE);
        const whoAmI = await call(server, "GET", "/api/auth/session", K3);
        const dashboard = await call(server, "GET", "/dashboard", K3);
        const session = await call(server, "GET", `/api/sessions/${encodeURIComponent(sessionId)}`, K3);
        expect(
          {
            "GET /api/auth/session": plain(whoAmI),
            "GET /dashboard": dashboard.status,
            "GET /api/sessions/<id>": {
              status: session.status,
              id: (session.json as { session?: { id?: unknown } } | undefined)?.session?.id ?? told(session).body,
            },
          },
          "(8) th1's new code-flow session K3",
        ).toEqual({
          "GET /api/auth/session": { status: 200, body: { staffId: "th1", clinicId: "c1", role: "therapist" } },
          "GET /dashboard": 200,
          "GET /api/sessions/<id>": { status: 200, id: sessionId },
        });

        // (9) The owner's list, and the handout.
        const list = await listStaff(server, own1);
        const items = staffOf(list);
        expect(
          {
            status: list.status,
            "no-store": noStore(list),
            th1: items.filter((x) => x.id === "th1"),
            "th1b's active": items.filter((x) => x.id === "th1b").map((x) => x.active),
          },
          `(9) own1: GET /api/staff ${JSON.stringify(told(list))}`,
        ).toEqual({ status: 200, "no-store": true, th1: [listed("th1")], "th1b's active": [false] });
        const handout = await call(server, "GET", `/h/${handoutToken}`, null);
        const line = handoutLine("د. ليلى الحربي");
        expect(
          { status: handout.status, [`contains "${line}"`]: strip(handout.text).includes(line) },
          "(9) GET /h/<token>, no cookie",
        ).toEqual({ status: 200, [`contains "${line}"`]: true });

        // The rows, in SQL.
        const countsAfter = await rowCounts(db);
        expect(
          {
            "th1's staff row": await rowText(db, "staff", "th1"),
            "the clinical session row": await db.query(`SELECT t::text AS r FROM sessions t WHERE id = $1`, [sessionId]),
            "th1's membership row": await rowText(db, "memberships", "th1"),
            "th1b's membership row": await rowText(db, "memberships", "th1b"),
            "count(*) FROM staff": countsAfter.staff,
            "tables with fewer rows than at (2)": Object.keys(countsBefore).filter((t) => (countsAfter[t] ?? 0) < countsBefore[t]),
          },
          "the rows, in SQL",
        ).toEqual({
          "th1's staff row": th1StaffBefore,
          "the clinical session row": sessionRowBefore,
          "th1's membership row": th1MembershipBefore,
          "th1b's membership row": th1bMembership,
          "count(*) FROM staff": countsBefore.staff,
          "tables with fewer rows than at (2)": [],
        });
      }),
    ONE_SERVER_MS,
  );

  it(
    "O14: reactivation revokes every session the account still has, a row made during the deactivation included, at the reactivation time, keeps earlier revocations, retires the unused code, and deletes nothing",
    () =>
      withCleanup(async (defer) => {
        // Done-when "reactivation revokes every session first" (D4, D11).
        // On main own1's POST /api/staff/th1/reactivate answers 404.
        const db = await fixtureDb(defer, "o14");
        const server = await startOn(db, defer);
        const own1 = await sessionFor(db, "own1");

        // (1)
        const K2 = await sessionFor(db, "th1");
        const K1 = await signInByCode(server, TH1_PHONE, TH1_PHONE);

        // (2) C_old, after K1's code check, left unused.
        expect(await askCode(server, TH1_EMAIL), "(2) POST /api/auth/code for th1's email (C_old)").toEqual(CODE_ASKED);
        const cOld = await codeFor(server, TH1_EMAIL, 1);

        // (3)
        expect(plain(await deactivate(server, own1, "th1")), "(3) own1: POST /api/staff/th1/deactivate").toEqual(DEACTIVATED);
        const revokedAt = async (cookie: string) =>
          (await db.query(`SELECT revoked_at::text AS t FROM auth_sessions WHERE token_hash = $1`, [hashOf(cookie)])).map((r) => r.t);
        const k1RevokedAt = await revokedAt(K1);
        const k2RevokedAt = await revokedAt(K2);

        // (4) R: an unrevoked row, as if a sign-in raced the deactivation (O6(d)'s insert).
        const rToken = randomBytes(32).toString("base64url");
        await db.query(
          `INSERT INTO auth_sessions(token_hash, staff_id, created_at, expires_at) VALUES ($1, $2, now(), now() + interval '1 hour')`,
          [tokenHash(rToken), "th1"],
        );
        const R = `mada_session=${rToken}`;

        // (5) Counts, C_old's row, t0, the reactivation, t1.
        const th1Counts = async () => ({
          auth_sessions: (await db.query(`SELECT count(*)::int AS n FROM auth_sessions WHERE staff_id = 'th1'`))[0].n,
          login_codes: (await db.query(`SELECT count(*)::int AS n FROM login_codes WHERE staff_id = 'th1'`))[0].n,
        });
        const countsBefore = await th1Counts();
        const unused = await db.query(`SELECT id::text AS id FROM login_codes WHERE staff_id = 'th1' AND used_at IS NULL`);
        expect(unused.length, "(5) th1's login_codes rows with used_at IS NULL (C_old)").toBe(1);
        const cOldId = unused[0].id as string;
        const t0 = await dbClock(db);
        const answer = await reactivate(server, own1, "th1");
        const t1 = await dbClock(db);
        expect(shape(answer), "(5) own1: POST /api/staff/th1/reactivate").toEqual(OK_NO_STORE);

        // (6) HTTP.
        const checked = await call(server, "POST", "/api/auth/code/check", null, { identifier: TH1_EMAIL, code: cOld });
        expect(
          {
            "R: GET /api/auth/session": told(await call(server, "GET", "/api/auth/session", R)),
            "R: GET /dashboard": redirect(server, await call(server, "GET", "/dashboard", R)),
            "C_old: POST /api/auth/code/check": { ...told(checked), "mada_session cookies set": sessionCookies(checked) },
          },
          "(6) R and C_old after the reactivation",
        ).toEqual({
          "R: GET /api/auth/session": { status: 401, body: '{"error":"signed_out"}' },
          "R: GET /dashboard": { status: 307, "Location path": "/signin" },
          "C_old: POST /api/auth/code/check": { status: 401, body: '{"error":"invalid_code"}', "mada_session cookies set": [] },
        });

        // (7) The SQL snapshot, before any control step. t0 and t1 stay text.
        const [r] = await db.query(
          `SELECT revoked_at >= $1::timestamptz AND revoked_at <= $2::timestamptz AS "in [t0, t1]"
           FROM auth_sessions WHERE token_hash = $3`,
          [t0, t1, tokenHash(rToken)],
        );
        const [c] = await db.query(
          `SELECT used_at >= $1::timestamptz AND used_at <= $2::timestamptz AS "in [t0, t1]"
           FROM login_codes WHERE id = $3::bigint`,
          [t0, t1, cOldId],
        );
        expect(
          {
            "R's revoked_at in [t0, t1]": r?.["in [t0, t1]"] ?? "R's row is gone",
            "K1's revoked_at": await revokedAt(K1),
            "K2's revoked_at": await revokedAt(K2),
            "th1's auth_sessions rows with revoked_at NULL": (
              await db.query(`SELECT count(*)::int AS n FROM auth_sessions WHERE staff_id = 'th1' AND revoked_at IS NULL`)
            )[0].n,
            "C_old's used_at in [t0, t1]": c?.["in [t0, t1]"] ?? "C_old's row is gone",
            "th1's login_codes rows with used_at NULL": (
              await db.query(`SELECT count(*)::int AS n FROM login_codes WHERE staff_id = 'th1' AND used_at IS NULL`)
            )[0].n,
            "th1's row counts": await th1Counts(),
          },
          `(7) the rows, in SQL (t0 ${t0}, t1 ${t1})`,
        ).toEqual({
          "R's revoked_at in [t0, t1]": true,
          "K1's revoked_at": k1RevokedAt,
          "K2's revoked_at": k2RevokedAt,
          "th1's auth_sessions rows with revoked_at NULL": 0,
          "C_old's used_at in [t0, t1]": true,
          "th1's login_codes rows with used_at NULL": 0,
          "th1's row counts": countsBefore,
        });

        // (8) Only then, the control: th1 signs in by email afresh.
        expect(await askCode(server, TH1_EMAIL), "(8) POST /api/auth/code for th1's email, afresh").toEqual(CODE_ASKED);
        const freshCode = await codeFor(server, TH1_EMAIL, 2);
        const fresh = await call(server, "POST", "/api/auth/code/check", null, { identifier: TH1_EMAIL, code: freshCode });
        expect(
          { ...told(fresh), "mada_session cookies set": sessionCookies(fresh).length },
          "(8) POST /api/auth/code/check with th1's fresh code",
        ).toEqual({ status: 200, body: '{"ok":true}', "mada_session cookies set": 1 });
      }),
    ONE_SERVER_MS,
  );

  it(
    "O15: reactivating an active account is 200 and changes nothing: no session revoked, no code retired, the membership row as it was; a second reactivation leaves a fresh sign-in alone",
    () =>
      withCleanup(async (defer) => {
        // Done-when "reactivation revokes every session first" (D5).
        // On main own1's first POST /api/staff/th1/reactivate answers 404.
        const db = await fixtureDb(defer, "o15");
        const server = await startOn(db, defer);
        const own1 = await sessionFor(db, "own1");
        const K = await sessionFor(db, "th1");
        expect(await askCode(server, TH1_EMAIL), "POST /api/auth/code for th1's email (C)").toEqual(CODE_ASKED);
        const C = await codeFor(server, TH1_EMAIL, 1);
        const th1MembershipBefore = await rowText(db, "memberships", "th1");

        // th1 is active: `already`.
        expect(shape(await reactivate(server, own1, "th1")), "own1: POST /api/staff/th1/reactivate, th1 active").toEqual(OK_NO_STORE);
        expect(await sessionStatus(server, K), "K: GET /api/auth/session").toBe(200);
        const checked = await call(server, "POST", "/api/auth/code/check", null, { identifier: TH1_EMAIL, code: C });
        expect(
          { ...told(checked), "mada_session cookies set": sessionCookies(checked).length },
          "C: POST /api/auth/code/check",
        ).toEqual({ status: 200, body: '{"ok":true}', "mada_session cookies set": 1 });

        // th1b: deactivated, reactivated, signed in, reactivated again.
        expect(plain(await deactivate(server, own1, "th1b")), "own1: POST /api/staff/th1b/deactivate").toEqual(DEACTIVATED);
        expect(shape(await reactivate(server, own1, "th1b")), "own1: POST /api/staff/th1b/reactivate, first").toEqual(OK_NO_STORE);
        const th1bMembershipAfterFirst = await rowText(db, "memberships", "th1b");
        const K3 = await signInByCode(server, TH1B_PHONE, TH1B_PHONE);
        expect(shape(await reactivate(server, own1, "th1b")), "own1: POST /api/staff/th1b/reactivate, second").toEqual(OK_NO_STORE);
        expect(await sessionStatus(server, K3), "th1b's K3 after the second reactivation: GET /api/auth/session").toBe(200);

        // The rows, in SQL.
        expect(
          {
            "th1's auth_sessions revoked_at": (
              await db.query(`SELECT revoked_at::text AS t FROM auth_sessions WHERE staff_id = 'th1' ORDER BY id`)
            ).map((x) => x.t),
            "th1's membership row": await rowText(db, "memberships", "th1"),
            "th1b's membership row": await rowText(db, "memberships", "th1b"),
          },
          "the rows, in SQL",
        ).toEqual({
          "th1's auth_sessions revoked_at": [null, null],
          "th1's membership row": th1MembershipBefore,
          "th1b's membership row": th1bMembershipAfterFirst,
        });
      }),
    ONE_SERVER_MS,
  );

  it(
    "O16: a therapist's reactivate (a deactivated peer, self, an owner, another clinic's account, an unknown id) is 403 forbidden, no-store, and changes no row; the peer gets no code",
    () =>
      withCleanup(async (defer) => {
        // Done-when "an owner reactivates" (D3, D7): defence in depth for the
        // route's role check; O18 proves the database's.
        // On main th1's first POST /api/staff/th1b/reactivate answers 404.
        const db = await fixtureDb(defer, "o16");
        const server = await startOn(db, defer);
        const own1 = await sessionFor(db, "own1");
        const th1 = await sessionFor(db, "th1");

        expect(plain(await deactivate(server, own1, "th1b")), "own1: POST /api/staff/th1b/deactivate").toEqual(DEACTIVATED);
        const tables = ["staff", "memberships", "auth_sessions", "login_codes"];
        const rows = async () => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, await tableText(db, t)])));
        const before = await rows();

        for (const id of ["th1b", "th1", "own1", "th2", "nobody"]) {
          expect(shape(await reactivate(server, th1, id)), `th1: POST /api/staff/${id}/reactivate`).toEqual(FORBIDDEN);
        }
        expect(await rows(), "the staff, memberships, auth_sessions and login_codes rows, before any code request").toEqual(before);

        expect(
          { "th1b's phone": await askCode(server, TH1B_PHONE), "th2's email": await askCode(server, TH2_EMAIL) },
          "POST /api/auth/code for th1b's phone, then th2's email",
        ).toEqual({ "th1b's phone": CODE_ASKED, "th2's email": CODE_ASKED });
        await codeFor(server, TH2_EMAIL, 1);
        expect(codeLines(server, TH1B_PHONE).length, "th1b's [login-code] lines, once th2's has appeared").toBe(0);
      }),
    ONE_SERVER_MS,
  );

  it(
    "O17: another clinic's owner gets 404 reactivating c1's account, whatever the body says, and the function refuses them for c1; the account stays deactivated and gets no code",
    () =>
      withCleanup(async (defer) => {
        // Done-when "an owner reactivates a deactivated therapist of their
        // own clinic" (D3).
        // On main own2's control, POST /api/staff/th2/reactivate, answers 404.
        const db = await fixtureDb(defer, "o17");
        const server = await startOn(db, defer);
        const own1 = await sessionFor(db, "own1");
        const own2 = await sessionFor(db, "own2");

        expect(plain(await deactivate(server, own1, "th1")), "own1: POST /api/staff/th1/deactivate").toEqual(DEACTIVATED);
        expect(plain(await deactivate(server, own2, "th2")), "own2: POST /api/staff/th2/deactivate").toEqual(DEACTIVATED);

        expect(shape(await reactivate(server, own2, "th2")), "own2: POST /api/staff/th2/reactivate (the control)").toEqual(OK_NO_STORE);
        expect(
          shape(await reactivate(server, own2, "th1", { clinicId: "c1" })),
          'own2: POST /api/staff/th1/reactivate with body {"clinicId":"c1"}',
        ).toEqual(refusal(404, "not_found"));

        // The direct calls, before th1's code request (an allowed exception
        // to "HTTP before SQL").
        expect(
          {
            "staff_reactivate('c1', 'own2', 'th1')": await outcome(db.url, REACTIVATE, ["c1", "own2", "th1"]),
            "staff_reactivate('c2', 'own2', 'th1')": await outcome(db.url, REACTIVATE, ["c2", "own2", "th1"]),
          },
          `direct calls as ${APP_ROLE}, no clinic context`,
        ).toEqual({
          "staff_reactivate('c1', 'own2', 'th1')": "forbidden",
          "staff_reactivate('c2', 'own2', 'th1')": "not_found",
        });

        // No code for th1, against th2's control (reactivated above).
        expect(
          { "th1's email": await askCode(server, TH1_EMAIL), "th2's email": await askCode(server, TH2_EMAIL) },
          "POST /api/auth/code for th1's email, then th2's",
        ).toEqual({ "th1's email": CODE_ASKED, "th2's email": CODE_ASKED });
        await codeFor(server, TH2_EMAIL, 1);
        expect(
          {
            "th1's [login-code] lines, once th2's has appeared": codeLines(server, TH1_EMAIL).length,
            "th1's deactivated_at is set": (
              await db.query(`SELECT deactivated_at IS NOT NULL AS set FROM memberships WHERE staff_id = 'th1'`)
            ).map((x) => x.set),
          },
          "th1 after own2's attempts",
        ).toEqual({ "th1's [login-code] lines, once th2's has appeared": 0, "th1's deactivated_at is set": [true] });
      }),
    ONE_SERVER_MS,
  );

  it(
    "O18: staff_reactivate refuses a therapist actor and a deactivated owner, never reactivates an owner, answers not_found for an unknown id, and refuses bad arguments; the routes say the same with no-store",
    () =>
      withCleanup(async (defer) => {
        // Done-when "an owner reactivates" (D3).
        // On main the first direct call returns ERR 42883: staff_reactivate
        // doesn't exist.
        const db = await fixtureDb(defer, "o18");
        const server = await startOn(db, defer);
        const own1 = await sessionFor(db, "own1");
        await db.query(`UPDATE memberships SET deactivated_at = now() WHERE staff_id IN ('th1b', 'own1b')`);

        const on = (clinic: string | null, actor: string | null, id: string | null) => outcome(db.url, REACTIVATE, [clinic, actor, id]);
        expect(await on("c1", "th1", "th1b"), "staff_reactivate('c1', 'th1', 'th1b')").toBe("forbidden");
        expect(await on("c1", "own1b", "th1b"), "staff_reactivate('c1', 'own1b', 'th1b'), own1b deactivated").toBe("forbidden");
        expect(await on("c1", "own1", "own1"), "staff_reactivate('c1', 'own1', 'own1')").toBe("not_therapist");
        expect(await on("c1", "own1", "own1b"), "staff_reactivate('c1', 'own1', 'own1b')").toBe("not_therapist");
        expect(await on("c1", "own1", "nobody"), "staff_reactivate('c1', 'own1', 'nobody')").toBe("not_found");
        expect(await on(null, "own1", "th1b"), "staff_reactivate with a NULL clinic").toEqual(failsWith("22023"));
        expect(await on("c1", "", "th1b"), "staff_reactivate with an empty actor").toEqual(failsWith("22023"));
        expect(await on("c1", "own1", null), "staff_reactivate with a NULL staff id").toEqual(failsWith("22023"));
        expect(
          (await db.query(`SELECT staff_id, deactivated_at IS NOT NULL AS set FROM memberships WHERE staff_id IN ('th1b', 'own1b') ORDER BY 1`)),
          "th1b's and own1b's deactivated_at is still set",
        ).toEqual([
          { staff_id: "own1b", set: true },
          { staff_id: "th1b", set: true },
        ]);

        // The routes, as own1.
        expect(shape(await reactivate(server, own1, "own1")), "own1: POST /api/staff/own1/reactivate").toEqual(
          refusal(409, "not_therapist"),
        );
        expect(shape(await reactivate(server, own1, "nobody")), "own1: POST /api/staff/nobody/reactivate").toEqual(
          refusal(404, "not_found"),
        );
      }),
    ONE_SERVER_MS,
  );

  it(
    "O19: staff_reactivate is SECURITY DEFINER and VOLATILE with search_path pinned, a schema-qualified body with no DELETE or TRUNCATE, the stated arguments and result, and only mada_app (besides the owner) may execute it",
    () =>
      withCleanup(async (defer) => {
        // No server of its own: this reads the catalog of a template copy.
        // On main to_regprocedure('public.staff_reactivate(text,text,text)') is NULL.
        const db = await copyOf(await migratedTemplate(), "o19");
        defer(db.drop);
        const signature = "public.staff_reactivate(text,text,text)";
        const [{ oid }] = await db.query(`SELECT to_regprocedure($1)::oid::int AS oid`, [signature]);
        expect(oid, `to_regprocedure('${signature}')`).not.toBeNull();

        const TABLE_NAMES = ["auth_sessions", "login_codes", "memberships", "staff"];
        const unqualified = new RegExp(`\\b(?:from|join|into|update)\\s+"?(?:${TABLE_NAMES.join("|")})\\b`, "i");
        const [fn] = await db.query(
          `SELECT p.prosecdef, p.provolatile, p.proconfig, pg_get_function_result(p.oid) AS result,
                  pg_get_function_identity_arguments(p.oid) AS arguments, p.prosrc,
                  (SELECT count(*)::int FROM pg_proc x
                   WHERE x.pronamespace = 'public'::regnamespace AND x.proname = 'staff_reactivate') AS named
           FROM pg_proc p WHERE p.oid = to_regprocedure($1)`,
          [signature],
        );
        const grants = await db.query(
          `SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE COALESCE(r.rolname, a.grantee::text) END AS grantee,
                  a.privilege_type AS privilege
           FROM pg_proc p
           CROSS JOIN LATERAL aclexplode(p.proacl) a
           LEFT JOIN pg_roles r ON r.oid = a.grantee
           WHERE p.oid = to_regprocedure($1) AND a.grantee <> p.proowner
           ORDER BY 1, 2`,
          [signature],
        );
        const src = (fn.prosrc as string | null) ?? "";
        const tables = ["memberships", "auth_sessions", "login_codes"];
        expect(
          {
            "functions in public named staff_reactivate": fn.named,
            prosecdef: fn.prosecdef,
            provolatile: fn.provolatile,
            proconfig: fn.proconfig,
            pg_get_function_result: fn.result,
            pg_get_function_identity_arguments: fn.arguments,
            ...Object.fromEntries(tables.map((t) => [`prosrc contains public.${t}`, src.includes(`public.${t}`)])),
            "prosrc has FROM, JOIN, INTO or UPDATE followed directly by a bare auth_sessions, login_codes, memberships or staff":
              unqualified.test(src),
            "prosrc matches /\\bdelete\\b/i": /\bdelete\b/i.test(src),
            "prosrc matches /\\btruncate\\b/i": /\btruncate\b/i.test(src),
            "grantees other than the owner": grants,
          },
          `staff_reactivate prosrc: ${src}`,
        ).toEqual({
          "functions in public named staff_reactivate": 1,
          prosecdef: true,
          provolatile: "v",
          proconfig: ["search_path=public, pg_temp"],
          pg_get_function_result: "text",
          pg_get_function_identity_arguments: "p_clinic_id text, p_actor_id text, p_staff_id text",
          ...Object.fromEntries(tables.map((t) => [`prosrc contains public.${t}`, true])),
          "prosrc has FROM, JOIN, INTO or UPDATE followed directly by a bare auth_sessions, login_codes, memberships or staff": false,
          "prosrc matches /\\bdelete\\b/i": false,
          "prosrc matches /\\btruncate\\b/i": false,
          "grantees other than the owner": [{ grantee: APP_ROLE, privilege: "EXECUTE" }],
        });

        // A role with nothing but USAGE on the schema can't call it. Roles
        // are cluster-wide: this one is dropped with its grant, before the
        // database (cleanups run in reverse).
        const stranger = `mada_test_stranger_${randomBytes(4).toString("hex")}`;
        const adminUrl = testDatabaseUrl();
        await runOn(adminUrl, `CREATE ROLE ${stranger} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
        defer(async () => {
          await runOn(db.ownerUrl, `DROP OWNED BY ${stranger}`);
          await runOn(adminUrl, `DROP ROLE IF EXISTS ${stranger}`);
        });
        await db.query(`GRANT USAGE ON SCHEMA public TO ${stranger}`);
        const refused = await pgError(() => runOn(asRole(db.url, stranger), REACTIVATE, ["c1", "own1", "th1b"]));
        expect(
          refused === null ? "succeeded" : `${refused.code} ${refused.message}`,
          "a fresh role with only USAGE on public calls staff_reactivate",
        ).toBe("42501 permission denied for function staff_reactivate");
      }),
    ONE_SERVER_MS,
  );

  it(
    "O20: a deactivated account keeps its phone and email: another clinic's add is 409 identifier_taken with no row; staff_add answers taken_deactivated only when every holder is a deactivated therapist of the caller's clinic; the account's own clinic reactivates it and it signs in there",
    () =>
      withCleanup(async (defer) => {
        // Done-when "it is decided and tested what another clinic gets"
        // (Q1 = A, D1, D8).
        // On main the three POSTs and direct calls (i) and (ii) pass by
        // design (A keeps today's answer); (iii) returns taken.
        const db = await fixtureDb(defer, "o20");
        const server = await startOn(db, defer);
        const own1 = await sessionFor(db, "own1");
        const own2 = await sessionFor(db, "own2");
        const fixtureRows = { th2: await rowText(db, "staff", "th2"), th1b: await rowText(db, "staff", "th1b") };

        expect(plain(await deactivate(server, own2, "th2")), "own2: POST /api/staff/th2/deactivate").toEqual(DEACTIVATED);
        expect(plain(await deactivate(server, own1, "th1b")), "own1: POST /api/staff/th1b/deactivate").toEqual(DEACTIVATED);

        const rows = async () => ({
          staff: await tableText(db, "staff"),
          memberships: await db.query(`SELECT * FROM memberships ORDER BY staff_id`),
        });
        const TAKEN = '{"error":"identifier_taken"}';
        for (const [label, cookie, identifier] of [
          ["own1: POST /api/staff, th2's email (c2, deactivated) as TH2@Clinic.Test", own1, "TH2@Clinic.Test"],
          ["own1: POST /api/staff, th1's phone (active)", own1, TH1_PHONE],
          ["own2: POST /api/staff, th1b's phone (c1, deactivated)", own2, TH1B_PHONE],
        ] as const) {
          const before = await rows();
          const a = await addStaff(server, cookie, { name: "د. سعد", identifier });
          expect({ ...shape(a), "body text": a.text }, label).toEqual({
            ...refusal(409, "identifier_taken"),
            "body text": TAKEN,
          });
          expect(await rows(), `the staff and memberships rows after ${label}`).toEqual(before);
        }

        // Direct calls, as mada_app with no clinic context.
        const add = (clinic: string, actor: string, id: string, phone: string | null, email: string | null) =>
          outcome(db.url, ADD, [clinic, actor, id, "اسم", phone, email]);
        expect(await add("c1", "own1", "u_o20a", null, TH2_EMAIL), "(i) staff_add in c1 with c2's deactivated th2's email").toBe("taken");
        expect(await add("c2", "own2", "u_o20b", TH1B_PHONE, null), "(ii) staff_add in c2 with c1's deactivated th1b's phone").toBe(
          "taken",
        );
        expect(await add("c1", "own1", "u_o20c", TH1B_PHONE, null), "(iii) staff_add in c1 with c1's deactivated th1b's phone").toBe(
          "taken_deactivated",
        );
        expect(
          await add("c1", "own1", "u_o20d", TH1B_PHONE, TH1_EMAIL),
          "(iv) staff_add in c1 with th1b's phone (deactivated) and th1's email (active)",
        ).toBe("taken");
        await db.query(`UPDATE memberships SET deactivated_at = now() WHERE staff_id = 'own1b'`);
        expect(
          await add("c1", "own1", "u_o20e", null, "own1b@clinic.test"),
          "(v) staff_add in c1 with own1b's email, own1b deactivated by hand",
        ).toBe("taken");
        expect(
          [
            (await db.query(`SELECT id FROM staff WHERE starts_with(id, 'u_o20')`)).length,
            (await db.query(`SELECT staff_id FROM memberships WHERE starts_with(staff_id, 'u_o20')`)).length,
          ],
          "u_o20* rows (staff, memberships)",
        ).toEqual([0, 0]);

        // The account's own clinic reactivates it, and it signs in there.
        expect(shape(await reactivate(server, own2, "th2")), "own2: POST /api/staff/th2/reactivate").toEqual(OK_NO_STORE);
        const th2 = await signInByCode(server, TH2_EMAIL, TH2_EMAIL);
        expect(plain(await call(server, "GET", "/api/auth/session", th2)), "th2: GET /api/auth/session").toEqual({
          status: 200,
          body: { staffId: "th2", clinicId: "c2", role: "therapist" },
        });
        expect(
          { th2: await rowText(db, "staff", "th2"), th1b: await rowText(db, "staff", "th1b") },
          "th2's and th1b's staff rows",
        ).toEqual(fixtureRows);
      }),
    ONE_SERVER_MS,
  );

  it(
    "O21: 0010_reactivate_staff.sql refuses a migrating role that is neither superuser nor BYPASSRLS with P0001 and changes nothing, and under a BYPASSRLS owner it applies and leaves a deactivated account deactivated",
    () =>
      withCleanup(async (defer) => {
        // No server. Migration safety (D2), W7's and O10's pattern.
        // On main the control in (a) passes, then reading
        // migrations/0010_reactivate_staff.sql throws ENOENT.
        const before = [
          "0001_init.sql",
          "0002_clinics.sql",
          "0003_rls.sql",
          "0004_staff.sql",
          "0005_login_codes.sql",
          "0006_auth_sessions.sql",
          "0007_session_staff.sql",
          "0008_manage_staff.sql",
          "0009_invoice_amounts.sql",
        ];
        const reactivateMigration = "0010_reactivate_staff.sql";
        const adminUrl = testDatabaseUrl();
        const reactivateExists = async (db: TestDb) =>
          (await db.query(`SELECT to_regprocedure('public.staff_reactivate(text,text,text)') IS NOT NULL AS e`))[0].e;

        // (a) An owner that loses BYPASSRLS after 0009.
        const a = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(a.url, before), `(a) control: 0001–0009 as ${a.role}`).toEqual(applied(before));
        await runOn(adminUrl, `ALTER ROLE ${a.role} NOBYPASSRLS`);
        const reactivateSql = readMigration(reactivateMigration);
        const refused = await pgError(() => applyAs(a.url, reactivateSql));
        const message = refused?.message ?? "";
        const [addFn] = await a.db.query(
          `SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('public.staff_add(text,text,text,text,text,text)')`,
        );
        expect(
          {
            code: refused?.code ?? null,
            "message matches /superuser/i": /superuser/i.test(message),
            "message matches /BYPASSRLS/i": /BYPASSRLS/i.test(message),
            "message contains the role's name": message.includes(a.role),
            "message contains staff_reactivate": message.includes("staff_reactivate"),
            "message contains staff_add": message.includes("staff_add"),
            "staff_reactivate exists": await reactivateExists(a.db),
            "staff_add's prosrc contains taken_deactivated": String(addFn?.prosrc ?? "").includes("taken_deactivated"),
          },
          `(a) ${reactivateMigration} as ${a.role}: ${refused === null ? "applied" : message}`,
        ).toEqual({
          code: "P0001",
          "message matches /superuser/i": true,
          "message matches /BYPASSRLS/i": true,
          "message contains the role's name": true,
          "message contains staff_reactivate": true,
          "message contains staff_add": true,
          "staff_reactivate exists": false,
          "staff_add's prosrc contains taken_deactivated": false,
        });

        // (b) A BYPASSRLS owner, with a deactivated therapist already in c1.
        const b = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(b.url, before), `(b) 0001–0009 as ${b.role}`).toEqual(applied(before));
        await b.db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ('b1', 'حساب قائم', '+966500001001', NULL, $1)`, [
          CREATED_AT,
        ]);
        await b.db.query(
          `INSERT INTO memberships(staff_id, clinic_id, role, "createdAt", deactivated_at) VALUES ('b1', 'c1', 'therapist', $1, now())`,
          [CREATED_AT],
        );
        expect(await applyEach(b.url, [reactivateMigration]), `(b) ${reactivateMigration} as ${b.role}`).toEqual(
          applied([reactivateMigration]),
        );
        expect(
          {
            "b1's deactivated_at is set": (
              await b.db.query(`SELECT deactivated_at IS NOT NULL AS set FROM memberships WHERE staff_id = 'b1'`)
            ).map((r) => r.set),
            "staff_reactivate exists": await reactivateExists(b.db),
          },
          `(b) after ${reactivateMigration}`,
        ).toEqual({
          "b1's deactivated_at is set": [true],
          "staff_reactivate exists": true,
        });
      }),
    NO_SERVER_MS,
  );

  /* ─── #70: who added and who deactivated an account ──────────────────── */

  // O22–O28 of #70 (the approved spec v2, with the approval's amendments),
  // written before the implementation, in a separate session. PR 70-0 ships
  // them with no app code and no migration, so each is red on main by design,
  // until 70a merges. The API shape changes with them: `Listed`, `listed()`,
  // O1's N and E, O5's th1 and `addsAs` gain `addedBy` and `deactivatedBy`.
  //
  // What each new or edited test does on main, where neither
  // 0011_staff_events.sql nor staff_events exists and GET /api/staff has no
  // addedBy or deactivatedBy:
  //  - O1: own1's first 201 (N) has no addedBy or deactivatedBy key.
  //  - O5: the deactivation passes; th1's list item has no deactivatedBy.
  //  - O11, O12: the first add's 201 has no new keys (O12 was green on main
  //    and turns red here).
  //  - O13: steps (1) to (8) pass; (9)'s th1 differs from listed("th1"),
  //    which now carries addedBy and deactivatedBy.
  //  - O22: the refusals pass; (3)'s 201 has no addedBy or deactivatedBy key.
  //  - O23: the refusals and the deactivations pass; (6)'s list items have no
  //    new keys.
  //  - O24: (1) to (3) pass; (4)'s list item has no new keys.
  //  - O25, O26: to_regclass('public.staff_events') is NULL.
  //  - O27: all three old bodies are found in 0008 and 0010; staff_add's
  //    prosrc holds its two new lines 0 times.
  //  - O28: (a)'s 0001–0010 control passes, then reading
  //    migrations/0011_staff_events.sql throws ENOENT.
  //
  // In O22–O24 every HTTP answer is asserted before any SQL that names
  // staff_events; O25–O28 are SQL-first by design. Times stay text and are
  // compared in SQL. No test here asks for a login code.

  /** Every staff_events row, as admin, in id order. */
  const eventsOf = (db: Db) => db.query(`SELECT clinic_id, staff_id, kind, actor_id FROM staff_events ORDER BY id`);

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

  /** The two lines 0011 adds to each function, trimmed. */
  const ADDED_LINES: Record<"staff_add" | "staff_deactivate" | "staff_reactivate", [string, string]> = {
    staff_add: [
      "INSERT INTO public.staff_events(clinic_id, staff_id, kind, actor_id, at)",
      "VALUES (p_clinic_id, p_staff_id, 'added', p_actor_id, v_at::timestamptz);",
    ],
    staff_deactivate: [
      "INSERT INTO public.staff_events(clinic_id, staff_id, kind, actor_id, at)",
      "VALUES (p_clinic_id, p_staff_id, 'deactivated', p_actor_id, v_now);",
    ],
    staff_reactivate: [
      "INSERT INTO public.staff_events(clinic_id, staff_id, kind, actor_id, at)",
      "VALUES (p_clinic_id, p_staff_id, 'reactivated', p_actor_id, v_now);",
    ],
  };

  it(
    "O22: an add records the owner who made it, never an actor from the body; refusals record nothing; the 201 and the list carry addedBy, and the event's time is the account's createdAt",
    () =>
      withCleanup(async (defer) => {
        // Done-when "each add stores the acting owner's id" (D3, D6).
        // On main the refusals pass; (3)'s 201 has no addedBy or
        // deactivatedBy key.
        const db = await fixtureDb(defer, "o22");
        const server = await startOn(db, defer);

        // (1)
        const own1 = await sessionFor(db, "own1");
        const own1b = await sessionFor(db, "own1b");
        const th1 = await sessionFor(db, "th1");

        // (2) Refusals.
        expect(shape(await addStaff(server, own1, "x")), '(2) own1: POST /api/staff "x"').toEqual(refusal(400, "invalid_json"));
        expect(
          shape(await addStaff(server, own1, { name: "   ", identifier: "+966500002201" })),
          '(2) own1: POST /api/staff, name "   "',
        ).toEqual(refusal(400, "invalid_name"));
        expect(
          shape(await addStaff(server, own1, { name: "د. سعد", identifier: TH1_PHONE })),
          "(2) own1: POST /api/staff, th1's phone",
        ).toEqual(refusal(409, "identifier_taken"));
        expect(
          shape(await addStaff(server, th1, { name: "د. نوال", identifier: "+966500002203" })),
          "(2) th1: POST /api/staff with a valid body",
        ).toEqual(FORBIDDEN);

        // (3) own1 adds N; the body names other actors, ids and a clinic.
        const first = await addStaff(server, own1, {
          name: "د. نورة السبيعي",
          identifier: "+966500002202",
          actorId: "own1b",
          addedBy: "own1b",
          staffId: "own1b",
          clinicId: "c2",
        });
        expect(shape(first), "(3) own1: POST /api/staff (N), with actorId, addedBy, staffId and clinicId in the body").toEqual({
          status: 201,
          body: {
            staff: {
              id: expect.stringMatching(/^u[0-9a-f]{12}$/),
              name: "د. نورة السبيعي",
              phone: "+966500002202",
              email: null,
              role: "therapist",
              active: true,
              createdAt: expect.stringMatching(ISO),
              deactivatedAt: null,
              addedBy: "own1",
              deactivatedBy: null,
            },
          },
          "no-store": true,
        });
        const N = (first.json as { staff: Listed }).staff;

        // (4) own1b adds E; the body names own1.
        const second = await addStaff(server, own1b, { name: "د. هدى القحطاني", identifier: "huda.q@clinic.test", addedBy: "own1" });
        expect(shape(second), "(4) own1b: POST /api/staff (E), with addedBy own1 in the body").toEqual({
          status: 201,
          body: {
            staff: {
              id: expect.stringMatching(/^u[0-9a-f]{12}$/),
              name: "د. هدى القحطاني",
              phone: null,
              email: "huda.q@clinic.test",
              role: "therapist",
              active: true,
              createdAt: expect.stringMatching(ISO),
              deactivatedAt: null,
              addedBy: "own1b",
              deactivatedBy: null,
            },
          },
          "no-store": true,
        });
        const E = (second.json as { staff: Listed }).staff;

        // (5) The list, keyed by id.
        const list = await listStaff(server, own1);
        expect(
          {
            status: list.status,
            "no-store": noStore(list),
            "by id": Object.fromEntries(staffOf(list).map((x) => [x.id, x])),
          },
          `(5) own1: GET /api/staff ${JSON.stringify(told(list))}`,
        ).toEqual({
          status: 200,
          "no-store": true,
          "by id": {
            own1: listed("own1"),
            own1b: listed("own1b"),
            th1: listed("th1"),
            th1b: listed("th1b"),
            [N.id]: N,
            [E.id]: E,
          },
        });

        // (6) Only now, SQL that names staff_events.
        expect(
          {
            events: await eventsOf(db),
            "at = createdAt": await db.query(
              `SELECT e.staff_id, e.at = m."createdAt"::timestamptz AS same
               FROM staff_events e JOIN memberships m ON m.staff_id = e.staff_id AND m.clinic_id = e.clinic_id
               ORDER BY e.id`,
            ),
          },
          "(6) the events, in SQL",
        ).toEqual({
          events: [
            { clinic_id: "c1", staff_id: N.id, kind: "added", actor_id: "own1" },
            { clinic_id: "c1", staff_id: E.id, kind: "added", actor_id: "own1b" },
          ],
          "at = createdAt": [
            { staff_id: N.id, same: true },
            { staff_id: E.id, same: true },
          ],
        });
      }),
    ONE_SERVER_MS,
  );

  it(
    "O23: a deactivation records the owner who made it at exactly deactivated_at, never an actor from the body; refusals and an `already` record nothing; the list carries deactivatedBy",
    () =>
      withCleanup(async (defer) => {
        // Done-when "each deactivation stores the acting owner's id next to
        // deactivated_at" (D3, D6).
        // On main the refusals and the deactivations pass; (6)'s list items
        // have no new keys.
        const db = await fixtureDb(defer, "o23");
        const server = await startOn(db, defer);

        // (1)
        const own1 = await sessionFor(db, "own1");
        const own1b = await sessionFor(db, "own1b");
        const th1 = await sessionFor(db, "th1");

        // (2) Refusals.
        expect(shape(await deactivate(server, own1, "own1b")), "(2) own1: POST /api/staff/own1b/deactivate").toEqual(
          refusal(409, "not_therapist"),
        );
        expect(shape(await deactivate(server, own1, "th2")), "(2) own1: POST /api/staff/th2/deactivate").toEqual(
          refusal(404, "not_found"),
        );
        expect(shape(await deactivate(server, th1, "th1b")), "(2) th1: POST /api/staff/th1b/deactivate").toEqual(FORBIDDEN);

        // (3) own1 deactivates th1, with a body naming own1b.
        const t0 = await dbClock(db);
        const off = await call(server, "POST", "/api/staff/th1/deactivate", own1, { actorId: "own1b" });
        const t1 = await dbClock(db);
        expect(plain(off), '(3) own1: POST /api/staff/th1/deactivate with body {"actorId":"own1b"}').toEqual(DEACTIVATED);

        // (4), (5)
        expect(plain(await deactivate(server, own1b, "th1b")), "(4) own1b: POST /api/staff/th1b/deactivate").toEqual(DEACTIVATED);
        expect(plain(await deactivate(server, own1, "th1")), "(5) own1: POST /api/staff/th1/deactivate again").toEqual(DEACTIVATED);

        // (6) deactivated_at in the API's format, then the list.
        const at = Object.fromEntries(
          (
            await db.query(
              `SELECT staff_id, to_char(deactivated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at
               FROM memberships WHERE staff_id IN ('th1', 'th1b')`,
            )
          ).map((r) => [r.staff_id as string, r.at as string | null]),
        );
        const list = await listStaff(server, own1);
        const items = staffOf(list);
        expect(
          { status: list.status, th1: items.find((x) => x.id === "th1"), th1b: items.find((x) => x.id === "th1b") },
          `(6) own1: GET /api/staff ${JSON.stringify(told(list))}`,
        ).toEqual({
          status: 200,
          th1: { ...listed("th1"), active: false, deactivatedAt: at.th1 ?? "th1's membership is gone", deactivatedBy: "own1" },
          th1b: { ...listed("th1b"), active: false, deactivatedAt: at.th1b ?? "th1b's membership is gone", deactivatedBy: "own1b" },
        });

        // (7) Only now, SQL that names staff_events. t0 and t1 stay text.
        expect(
          {
            events: await eventsOf(db),
            "at = deactivated_at": await db.query(
              `SELECT e.staff_id, e.at = m.deactivated_at AS same
               FROM staff_events e JOIN memberships m ON m.staff_id = e.staff_id AND m.clinic_id = e.clinic_id
               ORDER BY e.id`,
            ),
            "th1's at in [t0, t1]": (
              await db.query(
                `SELECT at BETWEEN $1::timestamptz AND $2::timestamptz AS inside FROM staff_events WHERE staff_id = 'th1' ORDER BY id`,
                [t0, t1],
              )
            ).map((r) => r.inside),
          },
          `(7) the events, in SQL (t0 ${t0}, t1 ${t1})`,
        ).toEqual({
          events: [
            { clinic_id: "c1", staff_id: "th1", kind: "deactivated", actor_id: "own1" },
            { clinic_id: "c1", staff_id: "th1b", kind: "deactivated", actor_id: "own1b" },
          ],
          "at = deactivated_at": [
            { staff_id: "th1", same: true },
            { staff_id: "th1b", same: true },
          ],
          "th1's at in [t0, t1]": [true],
        });
      }),
    ONE_SERVER_MS,
  );

  it(
    "O24: a deactivate–reactivate cycle keeps every event, and the list shows only the current deactivation's owner: none while active, none for a deactivation made by hand",
    () =>
      withCleanup(async (defer) => {
        // Done-when "each deactivation stores the acting owner's id" and "the
        // owner sees it on /staff" (D1, D6).
        // On main (1) to (3) pass; (4)'s list item has no new keys.
        const db = await fixtureDb(defer, "o24");
        const server = await startOn(db, defer);
        const own1 = await sessionFor(db, "own1");
        const own1b = await sessionFor(db, "own1b");

        /** One call between two clock readings: its answer and its window. */
        const windowed = async (run: () => Promise<Answer>) => {
          const lo = await dbClock(db);
          const answer = await run();
          const hi = await dbClock(db);
          return { answer: plain(answer), window: [lo, hi] as const };
        };
        const th1Of = async () => {
          const list = await listStaff(server, own1);
          return { status: list.status, th1: staffOf(list).find((x) => x.id === "th1") };
        };

        // (1)–(3)
        const a = await windowed(() => deactivate(server, own1, "th1"));
        expect(a.answer, "(1) own1: POST /api/staff/th1/deactivate").toEqual(DEACTIVATED);
        const b = await windowed(() => reactivate(server, own1b, "th1"));
        expect(b.answer, "(2) own1b: POST /api/staff/th1/reactivate").toEqual(DEACTIVATED);
        expect(plain(await reactivate(server, own1b, "th1")), "(3) own1b: POST /api/staff/th1/reactivate again (already)").toEqual(
          DEACTIVATED,
        );

        // (4) Active: no stale actor.
        expect(await th1Of(), "(4) own1: GET /api/staff, th1").toEqual({ status: 200, th1: listed("th1") });

        // (5), (6)
        const c = await windowed(() => deactivate(server, own1b, "th1"));
        expect(c.answer, "(5) own1b: POST /api/staff/th1/deactivate").toEqual(DEACTIVATED);
        const sixth = await th1Of();
        expect(
          { status: sixth.status, active: sixth.th1?.active, deactivatedBy: sixth.th1?.deactivatedBy },
          "(6) own1: GET /api/staff, th1's active and deactivatedBy",
        ).toEqual({ status: 200, active: false, deactivatedBy: "own1b" });

        // (7) own1 reactivates; then a deactivation made by hand.
        const d = await windowed(() => reactivate(server, own1, "th1"));
        expect(d.answer, "(7) own1: POST /api/staff/th1/reactivate").toEqual(DEACTIVATED);
        await db.query(`UPDATE memberships SET deactivated_at = now() WHERE staff_id = 'th1'`);

        // (8)
        const eighth = await th1Of();
        expect(
          {
            status: eighth.status,
            active: eighth.th1?.active,
            deactivatedBy: eighth.th1?.deactivatedBy,
            addedBy: eighth.th1?.addedBy,
          },
          "(8) own1: GET /api/staff after a deactivation made by hand, th1's active, deactivatedBy and addedBy",
        ).toEqual({ status: 200, active: false, deactivatedBy: null, addedBy: null });

        // (9) Only now, SQL that names staff_events: the kinds and actors
        // first, then the windows, then the total.
        expect(
          await db.query(`SELECT kind, actor_id FROM staff_events WHERE staff_id = 'th1' ORDER BY id`),
          "(9) th1's events in id order",
        ).toEqual([
          { kind: "deactivated", actor_id: "own1" },
          { kind: "reactivated", actor_id: "own1b" },
          { kind: "deactivated", actor_id: "own1b" },
          { kind: "reactivated", actor_id: "own1" },
        ]);
        const windows = { ta: a.window, tb: b.window, tc: c.window, td: d.window };
        const inside: Record<string, unknown> = {};
        let offset = 0;
        for (const [label, [lo, hi]] of Object.entries(windows)) {
          const [row] = await db.query(
            `SELECT at BETWEEN $1::timestamptz AND $2::timestamptz AS inside
             FROM staff_events WHERE staff_id = 'th1' ORDER BY id OFFSET $3 LIMIT 1`,
            [lo, hi, offset++],
          );
          inside[`event ${offset} at in ${label} [${lo}, ${hi}]`] = row?.inside ?? "no such event";
        }
        expect(inside, "(9) each event's at in its own window").toEqual(
          Object.fromEntries(Object.keys(inside).map((k) => [k, true])),
        );
        expect(
          (await db.query(`SELECT count(*)::int AS n FROM staff_events`))[0].n,
          "(9) count(*) FROM staff_events: none for (3) or for the change made by hand",
        ).toBe(4);
      }),
    ONE_SERVER_MS,
  );

  it(
    "O25: only a successful call by an active owner of the clinic writes an event: every refusal, taken, taken_deactivated, 22023 and already writes none",
    () =>
      withCleanup(async (defer) => {
        // Done-when "written inside the functions, from the checked actor"
        // (D3). Direct calls as mada_app with no clinic context.
        // On main to_regclass('public.staff_events') is NULL.
        const db = await fixtureDb(defer, "o25");

        // (0)
        expect(
          (await db.query(`SELECT to_regclass('public.staff_events')::text AS t`))[0].t,
          "(0) to_regclass('public.staff_events')",
        ).not.toBeNull();
        await db.query(`UPDATE memberships SET deactivated_at = now() WHERE staff_id IN ('own1b', 'th1b')`);

        const add = (clinic: string, actor: string, id: string, name: string | null, phone: string | null) =>
          outcome(db.url, ADD, [clinic, actor, id, name, phone, null]);
        const off = (clinic: string, actor: string, id: string) => outcome(db.url, DEACTIVATE, [clinic, actor, id]);
        const on = (clinic: string, actor: string, id: string) => outcome(db.url, REACTIVATE, [clinic, actor, id]);

        // (1)
        expect(
          {
            "staff_add, actor th1": await add("c1", "th1", "u_o25a", "اسم", "+966500002511"),
            "staff_add, own2 for c1": await add("c1", "own2", "u_o25b", "اسم", "+966500002512"),
            "staff_add, own1b (deactivated)": await add("c1", "own1b", "u_o25c", "اسم", "+966500002513"),
            "staff_add, own1 with th1's phone": await add("c1", "own1", "u_o25d", "اسم", TH1_PHONE),
            "staff_add, own1 with th1b's phone": await add("c1", "own1", "u_o25e", "اسم", TH1B_PHONE),
            "staff_add, a NULL name": await add("c1", "own1", "u_o25f", null, "+966500002514"),
          },
          `(1) staff_add as ${APP_ROLE}, no clinic context`,
        ).toEqual({
          "staff_add, actor th1": "forbidden",
          "staff_add, own2 for c1": "forbidden",
          "staff_add, own1b (deactivated)": "forbidden",
          "staff_add, own1 with th1's phone": "taken",
          "staff_add, own1 with th1b's phone": "taken_deactivated",
          "staff_add, a NULL name": failsWith("22023"),
        });

        // (2)
        expect(
          {
            "staff_deactivate('c1', 'th1', 'th1b')": await off("c1", "th1", "th1b"),
            "staff_deactivate('c1', 'own2', 'th1')": await off("c1", "own2", "th1"),
            "staff_deactivate('c1', 'own1', 'th2')": await off("c1", "own1", "th2"),
            "staff_deactivate('c1', 'own1', 'own1b')": await off("c1", "own1", "own1b"),
            "staff_deactivate('c1', 'own1', 'th1b')": await off("c1", "own1", "th1b"),
          },
          `(2) staff_deactivate as ${APP_ROLE}, no clinic context`,
        ).toEqual({
          "staff_deactivate('c1', 'th1', 'th1b')": "forbidden",
          "staff_deactivate('c1', 'own2', 'th1')": "forbidden",
          "staff_deactivate('c1', 'own1', 'th2')": "not_found",
          "staff_deactivate('c1', 'own1', 'own1b')": "not_therapist",
          "staff_deactivate('c1', 'own1', 'th1b')": "already",
        });

        // (3)
        expect(
          {
            "staff_reactivate('c1', 'th1', 'th1b')": await on("c1", "th1", "th1b"),
            "staff_reactivate('c1', 'own1b', 'th1b')": await on("c1", "own1b", "th1b"),
            "staff_reactivate('c1', 'own1', 'th2')": await on("c1", "own1", "th2"),
            "staff_reactivate('c1', 'own1', 'own1')": await on("c1", "own1", "own1"),
            "staff_reactivate('c1', 'own1', 'th1')": await on("c1", "own1", "th1"),
          },
          `(3) staff_reactivate as ${APP_ROLE}, no clinic context`,
        ).toEqual({
          "staff_reactivate('c1', 'th1', 'th1b')": "forbidden",
          "staff_reactivate('c1', 'own1b', 'th1b')": "forbidden",
          "staff_reactivate('c1', 'own1', 'th2')": "not_found",
          "staff_reactivate('c1', 'own1', 'own1')": "not_therapist",
          "staff_reactivate('c1', 'own1', 'th1')": "already",
        });

        // (4)
        expect(await tableText(db, "staff_events"), "(4) staff_events after (1)–(3)").toEqual([]);

        // (5) The successes.
        expect(
          [
            await add("c1", "own1", "u_o25", "اسم", "+966500002501"),
            await off("c1", "own1", "u_o25"),
            await on("c1", "own1", "u_o25"),
            await off("c2", "own2", "th2"),
          ],
          "(5) staff_add, staff_deactivate and staff_reactivate of u_o25 as own1, then staff_deactivate('c2', 'own2', 'th2')",
        ).toEqual(["added", "deactivated", "reactivated", "deactivated"]);
        expect(await eventsOf(db), "(5) the events").toEqual([
          { clinic_id: "c1", staff_id: "u_o25", kind: "added", actor_id: "own1" },
          { clinic_id: "c1", staff_id: "u_o25", kind: "deactivated", actor_id: "own1" },
          { clinic_id: "c1", staff_id: "u_o25", kind: "reactivated", actor_id: "own1" },
          { clinic_id: "c2", staff_id: "th2", kind: "deactivated", actor_id: "own2" },
        ]);
      }),
    ONE_SERVER_MS,
  );

  it(
    "O26: mada_app reads only its clinic's events and can't insert, update, delete or truncate them; the table refuses an unknown kind, an actor or account outside the clinic, and a NULL actor",
    () =>
      withCleanup(async (defer) => {
        // Done-when "the owner sees it" and "migration safety" (D2, D4).
        // On main to_regclass('public.staff_events') is NULL.
        const db = await fixtureDb(defer, "o26");

        // (a)
        expect(
          (await db.query(`SELECT to_regclass('public.staff_events')::text AS t`))[0].t,
          "(a) to_regclass('public.staff_events')",
        ).not.toBeNull();
        await db.query(
          `INSERT INTO staff_events(clinic_id, staff_id, kind, actor_id, at)
           VALUES ('c1', 'th1', 'deactivated', 'own1', now()), ('c1', 'th1b', 'added', 'own1b', now()),
                  ('c2', 'th2', 'deactivated', 'own2', now())`,
        );

        /** One statement as mada_app, in a transaction with app.clinic_id set (or not). */
        const asApp = async (clinic: string | null, sql: string): Promise<Row[]> => {
          const client = new pg.Client({ connectionString: db.url });
          await client.connect();
          try {
            await client.query("BEGIN");
            if (clinic !== null) await client.query(`SELECT set_config('app.clinic_id', $1, true)`, [clinic]);
            const rows = (await client.query(sql)).rows as Row[];
            await client.query("COMMIT");
            return rows;
          } catch (e) {
            await client.query("ROLLBACK").catch(() => {});
            throw e;
          } finally {
            await client.end();
          }
        };
        const SELECT_EVENTS = `SELECT staff_id, kind, actor_id FROM staff_events ORDER BY id`;

        // (b)
        expect(
          { c1: await asApp("c1", SELECT_EVENTS), c2: await asApp("c2", SELECT_EVENTS), "no context": await asApp(null, SELECT_EVENTS) },
          `(b) ${APP_ROLE} selects staff_events`,
        ).toEqual({
          c1: [
            { staff_id: "th1", kind: "deactivated", actor_id: "own1" },
            { staff_id: "th1b", kind: "added", actor_id: "own1b" },
          ],
          c2: [{ staff_id: "th2", kind: "deactivated", actor_id: "own2" }],
          "no context": [],
        });

        // (c)
        const before = await tableText(db, "staff_events");
        const codeOf = async (sql: string) => (await pgError(() => asApp("c1", sql)))?.code ?? "succeeded";
        expect(
          {
            INSERT: await codeOf(
              `INSERT INTO staff_events(clinic_id, staff_id, kind, actor_id, at) VALUES ('c1', 'th1', 'added', 'own1', now())`,
            ),
            UPDATE: await codeOf(`UPDATE staff_events SET actor_id = 'own1b'`),
            DELETE: await codeOf(`DELETE FROM staff_events`),
            TRUNCATE: await codeOf(`TRUNCATE staff_events`),
            staff_events: await tableText(db, "staff_events"),
          },
          `(c) ${APP_ROLE} in c1 writes to staff_events`,
        ).toEqual({ INSERT: "42501", UPDATE: "42501", DELETE: "42501", TRUNCATE: "42501", staff_events: before });

        // (d) As admin.
        const refused = async (clinic: string, staff: string, kind: string, actor: string | null) => {
          const err = await pgError(() =>
            db.query(`INSERT INTO staff_events(clinic_id, staff_id, kind, actor_id, at) VALUES ($1, $2, $3, $4, now())`, [
              clinic,
              staff,
              kind,
              actor,
            ]),
          );
          return err === null ? "inserted" : { code: err.code, constraint: err.constraint ?? null };
        };
        expect(
          {
            "kind 'renamed'": await refused("c1", "th1", "renamed", "own1"),
            "actor own2 in c1": await refused("c1", "th1", "added", "own2"),
            "staff th2 in c1": await refused("c1", "th2", "added", "own1"),
            "a NULL actor": await refused("c1", "th1", "added", null),
          },
          "(d) admin inserts bad rows",
        ).toEqual({
          "kind 'renamed'": { code: "23514", constraint: "staff_events_kind_check" },
          "actor own2 in c1": { code: "23503", constraint: "staff_events_actor_fkey" },
          "staff th2 in c1": { code: "23503", constraint: "staff_events_membership_fkey" },
          "a NULL actor": { code: "23502", constraint: null },
        });

        // (e) On this copy only: every policy replaced by an open one, so
        // (b)'s c1 select can fail.
        for (const { policyname } of await db.query(
          `SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'staff_events'`,
        )) {
          await db.query(`DROP POLICY ${quoteIdent(policyname as string)} ON staff_events`);
        }
        await db.query(`CREATE POLICY o26_open ON staff_events FOR ALL USING (true)`);
        expect(await asApp("c1", SELECT_EVENTS), "(e) c1's select with every policy replaced by o26_open").toEqual([
          { staff_id: "th1", kind: "deactivated", actor_id: "own1" },
          { staff_id: "th1b", kind: "added", actor_id: "own1b" },
          { staff_id: "th2", kind: "deactivated", actor_id: "own2" },
        ]);
      }),
    ONE_SERVER_MS,
  );

  it(
    "O27: 0011's staff_add, staff_deactivate and staff_reactivate are the previous bodies line for line, plus only their two ADDED_LINES, immediately before the success RETURN",
    () =>
      withCleanup(async (defer) => {
        // Done-when "written inside the functions, from the checked actor"
        // (D8). No server of its own: this reads the catalog of a template
        // copy and the migration files.
        // On main all three old bodies are found; staff_add's prosrc holds
        // its two new lines 0 times.
        const db = await copyOf(await migratedTemplate(), "o27");
        defer(db.drop);

        const linesOf = (body: string) =>
          body
            .split("\n")
            .map((l) => l.trim())
            .filter((l) => l !== "");
        const functions = [
          { name: "staff_add", file: "0010_reactivate_staff.sql", signature: "public.staff_add(text,text,text,text,text,text)", result: "added" },
          { name: "staff_deactivate", file: "0008_manage_staff.sql", signature: "public.staff_deactivate(text,text,text)", result: "deactivated" },
          { name: "staff_reactivate", file: "0010_reactivate_staff.sql", signature: "public.staff_reactivate(text,text,text)", result: "reactivated" },
        ] as const;
        // Every old body first: functionBody throws if one is missing.
        const oldBodies = functions.map((f) => linesOf(functionBody(f.file, f.name)));

        for (const [i, f] of functions.entries()) {
          const [row] = await db.query(`SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure($1)`, [f.signature]);
          const live = (row?.prosrc as string | null | undefined) ?? "";
          // #110 (PR 110-0): the compared body is 0011's own, read from its
          // file, not the live prosrc. From 0013 the live staff_add and
          // staff_reactivate are 0011's plus the seat lines; SE9 in
          // pg-seats.test.ts compares the live bodies with 0011's.
          const src = functionBody("0011_staff_events.sql", f.name);
          const now = linesOf(src);
          const [first, second] = ADDED_LINES[f.name];
          const at = now.flatMap((l, j) => (l === first && now[j + 1] === second ? [j] : []));
          expect(
            {
              "times the two lines appear together": at.length,
              "times the first line appears": now.filter((l) => l === first).length,
              "times the second line appears": now.filter((l) => l === second).length,
              "the line after them": at.length === 1 ? (now[at[0] + 2] ?? null) : null,
            },
            `${f.name}: its two ADDED_LINES in migrations/0011_staff_events.sql: ${src}`,
          ).toEqual({
            "times the two lines appear together": 1,
            "times the first line appears": 1,
            "times the second line appears": 1,
            "the line after them": `RETURN '${f.result}';`,
          });
          const rest = [...now.slice(0, at[0]), ...now.slice(at[0] + 2)];
          expect(rest, `${f.name}: 0011's body without its two ADDED_LINES, against migrations/${f.file}`).toEqual(oldBodies[i]);
          expect(
            {
              "contains public.staff_events": live.includes("public.staff_events"),
              "has FROM, JOIN, INTO or UPDATE followed directly by a bare staff_events": /\b(?:from|join|into|update)\s+"?staff_events\b/i.test(
                live,
              ),
            },
            `${f.name}: staff_events is schema-qualified in the live prosrc`,
          ).toEqual({
            "contains public.staff_events": true,
            "has FROM, JOIN, INTO or UPDATE followed directly by a bare staff_events": false,
          });
        }
      }),
    ONE_SERVER_MS,
  );

  it(
    "O28: 0011_staff_events.sql refuses a migrating role that is neither superuser nor BYPASSRLS with P0001 and changes nothing, and under a BYPASSRLS owner it applies, writes no event, leaves memberships as they were, and turns on ENABLE and FORCE ROW LEVEL SECURITY",
    () =>
      withCleanup(async (defer) => {
        // No server. Migration safety (D2, D4), O21's pattern.
        // On main the control in (a) passes, then reading
        // migrations/0011_staff_events.sql throws ENOENT.
        const before = [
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
        ];
        const eventsMigration = "0011_staff_events.sql";
        const adminUrl = testDatabaseUrl();

        // (a) An owner that loses BYPASSRLS after 0010.
        const a = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(a.url, before), `(a) control: 0001–0010 as ${a.role}`).toEqual(applied(before));
        await runOn(adminUrl, `ALTER ROLE ${a.role} NOBYPASSRLS`);
        const eventsSql = readMigration(eventsMigration);
        const refused = await pgError(() => applyAs(a.url, eventsSql));
        const message = refused?.message ?? "";
        const [addFn] = await a.db.query(
          `SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('public.staff_add(text,text,text,text,text,text)')`,
        );
        expect(
          {
            code: refused?.code ?? null,
            "message matches /superuser/i": /superuser/i.test(message),
            "message matches /BYPASSRLS/i": /BYPASSRLS/i.test(message),
            "message contains the role's name": message.includes(a.role),
            "message contains staff_events": message.includes("staff_events"),
            "message contains staff_add": message.includes("staff_add"),
            "to_regclass('public.staff_events')": (await a.db.query(`SELECT to_regclass('public.staff_events')::text AS t`))[0].t,
            "staff_add's prosrc contains staff_events": String(addFn?.prosrc ?? "").includes("staff_events"),
          },
          `(a) ${eventsMigration} as ${a.role}: ${refused === null ? "applied" : message}`,
        ).toEqual({
          code: "P0001",
          "message matches /superuser/i": true,
          "message matches /BYPASSRLS/i": true,
          "message contains the role's name": true,
          "message contains staff_events": true,
          "message contains staff_add": true,
          "to_regclass('public.staff_events')": null,
          "staff_add's prosrc contains staff_events": false,
        });

        // (b) A BYPASSRLS owner, with a deactivated therapist and an owner
        // already in c1.
        const b = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(b.url, before), `(b) 0001–0010 as ${b.role}`).toEqual(applied(before));
        await b.db.query(
          `INSERT INTO staff(id, name, phone, email, "createdAt")
           VALUES ('b1', 'حساب قائم', '+966500001001', NULL, $1), ('o1', 'مالك قائم', '+966500001002', NULL, $1)`,
          [CREATED_AT],
        );
        await b.db.query(
          `INSERT INTO memberships(staff_id, clinic_id, role, "createdAt", deactivated_at)
           VALUES ('b1', 'c1', 'therapist', $1, now()), ('o1', 'c1', 'owner', $1, NULL)`,
          [CREATED_AT],
        );
        const membershipsBefore = await tableText(b.db, "memberships");
        expect(await applyEach(b.url, [eventsMigration]), `(b) ${eventsMigration} as ${b.role}`).toEqual(applied([eventsMigration]));
        const [rls] = await b.db.query(
          `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = to_regclass('public.staff_events')`,
        );
        expect(
          {
            "count(*) FROM staff_events": (await b.db.query(`SELECT count(*)::int AS n FROM staff_events`))[0].n,
            memberships: await tableText(b.db, "memberships"),
            "staff_events relrowsecurity, relforcerowsecurity": rls ?? null,
          },
          `(b) after ${eventsMigration}`,
        ).toEqual({
          "count(*) FROM staff_events": 0,
          memberships: membershipsBefore,
          "staff_events relrowsecurity, relforcerowsecurity": { relrowsecurity: true, relforcerowsecurity: true },
        });
      }),
    NO_SERVER_MS,
  );
});
