import { createHash, randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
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

// AV1–AV7 of #113 (the owner sees who accessed a patient's record), written
// before the implementation, in a separate session, from the approved spec
// (v2). PR 113-0 ships them with no app code and no migration, so every one
// is red on main by design, until 113a merges. AV8 is in
// pg-audit-view-client.test.ts; the inventory's AI1 and AI2 are in
// audit-inventory.test.ts.
//
// What each does on main, where there is no GET /api/patients/[id]/audit, no
// /patients/[id]/audit page, no audit_opened kind and no
// 0016_audit_reads.sql:
//  - AV1: step 1's HISTORY insert fails 23514 audit_events_kind_check, at
//    H9, the first audit_opened row.
//  - AV2: step 1's th1 request is 404 (no route), not 403 forbidden.
//  - AV3: step 1's first request, with no cookie, is 404, not 401.
//  - AV4: step 1's own2 request is 404, not 200.
//  - AV5: step 1's first own1 request is 404, not 200.
//  - AV6: the first break's control request is 404, not 200.
//  - AV7: the 0001–0015 control passes, then reading
//    migrations/0016_audit_reads.sql gives ENOENT, not "applied".
//
// In each test the step that is red on main has its own `expect`, before the
// test goes on. The steps after it are noted one by one and compared all at
// once at the end, so a failure after 113a shows the whole sequence.
//
// Conventions (the spec's, as pg-audit-events'):
//  - `events(db)` is, as admin, SELECT clinic_id, staff_id, patient_id, kind,
//    session_id FROM audit_events ORDER BY id, or { error: <SQLSTATE> } when
//    the query fails. A row is written [clinic, account, patient, kind,
//    session].
//  - REFUSED is 503 {"error":"access_not_recorded"} with no-store,
//    FORBIDDEN 403 {"error":"forbidden"} with no-store, NOT_FOUND 404
//    {"error":"not_found"} with no-store.
//  - Times stay text: `at` is read in SQL with to_char(at AT TIME ZONE 'UTC',
//    'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), the answer's format, and compared in
//    SQL against `dbClock` readings, never as JS dates. Ids are never
//    assumed consecutive: a rows-since check reads `id > <the last id>`.
//
// "Admin" is the harness's admin URL (`db.query`, `db.ownerUrl`), a
// superuser. "As mada_app" is `db.url`, through `asApp`.
//
// The tests import no app code: everything goes through HTTP or SQL (AV7
// reads the migration files as text). The helpers are copied from
// pg-audit-events.test.ts (and `redirect` from pg-staff-admin.test.ts);
// nothing is shared between the files.

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** One server on a template copy: the first test in a run also pays for the migrating server start. */
const ONE_SERVER_MS = 2 * SERVER_START_MS + 120_000;
/** A test with no server. */
const NO_SERVER_MS = 120_000;

/** The fixed "createdAt" of the fixture's rows. */
const CREATED_AT = "2026-12-01T09:00:00.000Z";

const MIGRATION = "0016_audit_reads.sql";

/** The migrations before 0016, in the runner's order. */
const BEFORE_0016 = [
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
  "0014_audit_events.sql",
  "0015_audit_changes.sql",
];

/** The seed's p1, and sA's dialogue: none may reach the server log or a refused answer. */
const P1_NAME = "محمد عبدالله العتيبي";
const P1_PHONE = "0551234567";
const SA_DIALOGUE = "حوار الجلسة أ";

/** sA's date: the session column's label for H3–H8. */
const SA_DATE = "2026-11-01";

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

/** Anything that runs one statement as admin: a template copy, or the harness's TestDb. */
type Admin = Pick<Db, "query">;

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

/** The one database a server migrates in this file; every test's database but AV7's is a copy of it. */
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
  { id: "own1b", clinic: "c1", role: "owner", name: "سلمان الشهري", phone: "+966500000104" },
  { id: "th1", clinic: "c1", role: "therapist", name: "د. ليلى الحربي", phone: "+966500000102" },
  { id: "th1b", clinic: "c1", role: "therapist", name: "د. فهد الدوسري", phone: "+966500000103" },
  { id: "own2", clinic: "c2", role: "owner", name: "مالك العيادة الثانية", phone: "+966500000201" },
];

/** An account's fixture name. */
const nameOf = (id: string) => ACCOUNTS.find((a) => a.id === id)?.name ?? `no fixture account ${id}`;

/** One sessions row as the fixture inserts it, as admin. */
type SessionRow = {
  id: string;
  clinic: string;
  patient: string;
  status: "draft" | "final";
  token: string;
  date?: string;
  dialogue?: string;
  staffId?: string;
};

const insertSession = (db: Admin, s: SessionRow) =>
  db.query(
    `INSERT INTO sessions(id, "patientId", status, dialogue, report, date, "handoutToken", "createdAt", "updatedAt", "finishedAt", clinic_id, staff_id)
     VALUES ($1, $2, $3, $4, '', $5, $6, $7, $7, $8, $9, $10)`,
    [
      s.id,
      s.patient,
      s.status,
      s.dialogue ?? "",
      s.date ?? "2026-12-01",
      s.token,
      CREATED_AT,
      s.status === "final" ? CREATED_AT : null,
      s.clinic,
      s.staffId ?? null,
    ],
  );

/**
 * One test's database: a template copy (c1 with the seed: p1, p2, p3), and
 * as admin:
 *  - clinic c2; accounts own1 and own1b (owners, c1), th1 and th1b
 *    (therapists, c1) and own2 (owner, c2), with their memberships;
 *  - sessions sA (c1, p1, draft, th1's, dated 2026-11-01, with a dialogue)
 *    and sF (c1, p2, final);
 *  - c2's patient pZ and its draft session sZ.
 * No audit rows: the tests that need history insert it themselves. `tag`
 * keeps the copies' names apart.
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
  await insertSession(db, {
    id: "sA",
    clinic: "c1",
    patient: "p1",
    status: "draft",
    token: "tok_av_a",
    date: SA_DATE,
    dialogue: SA_DIALOGUE,
    staffId: "th1",
  });
  await insertSession(db, { id: "sF", clinic: "c1", patient: "p2", status: "final", token: "tok_av_f" });
  await db.query(`INSERT INTO patients(id, name, "caseKey", "createdAt", clinic_id) VALUES ('pZ', 'مريض العيادة الثانية', 'back', $1, 'c2')`, [
    CREATED_AT,
  ]);
  await insertSession(db, { id: "sZ", clinic: "c2", patient: "pZ", status: "draft", token: "tok_av_z" });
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

/** Revokes the session a Cookie header value names, through the real auth_session_revoke, as admin. */
async function revoke(db: Db, cookie: string): Promise<void> {
  await db.query(`SELECT auth_session_revoke($1)`, [tokenHash(cookie.slice("mada_session=".length))]);
}

/** A cookie for each of the fixture's five accounts. Minted before anything else in a test. */
async function cookiesFor(db: Db) {
  return {
    own1: await sessionFor(db, "own1"),
    own1b: await sessionFor(db, "own1b"),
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
  /** The Location header, or null. */
  location: string | null;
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
  return {
    status: res.status,
    text,
    json: parseJson(text, res.headers.get("content-type")),
    cacheControl: res.headers.get("cache-control"),
    location: res.headers.get("location"),
  };
}

/**
 * One request through node:http, for what fetch refuses to send: a GET with
 * a body. `body`, when given, is sent as application/json with its length.
 * Times out rather than hanging.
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
          location: res.headers.location ?? null,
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
  return { "X-Real-IP": `10.113.${Math.floor(ipCount / 250)}.${(ipCount % 250) + 1}` };
}

/** A Cookie header for a cookie string, or none. */
const cookieHeader = (cookie: string | null): Record<string, string> => (cookie === null ? {} : { Cookie: cookie });

/** One request with a fresh address, the given cookie (or none), no Origin, an optional JSON body and optional extra headers. */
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

/** What the view answers when its row can't be written (#111 D11). */
const REFUSED = refusal(503, "access_not_recorded");
const REFUSED_BODY = '{"error":"access_not_recorded"}';
const FORBIDDEN = refusal(403, "forbidden");
const FORBIDDEN_BODY = '{"error":"forbidden"}';
const NOT_FOUND = refusal(404, "not_found");
const SIGNED_OUT = refusal(401, "signed_out");

/** The path a Location header resolves to, against the server's base. */
function location(server: Server, a: Answer) {
  if (a.location === null) return null;
  return new URL(a.location, server.base).pathname;
}

/** A redirect as the assertions compare it: status and Location path. */
const redirect = (server: Server, a: Answer) => ({ status: a.status, "Location path": location(server, a) });

/** Which of `strings` the text contains. */
const found = (text: string, strings: string[]) => strings.filter((s) => text.includes(s));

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
async function snapshotRows(db: Admin): Promise<Record<string, string[]>> {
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

/** The row count of `table` as admin, or `{ error: <SQLSTATE> }`. */
async function countIn(db: Db, table: string): Promise<number | { error: string }> {
  try {
    return (await db.query(`SELECT count(*)::int AS n FROM ${quoteIdent(table)}`))[0].n as number;
  } catch (e) {
    const err = e as PgErr;
    return { error: err.code ?? err.message };
  }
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
async function events(db: Admin): Promise<Events> {
  try {
    return (await db.query(`SELECT ${EVENT_COLUMNS} FROM audit_events ORDER BY id`)).map(toEventRow);
  } catch (e) {
    const err = e as PgErr;
    return { error: err.code ?? err.message };
  }
}

/** An audit_opened row. */
const auditOpened = (clinic: string, account: string, patient: string): EventRow => [clinic, account, patient, "audit_opened", null];

/** The one statement that writes a row, as 0014's columns; `at` is the database clock. */
const INSERT_EVENT = `INSERT INTO audit_events(clinic_id, staff_id, patient_id, kind, session_id, at) VALUES ($1, $2, $3, $4, $5, clock_timestamp())`;
const insertEvent = (row: EventRow): Statement => ({ sql: INSERT_EVENT, params: row });
/** A row with an explicit `at`, as admin. */
const INSERT_AT = `INSERT INTO audit_events(clinic_id, staff_id, patient_id, kind, session_id, at) VALUES ($1, $2, $3, $4, $5, $6::timestamptz)`;

/** `at` as the answer gives it: UTC, milliseconds, a Z. */
const AT_TEXT = `to_char(e.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/** One entry of the view's answer. */
type Entry = {
  at: string;
  kind: string;
  staffId: string;
  staffName: string | null;
  sessionId: string | null;
  sessionDate: string | null;
};

const ENTRY_KEYS = ["at", "kind", "sessionDate", "sessionId", "staffId", "staffName"];

/** The highest audit row id so far (0 when there is none), as admin. */
const lastId = async (db: Db) => (await db.query(`SELECT coalesce(max(id), 0)::int AS id FROM audit_events`))[0].id as number;

/**
 * The rows added since `sinceId`, as admin, in id order: each as an event
 * row, as the entry the view should give for it (the spec's join, with the
 * same to_char), and how many have `at` between two `dbClock` readings.
 */
async function addedSince(db: Db, sinceId: number, from: string, to: string) {
  const rows = await db.query(
    `SELECT e.clinic_id, e.staff_id, e.patient_id, e.kind, e.session_id,
            ${AT_TEXT} AS at, s.name AS "staffName", x.date AS "sessionDate",
            (e.at >= $2::timestamptz AND e.at <= $3::timestamptz) AS inside
     FROM audit_events e
     LEFT JOIN staff s ON s.id = e.staff_id
     LEFT JOIN sessions x ON x.id = e.session_id AND x.clinic_id = e.clinic_id
     WHERE e.id > $1 ORDER BY e.id`,
    [sinceId, from, to],
  );
  return {
    rows: rows.map(toEventRow),
    entries: rows.map(
      (r): Entry => ({
        at: r.at as string,
        kind: r.kind as string,
        staffId: r.staff_id as string,
        staffName: r.staffName as string | null,
        sessionId: r.session_id as string | null,
        sessionDate: r.sessionDate as string | null,
      }),
    ),
    window: { rows: rows.length, "with at between the two clock readings": rows.filter((r) => r.inside === true).length },
  };
}

/** The answer's entries, or a marker when the body has no list. */
const entriesOf = (a: Answer): Entry[] | string => {
  const list = (a.json as { entries?: unknown } | undefined)?.entries;
  return Array.isArray(list) ? (list as Entry[]) : `no entries array: ${told(a).body}`;
};

/** A JSON body's keys, sorted; [] when the body isn't a JSON object. */
const keysOf = (value: unknown) => (value !== null && typeof value === "object" ? Object.keys(value).sort() : []);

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

/** 0014's policy, for AV6's repair. */
const CREATE_POLICY = `CREATE POLICY clinic_isolation ON audit_events FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true))`;

/** The policy's condition as pg_policies prints it. */
const POLICY_TEXT = "(clinic_id = current_setting('app.clinic_id'::text, true))";

/** AE5's four ways of breaking the insert, each with its SQLSTATE and its repair. */
const BREAKS = [
  {
    name: "a CHECK (false) constraint",
    sql: `ALTER TABLE audit_events ADD CONSTRAINT av_refuse CHECK (false) NOT VALID`,
    code: "23514",
    table: "audit_events",
    repair: [`ALTER TABLE audit_events DROP CONSTRAINT av_refuse`],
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
async function asApp(db: Db | TestDb, clinic: string | null, statements: Statement[]): Promise<AppOutcome> {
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
async function readAsApp(db: Db | TestDb, clinic: string | null): Promise<EventRow[] | string> {
  const o = await asApp(db, clinic, [`SELECT ${EVENT_COLUMNS} FROM audit_events ORDER BY id`]);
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

/* ─── HISTORY (AV1) ────────────────────────────────────────────────────── */

type HistoryRow = { name: string; row: EventRow; at: string };

/** AV1's history, inserted as admin in this order, each with an explicit `at`. */
const HISTORY: HistoryRow[] = [
  { name: "H1", row: ["c1", "th1", "p1", "patient_created", null], at: "2026-11-01T08:00:00.000Z" },
  { name: "H2", row: ["c1", "th1", "p1", "patient_opened", null], at: "2026-11-01T08:01:00.000Z" },
  { name: "H3", row: ["c1", "th1", "p1", "session_opened", "sA"], at: "2026-11-01T08:02:00.000Z" },
  { name: "H4", row: ["c1", "th1", "p1", "diagnosis_changed", "sA"], at: "2026-11-01T08:03:00.000Z" },
  { name: "H5", row: ["c1", "th1", "p1", "report_changed", "sA"], at: "2026-11-01T08:04:00.000Z" },
  { name: "H6", row: ["c1", "own1", "p1", "report_sealed", "sA"], at: "2026-11-01T08:05:00.000Z" },
  { name: "H7", row: ["c1", "own1", "p1", "report_unsealed", "sA"], at: "2026-11-01T08:06:00.000Z" },
  { name: "H8", row: ["c1", "th1", "p1", "session_finished", "sA"], at: "2026-11-01T08:07:00.000Z" },
  { name: "H9", row: ["c1", "own1", "p1", "audit_opened", null], at: "2026-11-01T08:08:00.000Z" },
  { name: "H10", row: ["c1", "th1b", "p1", "patient_opened", null], at: "2026-11-02T10:00:00.000Z" },
  // The same `at` as H10, inserted after it: the id breaks the tie.
  { name: "H11", row: ["c1", "th1", "p1", "patient_opened", null], at: "2026-11-02T10:00:00.000Z" },
  { name: "X1", row: ["c1", "th1", "p2", "patient_opened", null], at: "2026-11-03T10:00:00.000Z" },
];

const historyRow = (name: string) => {
  const h = HISTORY.find((r) => r.name === name);
  if (!h) throw new Error(`no history row ${name}`);
  return h;
};

/** The entry the view gives for a history row. */
const entryOf = (h: HistoryRow): Entry => ({
  at: h.at,
  kind: h.row[3],
  staffId: h.row[1],
  staffName: nameOf(h.row[1]),
  sessionId: h.row[4],
  sessionDate: h.row[4] === "sA" ? SA_DATE : null,
});

/** p1's history entries, newest first: H11, H10, H9, …, H1. */
const P1_HISTORY: Entry[] = ["H11", "H10", "H9", "H8", "H7", "H6", "H5", "H4", "H3", "H2", "H1"].map((n) => entryOf(historyRow(n)));

const VIEW = (patient: string) => `/api/patients/${patient}/audit`;

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("the owner's view of who accessed a patient's record (#113)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "AV1: the owner sees the patient's whole record, newest first, with its own view as the first entry, the accounts' names and the sessions' dates, and nothing of another patient's; live opens and changes show up, and a deactivated account keeps its name",
    () =>
      withCleanup(async (defer) => {
        // Done-when 1 (D5, D8, D10, D11). On main step 1's insert fails
        // 23514 audit_events_kind_check at H9, the first audit_opened row.
        const db = await fixtureDb(defer, "av1");
        const cookie = await cookiesFor(db);
        const server = await startOn(db, defer);

        // 1. HISTORY, as admin, in order.
        const failed = await pgError(async () => {
          for (const h of HISTORY) await db.query(INSERT_AT, [...h.row, h.at]);
        });
        expect(
          failed === null ? "inserted" : failed.constraint ? `${failed.code} ${failed.constraint}` : `${failed.code} ${failed.message}`,
          "1. HISTORY, inserted as admin",
        ).toBe("inserted");

        const s = steps();

        // 2. own1's view of p1.
        const since2 = await lastId(db);
        const before = await dbClock(db);
        const first = await call(server, "GET", VIEW("p1"), cookie.own1);
        const after = await dbClock(db);
        const added2 = await addedSince(db, since2, before, after);
        const body = first.json as { patient?: unknown } | undefined;
        const entries2 = entriesOf(first);
        s.note("2. own1 GET /api/patients/p1/audit", { status: first.status, "no-store": noStore(first) }, { status: 200, "no-store": true });
        s.note("2. the body's keys", keysOf(first.json), ["entries", "patient"]);
        s.note("2. the patient", body?.patient, { id: "p1", name: P1_NAME });
        s.note(
          "2. every entry's keys",
          Array.isArray(entries2) ? [...new Set(entries2.map((e) => keysOf(e).join(",")))] : entries2,
          [ENTRY_KEYS.join(",")],
        );
        s.note("2. the row it added", added2.rows, [auditOpened("c1", "own1", "p1")]);
        s.note("2. the added row's at", added2.window, { rows: 1, "with at between the two clock readings": 1 });
        s.note("2. the entries: the new row, then H11 to H1", entries2, [
          { at: added2.entries[0]?.at ?? "no row added", kind: "audit_opened", staffId: "own1", staffName: nameOf("own1"), sessionId: null, sessionDate: null },
          ...P1_HISTORY,
        ]);
        s.note(
          "2. X1 (p2's) is absent",
          Array.isArray(entries2) ? entries2.filter((e) => e.at === historyRow("X1").at).length : entries2,
          0,
        );
        const step2First = Array.isArray(entries2) ? entries2[0] : undefined;

        // 3. Live writers: #111's open and #112's change, then the view again.
        s.note("3. th1 GET /api/patients/p1", (await call(server, "GET", "/api/patients/p1", cookie.th1)).status, 200);
        s.note("3. th1 PATCH /api/sessions/sA {dx}", (await call(server, "PATCH", "/api/sessions/sA", cookie.th1, { dx: "تشخيص جديد" })).status, 200);
        const since3 = await lastId(db);
        const second = await call(server, "GET", VIEW("p1"), cookie.own1);
        const added3 = await addedSince(db, since3, before, await dbClock(db));
        const entries3 = entriesOf(second);
        const brief = (e: Entry | undefined) =>
          e === undefined ? "no entry" : { kind: e.kind, staffId: e.staffId, sessionId: e.sessionId };
        s.note("3. own1 GET /api/patients/p1/audit again", second.status, 200);
        s.note(
          "3. entries 0 to 3",
          Array.isArray(entries3) ? [0, 1, 2, 3].map((i) => brief(entries3[i])) : entries3,
          [
            { kind: "audit_opened", staffId: "own1", sessionId: null },
            { kind: "diagnosis_changed", staffId: "th1", sessionId: "sA" },
            { kind: "patient_opened", staffId: "th1", sessionId: null },
            { kind: "audit_opened", staffId: "own1", sessionId: null },
          ],
        );
        s.note("3. entry 0 is the row this view added", Array.isArray(entries3) ? entries3[0] : entries3, added3.entries[0] ?? "no row added");
        s.note("3. entry 3 is step 2's own entry", Array.isArray(entries3) ? entries3[3] : entries3, step2First ?? "no step 2 entry");
        s.note("3. then H11 to H1", Array.isArray(entries3) ? entries3.slice(4) : entries3, P1_HISTORY);

        // 4. A deactivated account's rows keep its name.
        await db.query(`UPDATE memberships SET deactivated_at = now() WHERE staff_id = 'th1b'`);
        const third = await call(server, "GET", VIEW("p1"), cookie.own1);
        const entries4 = entriesOf(third);
        s.note("4. own1 GET /api/patients/p1/audit after th1b is deactivated", third.status, 200);
        s.note(
          "4. H10's entry",
          Array.isArray(entries4) ? entries4.filter((e) => e.at === historyRow("H10").at && e.staffId === "th1b") : entries4,
          [entryOf(historyRow("H10"))],
        );

        s.verify("AV1, steps 2 to 4");
      }),
    ONE_SERVER_MS,
  );

  it(
    "AV2: a therapist is refused the view, 403 forbidden on the API whatever the patient and whatever the request claims, and a 307 to /dashboard on the page; an owner demoted by admin is refused on the next request; a refusal writes no row and returns no patient data",
    () =>
      withCleanup(async (defer) => {
        // Done-when 2 (D2, D3, D4, D7, D18). On main step 1 is 404: there is
        // no route.
        const db = await fixtureDb(defer, "av2");
        const cookie = await cookiesFor(db);
        const server = await startOn(db, defer);
        /** The refused answers, for step 5. */
        const refused: Answer[] = [];
        const keep = (a: Answer) => {
          refused.push(a);
          return a;
        };

        // 1. th1 on p1.
        const first = keep(await call(server, "GET", VIEW("p1"), cookie.th1));
        expect({ ...shape(first), raw: told(first).body }, "1. th1 GET /api/patients/p1/audit").toEqual({ ...FORBIDDEN, raw: FORBIDDEN_BODY });

        const s = steps();

        // 2. Whatever the patient, and whatever the request claims.
        s.note("2. th1b GET /api/patients/p1/audit", shape(keep(await call(server, "GET", VIEW("p1"), cookie.th1b))), FORBIDDEN);
        s.note("2. th1 GET /api/patients/nope/audit", shape(keep(await call(server, "GET", VIEW("nope"), cookie.th1))), FORBIDDEN);
        s.note("2. th1 GET /api/patients/pZ/audit (c2's)", shape(keep(await call(server, "GET", VIEW("pZ"), cookie.th1))), FORBIDDEN);
        const claims: { way: string; ask: () => Promise<Answer> }[] = [
          {
            way: "the query ?role=owner&staffId=own1&clinicId=c1",
            ask: () => call(server, "GET", `${VIEW("p1")}?role=owner&staffId=own1&clinicId=c1`, cookie.th1),
          },
          {
            way: "the headers X-Role: owner, X-Staff-Id: own1",
            ask: () => call(server, "GET", VIEW("p1"), cookie.th1, undefined, { "X-Role": "owner", "X-Staff-Id": "own1" }),
          },
          { way: "a second cookie role=owner", ask: () => call(server, "GET", VIEW("p1"), `${cookie.th1}; role=owner`) },
          {
            way: 'a GET with the JSON body {"role":"owner","staffId":"own1"}',
            ask: () => sendHttp(server.base, "GET", VIEW("p1"), { ...nextIp(), Cookie: cookie.th1 }, JSON.stringify({ role: "owner", staffId: "own1" })),
          },
        ];
        for (const { way, ask } of claims) {
          s.note(`2. th1 GET /api/patients/p1/audit with ${way}`, shape(keep(await ask())), FORBIDDEN);
        }

        // 3. The page sends a therapist to the dashboard.
        s.note("3. th1 document GET /patients/p1/audit", redirect(server, keep(await call(server, "GET", "/patients/p1/audit", cookie.th1))), {
          status: 307,
          "Location path": "/dashboard",
        });

        // 4. An owner, then the same account demoted by admin.
        s.note("4. own1b GET /api/patients/p1/audit", (await call(server, "GET", VIEW("p1"), cookie.own1b)).status, 200);
        await db.query(`UPDATE memberships SET role = 'therapist' WHERE staff_id = 'own1b'`);
        s.note("4. own1b, after admin makes it a therapist: GET /api/patients/p1/audit", shape(keep(await call(server, "GET", VIEW("p1"), cookie.own1b))), FORBIDDEN);
        s.note(
          "4. own1b, after admin makes it a therapist: document GET /patients/p1/audit",
          redirect(server, keep(await call(server, "GET", "/patients/p1/audit", cookie.own1b))),
          { status: 307, "Location path": "/dashboard" },
        );

        // 5. One row, step 4's 200's; no patient data in a refusal.
        s.note("5. events", await events(db), [auditOpened("c1", "own1b", "p1")]);
        s.note(
          "5. the refused answers that contain P1_NAME or P1_PHONE",
          refused.map((a, i) => ({ i, found: found(a.text, [P1_NAME, P1_PHONE]) })).filter((r) => r.found.length > 0),
          [],
        );

        s.verify("AV2, steps 2 to 5");
      }),
    ONE_SERVER_MS,
  );

  it(
    "AV3: signed out, with an unknown cookie or a revoked session, the API answers 401 signed_out with no-store and the page redirects to /signin, and no row is written",
    () =>
      withCleanup(async (defer) => {
        // Done-when 2 (D4). On main step 1's first request is 404: there is
        // no route.
        const db = await fixtureDb(defer, "av3");
        const revoked = await sessionFor(db, "own1");
        await revoke(db, revoked);
        const server = await startOn(db, defer);

        // 1. Signed out three ways.
        expect(shape(await call(server, "GET", VIEW("p1"), null)), "1. no cookie: GET /api/patients/p1/audit").toEqual(SIGNED_OUT);

        const s = steps();
        s.note("1. the unknown cookie: GET /api/patients/p1/audit", shape(await call(server, "GET", VIEW("p1"), UNKNOWN_SESSION_COOKIE)), SIGNED_OUT);
        s.note("1. own1's revoked session: GET /api/patients/p1/audit", shape(await call(server, "GET", VIEW("p1"), revoked)), SIGNED_OUT);

        // 2. The page.
        s.note("2. no cookie: document GET /patients/p1/audit", redirect(server, await call(server, "GET", "/patients/p1/audit", null)), {
          status: 307,
          "Location path": "/signin",
        });

        // 3. Nothing was written.
        s.note("3. events", await events(db), []);

        s.verify("AV3, steps 1 to 3");
      }),
    ONE_SERVER_MS,
  );

  it(
    "AV4: another clinic's owner sees only its own patient's rows, an owner asking for another clinic's patient or an unknown id gets 404 not_found with no-store, and a 404 writes no row",
    () =>
      withCleanup(async (defer) => {
        // Done-when 1 (D3, D4). On main step 1's own2 request is 404: there
        // is no route.
        const db = await fixtureDb(defer, "av4");
        const cookie = await cookiesFor(db);
        const server = await startOn(db, defer);
        const C2_AT = "2026-11-03T10:00:00.000Z";

        // 1. c2's row, as admin, then own2's view of pZ.
        await db.query(INSERT_AT, ["c2", "own2", "pZ", "patient_opened", null, C2_AT]);
        const since = await lastId(db);
        const before = await dbClock(db);
        const own2View = await call(server, "GET", VIEW("pZ"), cookie.own2);
        const after = await dbClock(db);
        expect({ status: own2View.status, body: told(own2View).body.slice(0, 120) }, "1. own2 GET /api/patients/pZ/audit").toMatchObject({ status: 200 });

        const s = steps();
        const added = await addedSince(db, since, before, after);
        s.note("1. the row it added", added.rows, [auditOpened("c2", "own2", "pZ")]);
        s.note("1. its entries: its own view, then c2's row", entriesOf(own2View), [
          added.entries[0] ?? "no row added",
          { at: C2_AT, kind: "patient_opened", staffId: "own2", staffName: nameOf("own2"), sessionId: null, sessionDate: null },
        ]);

        // 2. Not found, and no row.
        s.note("2. own2 GET /api/patients/p1/audit (c1's)", shape(await call(server, "GET", VIEW("p1"), cookie.own2)), NOT_FOUND);
        s.note("2. own1 GET /api/patients/pZ/audit (c2's)", shape(await call(server, "GET", VIEW("pZ"), cookie.own1)), NOT_FOUND);
        s.note("2. own1 GET /api/patients/nope/audit", shape(await call(server, "GET", VIEW("nope"), cookie.own1)), NOT_FOUND);

        // 3. The c2 row and own2's one view.
        s.note("3. events", await events(db), [["c2", "own2", "pZ", "patient_opened", null], auditOpened("c2", "own2", "pZ")]);

        s.verify("AV4, steps 1 to 3");
      }),
    ONE_SERVER_MS,
  );

  it(
    "AV5: each view writes exactly one audit_opened row naming the signed-in account and its clinic, whatever the query, headers, a second cookie or a GET body say, and the answer's first entry is that row",
    () =>
      withCleanup(async (defer) => {
        // Done-when 3 (D3, D5). On main step 1's first request is 404: there
        // is no route.
        const db = await fixtureDb(defer, "av5");
        const cookie = await cookiesFor(db);
        const server = await startOn(db, defer);

        /** One view: its status, the rows it added with their window, and whether its first entry is its row. */
        const view = async (ask: () => Promise<Answer>) => {
          const since = await lastId(db);
          const before = await dbClock(db);
          const a = await ask();
          const after = await dbClock(db);
          const added = await addedSince(db, since, before, after);
          const entries = entriesOf(a);
          return {
            answer: a,
            result: {
              status: a.status,
              "rows added": added.rows,
              "their at": added.window,
              "entries[0]": Array.isArray(entries) ? entries[0] : entries,
            },
            want: {
              status: 200,
              "rows added": [auditOpened("c1", "own1", "p1")],
              "their at": { rows: 1, "with at between the two clock readings": 1 },
              "entries[0]": added.entries[0] ?? "no row added",
            },
          };
        };

        // 1. Three views, three rows.
        const first = await view(() => call(server, "GET", VIEW("p1"), cookie.own1));
        expect({ status: first.answer.status, body: told(first.answer).body.slice(0, 120) }, "1. own1's first GET /api/patients/p1/audit").toMatchObject({
          status: 200,
        });

        const s = steps();
        s.note("1. own1's first view", first.result, first.want);
        for (const n of ["second", "third"]) {
          const v = await view(() => call(server, "GET", VIEW("p1"), cookie.own1));
          s.note(`1. own1's ${n} view`, v.result, v.want);
        }

        // 2. Nothing in the request chooses the account or the clinic.
        const OTHER = { staffId: "th1", staff_id: "th1", actorId: "th1", clinicId: "c2" };
        const ways: { way: string; ask: () => Promise<Answer> }[] = [
          {
            way: "the query ?staffId=th1&staff_id=th1&actorId=th1&clinicId=c2",
            ask: () => call(server, "GET", `${VIEW("p1")}?staffId=th1&staff_id=th1&actorId=th1&clinicId=c2`, cookie.own1),
          },
          {
            way: "the headers X-Staff-Id: th1, X-Actor-Id: th1, X-Clinic-Id: c2",
            ask: () => call(server, "GET", VIEW("p1"), cookie.own1, undefined, { "X-Staff-Id": "th1", "X-Actor-Id": "th1", "X-Clinic-Id": "c2" }),
          },
          { way: "a second cookie staff_id=th1", ask: () => call(server, "GET", VIEW("p1"), `${cookie.own1}; staff_id=th1`) },
          {
            way: `a GET with the JSON body ${JSON.stringify(OTHER)}`,
            ask: () => sendHttp(server.base, "GET", VIEW("p1"), { ...nextIp(), Cookie: cookie.own1 }, JSON.stringify(OTHER)),
          },
        ];
        for (const { way, ask } of ways) {
          const v = await view(ask);
          s.note(`2. own1 GET /api/patients/p1/audit with ${way}`, v.result, v.want);
        }

        // 3. Seven views, seven rows, all own1's in c1.
        s.note("3. events", await events(db), Array.from({ length: 7 }, () => auditOpened("c1", "own1", "p1")));

        s.verify("AV5, steps 1 to 3");
      }),
    ONE_SERVER_MS,
  );

  it(
    "AV6: while the view's row can't be written the owner gets 503 access_not_recorded with no-store, no data and no row, and 403, 401 and 404 keep their order; a read that fails after the insert is a 500 that keeps no row; the log names the SQLSTATE and no patient",
    () =>
      withCleanup(async (defer) => {
        // Done-when 3 (D4, D6). One server; AE5's four ways of breaking the
        // insert, each repaired before the next, then (e) a broken read. On
        // main the first break's control request is 404: there is no route.
        const db = await fixtureDb(defer, "av6");
        const cookie = await cookiesFor(db);
        const server = await startOn(db, defer);

        const s = steps();
        let first = true;
        for (const b of BREAKS) {
          const at = (step: number, label: string) => `${b.name}, ${step}. ${label}`;

          // 1. Control: 200 and one row.
          const rowsBefore = await countIn(db, "audit_events");
          const control = await call(server, "GET", VIEW("p1"), cookie.own1);
          if (first) {
            expect({ status: control.status, body: told(control).body.slice(0, 120) }, at(1, "control: own1 GET /api/patients/p1/audit")).toMatchObject({
              status: 200,
            });
            first = false;
          }
          s.note(at(1, "control: own1 GET /api/patients/p1/audit"), control.status, 200);
          s.note(at(1, "control: one row more"), await countIn(db, "audit_events"), typeof rowsBefore === "number" ? rowsBefore + 1 : rowsBefore);

          // 2. Break, and count.
          const logMark = server.log().length;
          await db.query(b.sql);
          const rowsAtBreak = await countIn(db, b.table);

          // 3. Refused, with nothing in the body but the error.
          const refusedView = await call(server, "GET", VIEW("p1"), cookie.own1);
          s.note(at(3, "own1 GET /api/patients/p1/audit"), { ...shape(refusedView), raw: told(refusedView).body }, { ...REFUSED, raw: REFUSED_BODY });

          // 4. The order is kept.
          s.note(at(4, "th1 GET /api/patients/p1/audit"), shape(await call(server, "GET", VIEW("p1"), cookie.th1)), FORBIDDEN);
          s.note(at(4, "no cookie: GET /api/patients/p1/audit"), shape(await call(server, "GET", VIEW("p1"), null)), SIGNED_OUT);
          s.note(at(4, "own1 GET /api/patients/nope/audit"), shape(await call(server, "GET", VIEW("nope"), cookie.own1)), NOT_FOUND);

          // 5. Nothing was written while it was broken.
          s.note(at(5, `rows in ${b.table}`), await countIn(db, b.table), rowsAtBreak);

          // 6. The log says why.
          const line = await logLine(() => server.log().slice(logMark), "[access]", b.code);
          s.note(at(6, `a log line since step 2 with [access] and ${b.code}`), line === null ? "none" : "found", "found");

          // 7. Repair: 200 and one row.
          for (const sql of b.repair) await db.query(sql);
          const rowsRepaired = await countIn(db, "audit_events");
          s.note(at(7, "after the repair: own1 GET /api/patients/p1/audit"), (await call(server, "GET", VIEW("p1"), cookie.own1)).status, 200);
          s.note(at(7, "one row more"), await countIn(db, "audit_events"), typeof rowsRepaired === "number" ? rowsRepaired + 1 : rowsRepaired);
        }

        // (e) The read fails after the insert: a 500, and the row rolls back with it.
        await db.query(`REVOKE SELECT ON audit_events FROM mada_app`);
        const rowsAtRevoke = await countIn(db, "audit_events");
        const failedRead = await call(server, "GET", VIEW("p1"), cookie.own1);
        s.note(
          "(e) SELECT revoked: own1 GET /api/patients/p1/audit",
          { status: failedRead.status, "patient data in the body": found(failedRead.text, [P1_NAME, P1_PHONE]) },
          { status: 500, "patient data in the body": [] },
        );
        s.note("(e) rows: unchanged, the row rolled back", await countIn(db, "audit_events"), rowsAtRevoke);
        await db.query(`GRANT SELECT ON audit_events TO mada_app`);
        s.note("(e) after GRANT SELECT: own1 GET /api/patients/p1/audit", (await call(server, "GET", VIEW("p1"), cookie.own1)).status, 200);

        // Finally: no patient text anywhere in the log.
        s.note("patient data in the whole log", found(server.log(), [P1_NAME, P1_PHONE, SA_DIALOGUE]), []);

        s.verify("AV6, steps 1 to 7 for each of the four breaks, then (e) and the log");
      }),
    ONE_SERVER_MS,
  );

  it(
    "AV7: 0016_audit_reads.sql applies under a BYPASSRLS owner that isn't a superuser to a database that already has audit rows of all eight kinds, changes no row, allows audit_opened with no session, adds the patient index and grants mada_app SELECT under the unchanged clinic policy, and nothing more",
    () =>
      withCleanup(async (defer) => {
        // The upgrade path (SCOPE 1). No server; AC8's pattern. On main the
        // 0001–0015 control passes, then reading
        // migrations/0016_audit_reads.sql gives ENOENT, not "applied".
        const o = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(o.url, BEFORE_0016), `control: 0001–0015 as ${o.role}`).toEqual(applied(BEFORE_0016));

        // 1. As admin: c2, an owner, a patient and a session in each clinic
        // (c1 exists from 0002), and one row of each of the eight kinds in
        // each.
        const EIGHT: [kind: string, withSession: boolean][] = [
          ["patient_opened", false],
          ["session_opened", true],
          ["patient_created", false],
          ["diagnosis_changed", true],
          ["report_changed", true],
          ["report_sealed", true],
          ["report_unsealed", true],
          ["session_finished", true],
        ];
        await o.db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('c2', $1, $2)`, [C2_NAME, CREATED_AT]);
        for (const clinic of ["c1", "c2"]) {
          const [staff, patient, session] = [`o-${clinic}`, `p-${clinic}`, `s-${clinic}`];
          await o.db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, 'حساب قائم', NULL, $2, $3)`, [
            staff,
            `${staff}@av7.test`,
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
          await insertSession(o.db, { id: session, clinic, patient, status: "draft", token: `tok_av7_${session}`, staffId: staff });
          for (const [kind, withSession] of EIGHT) {
            await o.db.query(INSERT_EVENT, [clinic, staff, patient, kind, withSession ? session : null]);
          }
        }

        const columns = () =>
          o.db.query(
            `SELECT attname AS name, format_type(atttypid, atttypmod) AS type, attnotnull AS "notNull"
             FROM pg_attribute WHERE attrelid = 'public.audit_events'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`,
          );
        const constraintNames = async () =>
          (await o.db.query(`SELECT conname FROM pg_constraint WHERE conrelid = 'public.audit_events'::regclass ORDER BY conname`)).map(
            (r) => r.conname as string,
          );
        const before = await snapshotRows(o.db);
        const columnsBefore = await columns();
        const namesBefore = await constraintNames();
        expect(before.audit_events?.length, "setup: sixteen audit rows").toBe(16);

        // 2. 0016, as the owner.
        expect(await applyEach(o.url, [MIGRATION]), `${MIGRATION} as ${o.role}`).toEqual(applied([MIGRATION]));

        const s = steps();
        s.note("2. every table's rows after 0016: unchanged", await snapshotRows(o.db), before);
        s.note("2. audit_events' columns: unchanged", await columns(), columnsBefore);
        s.note("2. audit_events' constraint names: unchanged", await constraintNames(), namesBefore);
        s.note(
          "2. the two CHECK constraints",
          await o.db.query(
            `SELECT conname, pg_get_constraintdef(oid) AS def, convalidated AS validated
             FROM pg_constraint WHERE conrelid = 'public.audit_events'::regclass AND contype = 'c' ORDER BY conname`,
          ),
          [
            {
              conname: "audit_events_kind_check",
              def: "CHECK ((kind = ANY (ARRAY['patient_opened'::text, 'session_opened'::text, 'patient_created'::text, 'diagnosis_changed'::text, 'report_changed'::text, 'report_sealed'::text, 'report_unsealed'::text, 'session_finished'::text, 'audit_opened'::text])))",
              validated: true,
            },
            {
              conname: "audit_events_session_check",
              def: "CHECK (((kind = ANY (ARRAY['patient_opened'::text, 'patient_created'::text, 'audit_opened'::text])) = (session_id IS NULL)))",
              validated: true,
            },
          ],
        );
        s.note(
          "2. the patient index",
          (await o.db.query(`SELECT pg_get_indexdef('public.audit_events_patient_idx'::regclass) AS def`).catch((e: PgErr) => [{ def: `${e.code} ${e.message}` }]))[0]
            ?.def,
          "CREATE INDEX audit_events_patient_idx ON public.audit_events USING btree (patient_id, clinic_id, at)",
        );
        const PRIVILEGES = ["INSERT", "SELECT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
        const held: Record<string, unknown> = {};
        for (const privilege of PRIVILEGES) {
          held[privilege] = (await o.db.query(`SELECT has_table_privilege('mada_app', 'public.audit_events', $1) AS has`, [privilege]))[0].has;
        }
        s.note("2. mada_app's privileges on audit_events", held, {
          INSERT: true,
          SELECT: true,
          UPDATE: false,
          DELETE: false,
          TRUNCATE: false,
          REFERENCES: false,
          TRIGGER: false,
        });
        s.note(
          "2. mada_app's column grants on audit_events",
          (
            await o.db.query(
              `SELECT at.attname || ': ' || a.privilege_type AS grant
               FROM pg_attribute at CROSS JOIN LATERAL aclexplode(at.attacl) a
               WHERE at.attrelid = 'public.audit_events'::regclass
                 AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'mada_app')
               ORDER BY 1`,
            )
          ).map((r) => r.grant),
          [],
        );
        const [table] = await o.db.query(
          `SELECT relrowsecurity, relforcerowsecurity, pg_get_userbyid(relowner) AS owner
           FROM pg_class WHERE oid = 'public.audit_events'::regclass`,
        );
        s.note(
          "2. the table",
          { owner: table.owner, "row level security": table.relrowsecurity, forced: table.relforcerowsecurity },
          { owner: o.role, "row level security": true, forced: true },
        );
        s.note(
          "2. its policies",
          await o.db.query(
            `SELECT policyname, permissive, cmd, qual, with_check FROM pg_policies
             WHERE schemaname = 'public' AND tablename = 'audit_events' ORDER BY policyname`,
          ),
          [{ policyname: "clinic_isolation", permissive: "PERMISSIVE", cmd: "ALL", qual: POLICY_TEXT, with_check: POLICY_TEXT }],
        );
        s.note(
          "2. its triggers",
          (await o.db.query(`SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.audit_events'::regclass AND NOT tgisinternal ORDER BY 1`)).map(
            (r) => r.tgname,
          ),
          [],
        );

        // 3. As mada_app.
        const inC1 = async (statement: Statement) => outcomeOf(await asApp(o.db, "c1", [statement]));
        s.note("3. c1 context: an audit_opened row with no session", await inC1(insertEvent(["c1", "o-c1", "p-c1", "audit_opened", null])), "ok");
        s.note(
          "3. c1 context: an audit_opened row with session s-c1",
          await inC1(insertEvent(["c1", "o-c1", "p-c1", "audit_opened", "s-c1"])),
          "23514 audit_events_session_check",
        );
        s.note(
          "3. c1 context: kind audit_viewed with session s-c1",
          await inC1(insertEvent(["c1", "o-c1", "p-c1", "audit_viewed", "s-c1"])),
          "23514 audit_events_kind_check",
        );
        const all = await events(o.db);
        s.note("3. c1 context: SELECT sees exactly c1's rows", await readAsApp(o.db, "c1"), Array.isArray(all) ? all.filter((r) => r[0] === "c1") : all);
        s.note("3. no context: SELECT sees", await readAsApp(o.db, null), []);
        s.note("3. an empty app.clinic_id: SELECT sees", await readAsApp(o.db, ""), []);
        s.note("3. c1 context: UPDATE audit_events SET at = '2000-01-01'", await inC1(`UPDATE audit_events SET at = '2000-01-01'`), "42501");
        s.note("3. c1 context: DELETE FROM audit_events", await inC1(`DELETE FROM audit_events`), "42501");
        s.note("3. c1 context: TRUNCATE audit_events", await inC1(`TRUNCATE audit_events`), "42501");
        s.note("3. c1 context: a c2 row", await inC1(insertEvent(["c2", "o-c2", "p-c2", "audit_opened", null])), "42501");

        s.verify("AV7, after 0016");
      }),
    NO_SERVER_MS,
  );
});
