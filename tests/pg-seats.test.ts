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
            { tgname: "clinics_seat_limit_inserted", tgenabled: "O", proname: "seat_limit_record" },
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
    "SL4: mada_app can read the limit but can't update it (with or without a clinic context or the setting), insert a clinic, alter the column or disable a trigger, and may execute no function that names seat_limit; with the grants added on a copy the same update succeeds and is recorded",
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
              `SELECT p.oid::regprocedure::text AS fn FROM pg_proc p
               WHERE p.pronamespace = 'public'::regnamespace
                 AND has_function_privilege('mada_app', p.oid, 'EXECUTE') AND p.prosrc ~* 'seat_limit'
               ORDER BY 1`,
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
          "(8) as admin: functions in public mada_app may execute whose prosrc matches /seat_limit/i": [],
          "(9) c1's seat_limit": limitBefore,
          "(9) seat_limit_events": eventsBefore,
        });

        // (10) Control, on the same copy: with the grants, (2) succeeds and
        // is recorded, so the refusal above can fail.
        await db.query(`GRANT UPDATE (seat_limit) ON clinics TO mada_app`);
        await db.query(`GRANT INSERT ON seat_limit_events TO mada_app`);
        const granted = await asApp(db, "c1", [UPDATE_C1]);
        expect(
          { "(2) again": granted, "c1's seat_limit": await c1Limit(), "the last event": (await eventsOf(db)).at(-1) ?? null },
          "(10) control: (2) with UPDATE (seat_limit) on clinics and INSERT on seat_limit_events granted",
        ).toEqual({
          "(2) again": { rows: [] },
          "c1's seat_limit": [{ seat_limit: 99 }],
          "the last event": event("c1", STARTING_LIMIT, 99, "mada_app", "mada_app"),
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

        await db.query(`UPDATE clinics SET seat_limit = 9 WHERE id = 'c2'`);
        s.note("(6) after admin sets c2's limit to 9: own2 GET /api/staff", seatsOf(await listStaff(server, own2)), SEATS(2, 9));
        s.note("(6) own1: GET /api/staff", seatsOf(await listStaff(server, own1)), SEATS(5, STARTING_LIMIT));

        await db.query(`UPDATE clinics SET seat_limit = 2 WHERE id = 'c1'`);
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
    "SL7: every change of a clinic's limit is recorded by any path, with the role or the transaction's mada.seat_limit_by as actor, the setting doesn't outlive its transaction, a same-value or name-only update records nothing, and each new clinic is recorded",
    () =>
      withCleanup(async (defer) => {
        // Done-when "every change recorded" (D4, D5). A template copy, no
        // server. As admin, on one held connection.
        // On main (a), the UPDATE of seat_limit, fails 42703.
        const db = await templateCopy(defer, "sl7");
        const client = new pg.Client({ connectionString: db.ownerUrl });
        await client.connect();
        defer(() => client.end());
        const R = (await client.query(`SELECT session_user AS r`)).rows[0].r as string;
        const run = (sql: string) => pgError(() => client.query(sql));

        // (a)
        const t0 = await dbClock(db);
        expect(await run(`UPDATE clinics SET seat_limit = 7 WHERE id = 'c1'`), "(a) UPDATE clinics SET seat_limit = 7").toBeNull();
        const t1 = await dbClock(db);

        // (b)–(e)
        expect(
          {
            "(b) BEGIN": await run(`BEGIN`),
            "(b) set_config": await run(`SELECT set_config('mada.seat_limit_by', 'مشرف المنصة', true)`),
            "(b) UPDATE to 8": await run(`UPDATE clinics SET seat_limit = 8 WHERE id = 'c1'`),
            "(b) COMMIT": await run(`COMMIT`),
            "(c) UPDATE to 9, same connection": await run(`UPDATE clinics SET seat_limit = 9 WHERE id = 'c1'`),
            "(d) UPDATE to 9 again": await run(`UPDATE clinics SET seat_limit = 9 WHERE id = 'c1'`),
            "(d) UPDATE name = name": await run(`UPDATE clinics SET name = name WHERE id = 'c1'`),
            "(e) INSERT cx": await run(`INSERT INTO clinics(id, name, "createdAt") VALUES ('cx', 'عيادة', '${CREATED_AT}')`),
            "(e) INSERT cy, seat_limit 3": await run(
              `INSERT INTO clinics(id, name, "createdAt", seat_limit) VALUES ('cy', 'عيادة', '${CREATED_AT}', 3)`,
            ),
          },
          "(b)–(e) as admin",
        ).toEqual({
          "(b) BEGIN": null,
          "(b) set_config": null,
          "(b) UPDATE to 8": null,
          "(b) COMMIT": null,
          "(c) UPDATE to 9, same connection": null,
          "(d) UPDATE to 9 again": null,
          "(d) UPDATE name = name": null,
          "(e) INSERT cx": null,
          "(e) INSERT cy, seat_limit 3": null,
        });

        // (f)
        expect(
          {
            events: await eventsOf(db),
            "(a)'s at in [t0, t1]": (
              await db.query(
                `SELECT at BETWEEN $1::timestamptz AND $2::timestamptz AS "in" FROM seat_limit_events
                 WHERE clinic_id = 'c1' AND old_limit = 5 AND new_limit = 7`,
                [t0, t1],
              )
            ).map((r) => r.in),
          },
          `(f) seat_limit_events (R = ${R}, t0 ${t0}, t1 ${t1})`,
        ).toEqual({
          events: [
            event("c1", null, STARTING_LIMIT, MIGRATION, R),
            event("c1", STARTING_LIMIT, 7, R, R),
            event("c1", 7, 8, "مشرف المنصة", R),
            event("c1", 8, 9, R, R),
            event("cx", null, STARTING_LIMIT, R, R),
            event("cy", null, 3, R, R),
          ],
          "(a)'s at in [t0, t1]": [true],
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
        const COLS = `clinic_id, old_limit, new_limit, actor, db_role, at`;
        const codeOf = async (sql: string) => (await pgError(() => db.query(sql)))?.code ?? "inserted";
        const fkErr = await pgError(() => db.query(`INSERT INTO seat_limit_events(${COLS}) VALUES ('nope', 5, 6, 'x', 'x', now())`));
        expect(
          {
            "new_limit NULL": await codeOf(`INSERT INTO seat_limit_events(${COLS}) VALUES ('c1', 5, NULL, 'x', 'x', now())`),
            "clinic_id 'nope'": fkErr === null ? "inserted" : { code: fkErr.code, constraint: fkErr.constraint ?? null },
            "actor NULL": await codeOf(`INSERT INTO seat_limit_events(${COLS}) VALUES ('c1', 5, 6, NULL, 'x', now())`),
            "db_role NULL": await codeOf(`INSERT INTO seat_limit_events(${COLS}) VALUES ('c1', 5, 6, 'x', NULL, now())`),
            "at NULL": await codeOf(`INSERT INTO seat_limit_events(${COLS}) VALUES ('c1', 5, 6, 'x', 'x', NULL)`),
            "an explicit id": await codeOf(`INSERT INTO seat_limit_events(id, ${COLS}) VALUES (1000, 'c1', 5, 6, 'x', 'x', now())`),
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
          c2: { rows: [{ clinic_id: "c2" }] },
          "no context": { rows: [] },
        });
        for (const { policyname } of await db.query(
          `SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'seat_limit_events'`,
        )) {
          await db.query(`DROP POLICY ${quoteIdent(policyname as string)} ON seat_limit_events`);
        }
        await db.query(`CREATE POLICY sl8_open ON seat_limit_events FOR ALL USING (true)`);
        expect(await asApp(db, "c1", [SELECT_CLINICS]), "(c) c1's select with the policy replaced by sl8_open").toEqual({
          rows: [{ clinic_id: "c1" }, { clinic_id: "c2" }],
        });
      }),
    ONE_SERVER_MS,
  );
});
