import { createHash, randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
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

// AC1–AC9 of #112 (record clinical changes), written before the
// implementation, in a separate session, from the approved spec (v2, with
// the notes of its second review). PR 112-0 ships them with no app code and
// no migration, so every one is red on main by design, until 112a merges.
// AC10 is in pg-audit-changes-client.test.ts.
//
// What each does on main, where audit_events holds only the two kinds of
// 0014, no route writes a change row, and there is no
// 0015_audit_changes.sql:
//  - AC1: step 2's create is 201, then its `changes` is [], not one
//    patient_created row.
//  - AC2: steps 1 and 2 pass (they write no row), then step 3's new rows are
//    [], not one diagnosis_changed row.
//  - AC3: step 1's first PATCH is 200 and stored, then its new rows are [].
//  - AC4: step 1's finish is 200, then its new rows are [].
//  - AC5: the first break's control is 201 and 200, then its new rows are
//    [].
//  - AC6: (a)'s first PATCH is 200 with the session, not 503
//    change_not_recorded.
//  - AC7: (a) passes (the PATCH waits, answers 200 and writes no row), then
//    (b)'s new rows are [].
//  - AC8: the 0001–0014 control passes, then reading
//    migrations/0015_audit_changes.sql gives ENOENT, not "applied".
//  - AC9: (a)'s first insert, a patient_created row, fails 23514
//    audit_events_kind_check.
//
// In each test the step that is red on main has its own `expect`, before the
// test goes on. The steps after it are noted one by one and compared all at
// once at the end, so a failure after 112a shows the whole sequence.
//
// Conventions (the spec's):
//  - `changes(db)` is, as admin, SELECT clinic_id, staff_id, patient_id,
//    kind, session_id FROM audit_events WHERE kind NOT IN ('patient_opened',
//    'session_opened') ORDER BY id, or { error: <SQLSTATE> } when the query
//    fails.
//  - A row is written [clinic, account, patient, kind, session].
//  - REFUSED is 503 {"error":"change_not_recorded"} with no-store, and its
//    raw body is exactly that text.
//  - "The four ways" a request can name another account: the query, three
//    headers, a second cookie, and JSON body fields beside the real ones.
//  - Times stay text and are compared in SQL against `dbClock` readings,
//    never as JS dates. Ids are never assumed consecutive: a rolled-back
//    insert uses one.
//  - After a request that should or shouldn't save, the stored row is read
//    as admin and compared too.
//
// "Admin" is the harness's admin URL (`db.query`, `db.ownerUrl`), a
// superuser. "As mada_app" is `db.url`, through `asApp`.
//
// The tests import no app code: everything goes through HTTP or SQL (AC8
// reads the migration files as text). The helpers are copied from
// pg-audit-events.test.ts; nothing is shared between the two files.

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** One server on a template copy: the first test in a run also pays for the migrating server start. */
const ONE_SERVER_MS = 2 * SERVER_START_MS + 120_000;
/** A test with no server. */
const NO_SERVER_MS = 120_000;

/** The fixed "createdAt" of the fixture's rows. */
const CREATED_AT = "2026-12-01T09:00:00.000Z";

const MIGRATION = "0015_audit_changes.sql";

/** The migrations before 0015, in the runner's order. */
const BEFORE_0015 = [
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
];

/** The seed's p1: its name may not reach the server log. */
const P1_NAME = "محمد عبدالله العتيبي";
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

/** The one database a server migrates in this file; every test's database but AC8's is a copy of it. */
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
async function copyOf(db: Pick<Db, "name" | "url" | "ownerUrl">, suffix: string): Promise<Db & { drop: () => Promise<unknown> }> {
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

const OWN1_NAME = "مالكة العيادة";
const TH1_NAME = "د. ليلى الحربي";

const ACCOUNTS: Account[] = [
  { id: "own1", clinic: "c1", role: "owner", name: OWN1_NAME, phone: "+966500000101" },
  { id: "th1", clinic: "c1", role: "therapist", name: TH1_NAME, phone: "+966500000102" },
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
  /** The name stamped on the row; the column's default ('') when left out. */
  therapistName?: string;
};

const insertSession = (db: Db, s: SessionRow) =>
  db.query(
    `INSERT INTO sessions(id, "patientId", status, dialogue, report, date, "handoutToken", "createdAt", "updatedAt", "finishedAt", clinic_id, staff_id, "therapistName")
     VALUES ($1, $2, $3, $4, $5, '2026-12-01', $6, $7, $7, $8, $9, $10, $11)`,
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
      s.therapistName ?? "",
    ],
  );

/**
 * A draft for c1's p1 started by th1, by SQL: empty dx and report, sealed 0
 * (the columns' defaults), and th1's name stamped on it.
 */
const insertDraft = (db: Db, id: string) =>
  insertSession(db, { id, clinic: "c1", patient: "p1", status: "draft", token: `tok_ac_${id}`, staffId: "th1", therapistName: TH1_NAME });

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
  await insertSession(db, { id: "sA", clinic: "c1", patient: "p1", status: "draft", token: "tok_ac_a", dialogue: SA_DIALOGUE, staffId: "th1" });
  await insertSession(db, { id: "sF", clinic: "c1", patient: "p2", status: "final", token: "tok_ac_f", report: SF_REPORT });
  await db.query(`INSERT INTO patients(id, name, "caseKey", "createdAt", clinic_id) VALUES ('pZ', 'مريض العيادة الثانية', 'back', $1, 'c2')`, [
    CREATED_AT,
  ]);
  await insertSession(db, { id: "sZ", clinic: "c2", patient: "pZ", status: "draft", token: "tok_ac_z" });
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
 * given, is sent as it is, as application/json. Times out rather than
 * hanging, after `timeoutMs`.
 */
async function send(
  base: string,
  method: string,
  urlPath: string,
  { headers = {}, body, timeoutMs = 15_000 }: { headers?: Record<string, string>; body?: string; timeoutMs?: number } = {},
): Promise<Answer> {
  const all: Record<string, string> = { ...headers };
  if (body !== undefined) all["content-type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(base + urlPath, { method, headers: all, body, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new Error(`${method} ${urlPath} got no response within ${timeoutMs} ms: ${(e as Error).message}`);
  }
  const text = await res.text();
  return { status: res.status, text, json: parseJson(text, res.headers.get("content-type")), cacheControl: res.headers.get("cache-control") };
}

/** A fresh X-Real-IP for each request: no two requests share an address. */
let ipCount = 0;
function nextIp(): Record<string, string> {
  ipCount++;
  return { "X-Real-IP": `10.112.${Math.floor(ipCount / 250)}.${(ipCount % 250) + 1}` };
}

/** A Cookie header for a cookie string, or none. */
const cookieHeader = (cookie: string | null): Record<string, string> => (cookie === null ? {} : { Cookie: cookie });

/**
 * One request with a fresh address, the given cookie (or none), no Origin,
 * an optional JSON body (a string is sent as it is) and optional extra
 * headers.
 */
const call = (
  server: Server,
  method: string,
  urlPath: string,
  cookie: string | null,
  body?: unknown,
  headers: Record<string, string> = {},
  timeoutMs?: number,
) =>
  send(server.base, method, urlPath, {
    headers: { ...nextIp(), ...cookieHeader(cookie), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    timeoutMs,
  });

/** An answer's status and body text. A long body (an HTML page) is cut short. */
const told = (a: Answer) => ({ status: a.status, body: a.text.length > 200 ? `${a.text.slice(0, 200)}…` : a.text });
const noStore = (a: Answer) => (a.cacheControl ?? "").includes("no-store");

/** An answer as the assertions compare it: status, the JSON body (or the text, cut short), and whether it is no-store. */
const shape = (a: Answer) => ({ status: a.status, body: a.json !== undefined ? a.json : told(a).body, "no-store": noStore(a) });
/** A JSON error answer with no-store. */
const refusal = (status: number, error: string) => ({ status, body: { error }, "no-store": true });

/** What a recorded change answers when its row can't be written (#112 D10). */
const REFUSED = refusal(503, "change_not_recorded");
const REFUSED_BODY = '{"error":"change_not_recorded"}';
/** REFUSED with its raw body. */
const REFUSED_RAW = { ...REFUSED, raw: REFUSED_BODY };
const shapeRaw = (a: Answer) => ({ ...shape(a), raw: told(a).body });
const SIGNED_OUT = refusal(401, "signed_out");

/** An answer's status and JSON body (or its text, cut short). */
const statusBody = (a: Answer) => ({ status: a.status, body: a.json !== undefined ? a.json : told(a).body });
const NOT_FOUND = { status: 404, body: { error: "not_found" } };
const NOT_DRAFT = { status: 409, body: { error: "not_draft" } };
const INVALID_JSON = { status: 400, body: { error: "invalid_json" } };
const INVALID_BODY = { status: 400, body: { error: "invalid_body" } };

/** A body that isn't JSON, sent as application/json. */
const NOT_JSON = "{not json";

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

/** The whole sessions row, as admin; a marker when there is none. */
async function sessionRow(db: Db, id: string): Promise<Row | string> {
  const rows = await db.query(`SELECT * FROM sessions WHERE id = $1`, [id]);
  return rows.length === 1 ? rows[0] : `${rows.length} sessions rows with id ${id}`;
}

/** Some columns of a sessions row, as admin; a marker when there is none. */
async function sessionFields(db: Db, id: string, columns: string[]): Promise<Row | string> {
  const row = await sessionRow(db, id);
  return typeof row === "string" ? row : Object.fromEntries(columns.map((c) => [c, row[c]]));
}

/** The invoice ids, as admin, sorted. */
const invoiceIds = async (db: Db) => (await db.query(`SELECT id FROM invoices ORDER BY id`)).map((r) => r.id as string);

/** The row count of `table` as admin, or `{ error: <SQLSTATE> }`. */
async function countIn(db: Db, table: string): Promise<number | { error: string }> {
  try {
    return (await db.query(`SELECT count(*)::int AS n FROM ${quoteIdent(table)}`))[0].n as number;
  } catch (e) {
    const err = e as PgErr;
    return { error: err.code ?? err.message };
  }
}

/** How many patients have this name, as admin. */
const patientsNamed = async (db: Db, name: string) =>
  (await db.query(`SELECT count(*)::int AS n FROM patients WHERE name = $1`, [name]))[0].n as number;

/* ─── The audit record ─────────────────────────────────────────────────── */

/** One audit_events row: [clinic, account, patient, kind, session]. */
type EventRow = [string, string, string, string, string | null];
type Changes = EventRow[] | { error: string };

const toEventRow = (r: Row): EventRow => [
  r.clinic_id as string,
  r.staff_id as string,
  r.patient_id as string,
  r.kind as string,
  r.session_id as string | null,
];

const EVENT_COLUMNS = "clinic_id, staff_id, patient_id, kind, session_id";
/** The rows #111 writes are opens, not changes. */
const NOT_AN_OPEN = `kind NOT IN ('patient_opened', 'session_opened')`;

/** Every change row, as admin, in id order; `{ error: <SQLSTATE> }` when the query fails. */
async function changes(db: Db): Promise<Changes> {
  try {
    return (await db.query(`SELECT ${EVENT_COLUMNS} FROM audit_events WHERE ${NOT_AN_OPEN} ORDER BY id`)).map(toEventRow);
  } catch (e) {
    const err = e as PgErr;
    return { error: err.code ?? err.message };
  }
}

/** The change rows added since the last call (all of them, the first time); the error when the read fails. */
function newChanges(db: Db) {
  let seen = 0;
  return async (): Promise<Changes> => {
    const now = await changes(db);
    if (!Array.isArray(now)) return now;
    const fresh = now.slice(seen);
    seen = now.length;
    return fresh;
  };
}

/** How many change rows have `at` between two `dbClock` readings; compared in SQL. */
async function changesBetween(db: Db, from: string, to: string): Promise<number> {
  const [r] = await db.query(
    `SELECT count(*)::int AS n FROM audit_events WHERE ${NOT_AN_OPEN} AND at >= $1::timestamptz AND at <= $2::timestamptz`,
    [from, to],
  );
  return r.n as number;
}

/** The one statement that writes a row, as 0014's columns; `at` is the database clock. */
const INSERT_EVENT = `INSERT INTO audit_events(clinic_id, staff_id, patient_id, kind, session_id, at) VALUES ($1, $2, $3, $4, $5, clock_timestamp())`;
const insertEvent = (row: EventRow): Statement => ({ sql: INSERT_EVENT, params: row });

/** 0014's policy, for AC5's repair. */
const CREATE_POLICY = `CREATE POLICY clinic_isolation ON audit_events FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true))`;

/** The policy's condition as pg_policies prints it. */
const POLICY_TEXT = "(clinic_id = current_setting('app.clinic_id'::text, true))";

/** The five kinds a PATCH or a finish writes, in the spec's order. */
const SESSION_KINDS = ["diagnosis_changed", "report_changed", "report_sealed", "report_unsealed", "session_finished"];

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

/* ─── Applying migrations as a chosen owner (AE7's helpers) ────────────── */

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
const OTHER_QUERY = "staffId=own1&staff_id=own1&actorId=own1&clinicId=c2";
const OTHER_HEADERS = { "X-Staff-Id": "own1", "X-Actor-Id": "own1", "X-Clinic-Id": "c2" };
const OTHER_FIELDS = { staffId: "own1", staff_id: "own1", actorId: "own1", clinicId: "c2", clinic_id: "c2", therapistName: OWN1_NAME };

/**
 * The four ways a change can name another account, on `method urlPath` with
 * `cookie`: in the query, in headers, in a second cookie, and in JSON body
 * fields beside the real ones. `ask` takes the request's real body; a request
 * with none (a finish) carries only the other account's fields in the fourth.
 */
function fourWays(
  server: Server,
  method: string,
  urlPath: string,
  cookie: string,
): { way: string; ask: (body?: Record<string, unknown>) => Promise<Answer> }[] {
  return [
    { way: `the query ?${OTHER_QUERY}`, ask: (body) => call(server, method, `${urlPath}?${OTHER_QUERY}`, cookie, body) },
    {
      way: "the headers X-Staff-Id: own1, X-Actor-Id: own1, X-Clinic-Id: c2",
      ask: (body) => call(server, method, urlPath, cookie, body, OTHER_HEADERS),
    },
    { way: "a second cookie staff_id=own1", ask: (body) => call(server, method, urlPath, `${cookie}; staff_id=own1`, body) },
    {
      way: `the JSON body fields ${Object.keys(OTHER_FIELDS).join(", ")}`,
      ask: (body) => call(server, method, urlPath, cookie, { ...body, ...OTHER_FIELDS }),
    },
  ];
}

/** A JSON body's keys, sorted; [] when the body isn't a JSON object. */
const keysOf = (a: Answer) => (a.json !== null && typeof a.json === "object" ? Object.keys(a.json).sort() : []);

/** `json[field].id` as a string; a marker when there is none. */
const idIn = (a: Answer, field: string) =>
  String((a.json as Record<string, { id?: unknown } | undefined> | undefined)?.[field]?.id ?? `no-${field}-id`);

/** `json.session[field]`, or undefined. */
const sessionField = (a: Answer, field: string) => (a.json as { session?: Record<string, unknown> } | undefined)?.session?.[field];

/** The 17 fields the wizard's autosave sends (`draftPayload` in components/session/SessionWizard.tsx). */
const WIZARD_FIELDS = [
  "step",
  "dialogue",
  "assessment",
  "dx",
  "date",
  "sessionsCount",
  "frequency",
  "home",
  "follow",
  "pain",
  "advice",
  "planNotes",
  "selected",
  "suggestedDx",
  "report",
  "sealed",
  "sealDate",
];

/** The wizard's payload for the session in an answer; throws when the answer has no session. */
function wizardPayload(a: Answer): Record<string, unknown> {
  const session = (a.json as { session?: Record<string, unknown> } | undefined)?.session;
  if (!session || typeof session !== "object") throw new Error(`the answer has no session: ${told(a).body}`);
  return Object.fromEntries(WIZARD_FIELDS.map((f) => [f, session[f]]));
}

/* ─── A connection the test holds ──────────────────────────────────────── */

/**
 * An admin connection the test holds itself, to keep a transaction open
 * across a request. Ended by `defer`, which rolls back whatever is open.
 */
async function heldConnection(db: Db, defer: Defer) {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  let ended = false;
  const end = async () => {
    if (ended) return;
    ended = true;
    await client.end();
  };
  defer(end);
  const pid = (await client.query(`SELECT pg_backend_pid() AS pid`)).rows[0].pid as number;
  return { pid, query: (sql: string, params?: unknown[]) => client.query(sql, params), end };
}

/** Waits up to 10 s for a backend to be blocked by `holder` (pg-session-patch-finished's T5). */
async function blockedBehind(db: Db, holder: number): Promise<boolean> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const [{ n }] = await db.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`, [holder]);
    if ((n as number) >= 1) return true;
    if (Date.now() > deadline) return false;
    await sleep(100);
  }
}

/** An answer, or what the request failed with, as the assertions print it. */
const answered = (a: Answer | Error) => (a instanceof Error ? { failed: a.message } : statusBody(a));

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("the audit record of clinical changes (#112)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "AC1: creating a patient writes one patient_created row naming the signed-in account and its clinic, whatever the query, headers, a second cookie or the body say; a 401 or a 400 saves nothing and writes none",
    () =>
      withCleanup(async (defer) => {
        // Done-when 1 and 2. One server. On main step 2's create is 201 and
        // its `changes` is [].
        const db = await fixtureDb(defer, "ac1");
        const cookie = await cookiesFor(db);
        const server = await startOn(db, defer);
        const CREATE = "/api/patients";
        const created = (clinic: string, account: string, patient: string): EventRow => [clinic, account, patient, "patient_created", null];
        const patientRow = (id: string) => db.query(`SELECT name, "caseKey", clinic_id FROM patients WHERE id = $1`, [id]);

        // 1. Nothing is recorded before the first request.
        expect(await changes(db), "1. changes before any request").toEqual([]);

        // 2. One create, one row, at the time of the request.
        const before = await dbClock(db);
        const first = await call(server, "POST", CREATE, cookie.th1, { name: "مريض التدقيق", caseKey: "back" });
        const after = await dbClock(db);
        expect({ status: first.status, keys: keysOf(first) }, `2. th1 POST /api/patients: ${told(first).body}`).toEqual({
          status: 201,
          keys: ["patient"],
        });
        const firstId = idIn(first, "patient");
        const fresh = newChanges(db);
        expect(await fresh(), "2. changes after th1 POST /api/patients").toEqual([created("c1", "th1", firstId)]);

        const s = steps();
        s.note("2. change rows with at between the two clock readings", await changesBetween(db, before, after), 1);
        s.note("2. the patient row", await patientRow(firstId), [{ name: "مريض التدقيق", caseKey: "back", clinic_id: "c1" }]);

        // 3. Nothing in the request chooses the account or the clinic.
        let n = 0;
        for (const { way, ask } of fourWays(server, "POST", CREATE, cookie.th1)) {
          const name = `مريض الطريقة ${++n}`;
          const a = await ask({ name, caseKey: "back" });
          const id = idIn(a, "patient");
          s.note(`3. th1 POST /api/patients with ${way}`, a.status, 201);
          s.note(`3. new rows after ${way}`, await fresh(), [created("c1", "th1", id)]);
          s.note(`3. the patient row after ${way}`, await patientRow(id), [{ name, caseKey: "back", clinic_id: "c1" }]);
        }

        // 4. Each account's create is its own row, in its own clinic.
        const byOwner = await call(server, "POST", CREATE, cookie.own1, { name: "مريض المالكة", caseKey: "knee" });
        s.note("4. own1 POST /api/patients", byOwner.status, 201);
        s.note("4. new rows", await fresh(), [created("c1", "own1", idIn(byOwner, "patient"))]);
        const byOther = await call(server, "POST", CREATE, cookie.own2, { name: "مريض الثانية", caseKey: "neck" });
        s.note("4. own2 POST /api/patients", byOther.status, 201);
        s.note("4. new rows", await fresh(), [created("c2", "own2", idIn(byOther, "patient"))]);
        s.note("4. own2's patient row", await patientRow(idIn(byOther, "patient")), [{ name: "مريض الثانية", caseKey: "neck", clinic_id: "c2" }]);

        // 5. Signed out or malformed: nothing saved, no row.
        const patientsBefore = await countIn(db, "patients");
        const valid = { name: "مريض لن يُحفظ", caseKey: "back" };
        s.note("5. no cookie", shape(await call(server, "POST", CREATE, null, valid)), SIGNED_OUT);
        s.note("5. the unknown cookie", shape(await call(server, "POST", CREATE, UNKNOWN_SESSION_COOKIE, valid)), SIGNED_OUT);
        s.note("5. th1, a body that isn't JSON", statusBody(await call(server, "POST", CREATE, cookie.th1, NOT_JSON)), INVALID_JSON);
        s.note("5. th1, no name", statusBody(await call(server, "POST", CREATE, cookie.th1, { caseKey: "back" })), INVALID_BODY);
        s.note('5. th1, caseKey "nope"', statusBody(await call(server, "POST", CREATE, cookie.th1, { name: "مريض لن يُحفظ", caseKey: "nope" })), INVALID_BODY);
        s.note("5. the number of patients: unchanged", await countIn(db, "patients"), patientsBefore);
        s.note("5. new rows: none", await fresh(), []);

        s.verify("AC1, steps 2 to 5");
      }),
    ONE_SERVER_MS,
  );

  it(
    "AC2: a PATCH writes one row for each of the diagnosis, the report and its seal whose stored value changed, in that order, naming the signed-in account, and none when nothing recorded changed: not for the dialogue, the plan, the model's suggestion, the same values again or an empty body",
    () =>
      withCleanup(async (defer) => {
        // Done-when 1. One server; seventeen consecutive PATCHes of sD. On
        // main steps 1 and 2 pass (no row), then step 3's new rows are [].
        const db = await fixtureDb(defer, "ac2");
        const cookie = await cookiesFor(db);
        await insertDraft(db, "sD");
        const server = await startOn(db, defer);
        const SD = "/api/sessions/sD";

        type Save = { who?: "own1"; label: string; body: Record<string, unknown> | "the reply's session"; kinds: string[] };
        const sealedBody = { report: "مسودّة التقرير", sealed: true, sealDate: "١٠ ديسمبر ٢٠٢٦" };
        const SAVES: Save[] = [
          {
            label: "{dialogue, assessment, step, planNotes, selected}",
            body: {
              dialogue: "حوار",
              assessment: "تقييم",
              step: 1,
              planNotes: "ملاحظات",
              selected: { x1: { ar: "تمرين", en: "Exercise", desc: "وصف", url: "", source: "added" } },
            },
            kinds: [],
          },
          { label: "{suggestedDx: two impressions}", body: { suggestedDx: ["انطباع أ", "انطباع ب"] }, kinds: [] },
          { label: '{dx:"انطباع أ"}', body: { dx: "انطباع أ" }, kinds: ["diagnosis_changed"] },
          { label: "the reply's session sent back whole, as the wizard's 17 fields", body: "the reply's session", kinds: [] },
          { label: "{dx: a second line added}", body: { dx: "انطباع أ\nإضافة" }, kinds: ["diagnosis_changed"] },
          { label: '{dx:""}', body: { dx: "" }, kinds: ["diagnosis_changed"] },
          { label: "{report}", body: { report: "مسودّة التقرير" }, kinds: ["report_changed"] },
          { label: "{the same report, sealed:true, sealDate}", body: sealedBody, kinds: ["report_sealed"] },
          { label: "the same body again", body: sealedBody, kinds: [] },
          { label: "{sealDate: another date}", body: { sealDate: "١١ ديسمبر ٢٠٢٦" }, kinds: ["report_sealed"] },
          { label: "{report: another text} under the seal", body: { report: "نص آخر" }, kinds: ["report_changed"] },
          { label: "{sealed:false}", body: { sealed: false }, kinds: ["report_unsealed"] },
          { label: '{sealDate:""}', body: { sealDate: "" }, kinds: [] },
          {
            label: "{dx, report, sealed:true, sealDate}",
            body: { dx: "تشخيص", report: "تقرير ثانٍ", sealed: true, sealDate: "١٢ ديسمبر ٢٠٢٦" },
            kinds: ["diagnosis_changed", "report_changed", "report_sealed"],
          },
          {
            label: '{report, sealed:false, sealDate:""} (the generate button over a sealed report)',
            body: { report: "تقرير مولَّد", sealed: false, sealDate: "" },
            kinds: ["report_changed", "report_unsealed"],
          },
          { label: "{}", body: {}, kinds: [] },
          { who: "own1", label: '{dx:"من المالك"}', body: { dx: "من المالك" }, kinds: ["diagnosis_changed"] },
        ];

        /** What the stored row should hold after the saves so far. */
        const model: Record<string, unknown> = { step: 0, dialogue: "", dx: "", report: "", sealed: 0, sealDate: "", suggestedDx: [] };
        const storedNow = async () => {
          const row = await sessionFields(db, "sD", Object.keys(model));
          return typeof row === "string" ? row : { ...row, suggestedDx: JSON.parse(String(row.suggestedDx)) as unknown };
        };

        const fresh = newChanges(db);
        expect(await fresh(), "changes before the first PATCH").toEqual([]);

        const s = steps();
        let last: Answer | null = null;
        for (const [i, save] of SAVES.entries()) {
          const n = i + 1;
          const who = save.who ?? "th1";
          let body: Record<string, unknown>;
          if (save.body === "the reply's session") {
            if (last === null) throw new Error("no reply to send back");
            body = wizardPayload(last);
            s.note(`${n}. the fields sent back`, Object.keys(body).sort(), [...WIZARD_FIELDS].sort());
          } else {
            body = save.body;
          }
          for (const key of Object.keys(model)) {
            if (key in body) model[key] = key === "sealed" ? (body[key] ? 1 : 0) : body[key];
          }

          const before = await dbClock(db);
          const a = await call(server, "PATCH", SD, cookie[who], body);
          const after = await dbClock(db);
          last = a;
          const got = {
            status: a.status,
            "new rows": await fresh(),
            "change rows with at in the request's window": await changesBetween(db, before, after),
            stored: await storedNow(),
          };
          const want = {
            status: 200,
            "new rows": save.kinds.map((kind): EventRow => ["c1", who, "p1", kind, "sD"]),
            "change rows with at in the request's window": save.kinds.length,
            stored: { ...model },
          };
          const label = `${n}. ${who} PATCH /api/sessions/sD ${save.label}`;
          // Steps 1 to 3 each have their own assertion: 1 and 2 pass on main,
          // and 3 is the step that is red there.
          if (n <= 3) expect(got, label).toEqual(want);
          else s.note(label, got, want);
        }

        // No change row names another patient than its session's.
        const [joined] = await db.query(
          `SELECT count(*)::int AS rows, (count(*) FILTER (WHERE e.patient_id <> s."patientId"))::int AS mismatched
           FROM audit_events e JOIN sessions s ON s.id = e.session_id
           WHERE e.${NOT_AN_OPEN}`,
        );
        s.note(
          "change rows joined to their sessions",
          { rows: joined.rows, 'with a patient_id other than the session\'s "patientId"': joined.mismatched },
          { rows: 14, 'with a patient_id other than the session\'s "patientId"': 0 },
        );

        s.verify("AC2, steps 4 to 17");
      }),
    ONE_SERVER_MS,
  );

  it(
    "AC3: nothing in the request chooses the account of a PATCH or a finish: the row names the cookie's account whatever the query, headers, a second cookie or the body say, and a 401 or another clinic's 404 saves nothing and writes no row",
    () =>
      withCleanup(async (defer) => {
        // Done-when 2. One server. On main step 1's first PATCH is 200 and
        // stored, then its new rows are [].
        const db = await fixtureDb(defer, "ac3");
        const cookie = await cookiesFor(db);
        await insertDraft(db, "sD");
        const FINISHED = ["sE1", "sE2", "sE3", "sE4"];
        for (const id of FINISHED) await insertDraft(db, id);
        const server = await startOn(db, defer);
        const SD = "/api/sessions/sD";
        const fresh = newChanges(db);
        const STARTED_BY = { staff_id: "th1", therapistName: TH1_NAME };

        const s = steps();

        // 1. A PATCH, the four ways.
        let n = 0;
        for (const { way, ask } of fourWays(server, "PATCH", SD, cookie.th1)) {
          const dx = `تشخيص الطريقة ${++n}`;
          const a = await ask({ dx });
          const got = {
            status: a.status,
            "new rows": await fresh(),
            stored: await sessionFields(db, "sD", ["dx", "staff_id", "therapistName"]),
          };
          const want = {
            status: 200,
            "new rows": [["c1", "th1", "p1", "diagnosis_changed", "sD"]],
            stored: { dx, ...STARTED_BY },
          };
          const label = `1. th1 PATCH /api/sessions/sD {dx} with ${way}`;
          // The first one is the step that is red on main.
          if (n === 1) expect(got, label).toEqual(want);
          else s.note(label, got, want);
        }

        // 2. A finish, the four ways, each on its own draft. A finish sends
        // no body, so the fourth carries the other account's fields alone.
        n = 0;
        for (const id of FINISHED) {
          const { way, ask } = fourWays(server, "POST", `/api/sessions/${id}/finish`, cookie.th1)[n++];
          const a = await ask();
          s.note(
            `2. th1 POST /api/sessions/${id}/finish with ${way}`,
            {
              status: a.status,
              "new rows": await fresh(),
              stored: await sessionFields(db, id, ["status", "staff_id", "therapistName"]),
            },
            {
              status: 200,
              "new rows": [["c1", "th1", "p1", "session_finished", id]],
              stored: { status: "final", ...STARTED_BY },
            },
          );
        }

        // 3. Signed out, unknown and another clinic's: nothing saved, no row.
        const sdBefore = await sessionRow(db, "sD");
        const szBefore = await sessionRow(db, "sZ");
        const invoicesBefore = await invoiceIds(db);
        const FINISH_SD = `${SD}/finish`;
        s.note("3. no cookie, PATCH sD", shape(await call(server, "PATCH", SD, null, { dx: "بلا دخول" })), SIGNED_OUT);
        s.note("3. the unknown cookie, PATCH sD", shape(await call(server, "PATCH", SD, UNKNOWN_SESSION_COOKIE, { dx: "بلا دخول" })), SIGNED_OUT);
        s.note("3. no cookie, finish sD", shape(await call(server, "POST", FINISH_SD, null)), SIGNED_OUT);
        s.note("3. the unknown cookie, finish sD", shape(await call(server, "POST", FINISH_SD, UNKNOWN_SESSION_COOKIE)), SIGNED_OUT);
        s.note("3. own2 PATCH sD (c1's)", statusBody(await call(server, "PATCH", SD, cookie.own2, { dx: "غريب" })), NOT_FOUND);
        s.note("3. own2 finish sD (c1's)", statusBody(await call(server, "POST", FINISH_SD, cookie.own2)), NOT_FOUND);
        s.note("3. th1 PATCH sZ (c2's)", statusBody(await call(server, "PATCH", "/api/sessions/sZ", cookie.th1, { dx: "غريب" })), NOT_FOUND);
        s.note("3. th1 finish sZ (c2's)", statusBody(await call(server, "POST", "/api/sessions/sZ/finish", cookie.th1)), NOT_FOUND);
        s.note("3. sD's row, every column: unchanged", await sessionRow(db, "sD"), sdBefore);
        s.note("3. sZ's row, every column: unchanged", await sessionRow(db, "sZ"), szBefore);
        s.note("3. the invoices: unchanged", await invoiceIds(db), invoicesBefore);
        s.note("3. new rows: none", await fresh(), []);

        s.verify("AC3, steps 1 to 3");
      }),
    ONE_SERVER_MS,
  );

  it(
    "AC4: finishing a session writes one session_finished row naming the account that finished it and no invoice; a repeat writes neither, and a PATCH of the finished session is 409 with no row",
    () =>
      withCleanup(async (defer) => {
        // Done-when 1. One server. On main step 1's finish is 200, then its
        // new rows are [].
        const db = await fixtureDb(defer, "ac4");
        const cookie = await cookiesFor(db);
        await insertDraft(db, "sD");
        await insertDraft(db, "sD2");
        const server = await startOn(db, defer);
        const FINISH = "/api/sessions/sD/finish";
        const fresh = newChanges(db);

        // 1. One finish, one row, no invoice.
        const invoicesAtStart = (await invoiceIds(db)).length;
        const first = await call(server, "POST", FINISH, cookie.th1);
        expect(
          { status: first.status, "session.status": sessionField(first, "status") },
          `1. th1 POST /api/sessions/sD/finish: ${told(first).body}`,
        ).toEqual({ status: 200, "session.status": "final" });
        expect(await fresh(), "1. new rows after th1 finishes sD").toEqual([["c1", "th1", "p1", "session_finished", "sD"]]);

        const s = steps();
        s.note("1. invoices more", (await invoiceIds(db)).length - invoicesAtStart, 0);
        s.note("1. sD's stored status", await sessionFields(db, "sD", ["status"]), { status: "final" });

        // 2. A repeat changes nothing and records nothing.
        const again = await call(server, "POST", FINISH, cookie.th1);
        s.note(
          "2. th1 POST /api/sessions/sD/finish again",
          { status: again.status, "session.status": sessionField(again, "status") },
          { status: 200, "session.status": "final" },
        );
        s.note("2. new rows: none", await fresh(), []);
        s.note("2. invoices more since the start", (await invoiceIds(db)).length - invoicesAtStart, 0);

        // 3. The row names who finished, not who started.
        const byOwner = await call(server, "POST", "/api/sessions/sD2/finish", cookie.own1);
        s.note(
          "3. own1 POST /api/sessions/sD2/finish (th1 started it)",
          { status: byOwner.status, "session.status": sessionField(byOwner, "status") },
          { status: 200, "session.status": "final" },
        );
        s.note("3. new rows", await fresh(), [["c1", "own1", "p1", "session_finished", "sD2"]]);
        s.note("3. sD2's staff_id is still th1", await sessionFields(db, "sD2", ["staff_id", "status"]), { staff_id: "th1", status: "final" });
        s.note("3. invoices more since the start", (await invoiceIds(db)).length - invoicesAtStart, 0);

        // 4. A finished session takes no PATCH, and none is recorded.
        const sdBefore = await sessionRow(db, "sD");
        s.note(
          '4. th1 PATCH /api/sessions/sD {dx:"بعد الإنهاء"}',
          statusBody(await call(server, "PATCH", "/api/sessions/sD", cookie.th1, { dx: "بعد الإنهاء" })),
          NOT_DRAFT,
        );
        s.note("4. new rows: none", await fresh(), []);
        s.note("4. sD's row, dx included: unchanged", await sessionRow(db, "sD"), sdBefore);

        s.verify("AC4, steps 1 to 4");
      }),
    ONE_SERVER_MS,
  );

  it(
    "AC5: while the audit row can't be written, a create, a PATCH that changes the diagnosis, the report or the seal, and a finish answer 503 change_not_recorded with no-store and save nothing, for every account; a save that needs no row still answers 200, 401, 404, 400 and 409 keep their order, the pool survives, the log names the SQLSTATE and no patient or text, and after the repair the same requests save with their rows",
    () =>
      withCleanup(async (defer) => {
        // Done-when 1 (D10, D11). One server; four ways of breaking the
        // insert, each repaired before the next. On main the first break's
        // control is 201 and 200, then its new rows are [].
        const db = await fixtureDb(defer, "ac5");
        const cookie = await cookiesFor(db);
        const server = await startOn(db, defer);
        const CREATE = "/api/patients";

        const BREAKS = [
          {
            name: "a CHECK (false) constraint",
            sql: `ALTER TABLE audit_events ADD CONSTRAINT ac_refuse CHECK (false) NOT VALID`,
            code: "23514",
            table: "audit_events",
            repair: [`ALTER TABLE audit_events DROP CONSTRAINT ac_refuse`],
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

        const REFUSED_PATIENT = { name: "مريض مرفوض", caseKey: "back" };
        /** Each needs a row: the diagnosis, the diagnosis with the dialogue, the report, the seal. */
        const REFUSED_PATCHES = [
          { dx: "تشخيص مرفوض" },
          { dialogue: "حوار مرفوض", dx: "تشخيص مرفوض" },
          { report: "تقرير مرفوض" },
          { sealed: true, sealDate: "اليوم" },
        ];
        const NEVER_LOGGED = ["مريض مرفوض", "تشخيص مرفوض", "تقرير مرفوض", "حوار مرفوض", P1_NAME];

        const fresh = newChanges(db);
        expect(await fresh(), "changes before the first control").toEqual([]);

        const s = steps();

        for (const [i, b] of BREAKS.entries()) {
          const at = (step: number, label: string) => `${b.name}, ${step}. ${label}`;
          const id = `sB${i + 1}`;
          const url = `/api/sessions/${id}`;
          await insertDraft(db, id);

          // 1. Control: a create and a PATCH of the diagnosis save, with their rows.
          const control = await call(server, "POST", CREATE, cookie.th1, { name: `مريض الضبط ${i + 1}`, caseKey: "back" });
          const controlPatch = await call(server, "PATCH", url, cookie.th1, { dx: "قبل" });
          const gotControl = {
            "POST /api/patients": control.status,
            [`PATCH ${url} {dx:"قبل"}`]: controlPatch.status,
            "new rows": await fresh(),
          };
          const wantControl = {
            "POST /api/patients": 201,
            [`PATCH ${url} {dx:"قبل"}`]: 200,
            "new rows": [
              ["c1", "th1", idIn(control, "patient"), "patient_created", null],
              ["c1", "th1", "p1", "diagnosis_changed", id],
            ],
          };
          // The first control is the step that is red on main.
          if (i === 0) expect(gotControl, at(1, "control, as th1")).toEqual(wantControl);
          else s.note(at(1, "control, as th1"), gotControl, wantControl);

          // 2. Break, and take what must not change.
          const logMark = server.log().length;
          await db.query(b.sql);
          const rowsAtBreak = await countIn(db, b.table);
          const patientsAtBreak = await countIn(db, "patients");
          const invoicesAtBreak = await invoiceIds(db);
          const rowAtBreak = await sessionRow(db, id);
          s.note(at(2, `${id}'s stored dx and status once broken`), await sessionFields(db, id, ["dx", "status", "finishedAt"]), {
            dx: "قبل",
            status: "draft",
            finishedAt: null,
          });

          // 3. A create is refused and no patient is kept. Each repaired
          // break before this one left one patient of that name (step 10).
          const refusedCreate = await call(server, "POST", CREATE, cookie.th1, REFUSED_PATIENT);
          s.note(at(3, "th1 POST /api/patients"), shapeRaw(refusedCreate), REFUSED_RAW);
          s.note(at(3, `patients named ${REFUSED_PATIENT.name}: none more`), await patientsNamed(db, REFUSED_PATIENT.name), i);
          s.note(at(3, "the number of patients: unchanged"), await countIn(db, "patients"), patientsAtBreak);

          // 4. A PATCH that needs a row is refused whole, for every account.
          for (const who of ["th1", "own1"] as const) {
            for (const body of REFUSED_PATCHES) {
              const text = JSON.stringify(body);
              s.note(at(4, `${who} PATCH ${url} ${text}`), shapeRaw(await call(server, "PATCH", url, cookie[who], body)), REFUSED_RAW);
              s.note(at(4, `${id}'s row after ${who}'s ${text}: unchanged, updatedAt included`), await sessionRow(db, id), rowAtBreak);
            }
          }

          // 5. Nothing to record, nothing to refuse.
          s.note(
            at(5, `th1 PATCH ${url} {dialogue:"حوار فقط"}`),
            (await call(server, "PATCH", url, cookie.th1, { dialogue: "حوار فقط" })).status,
            200,
          );
          s.note(at(5, "the dialogue is stored"), await sessionFields(db, id, ["dialogue", "dx"]), { dialogue: "حوار فقط", dx: "قبل" });
          s.note(at(5, `th1 PATCH ${url} {}`), (await call(server, "PATCH", url, cookie.th1, {})).status, 200);
          s.note(at(5, `th1 PATCH ${url} {dx:"قبل"} (the stored value)`), (await call(server, "PATCH", url, cookie.th1, { dx: "قبل" })).status, 200);

          // 6. A finish is refused: still a draft, no invoice.
          s.note(at(6, `th1 POST ${url}/finish`), shapeRaw(await call(server, "POST", `${url}/finish`, cookie.th1)), REFUSED_RAW);
          s.note(at(6, `${id} is still a draft`), await sessionFields(db, id, ["status", "finishedAt"]), { status: "draft", finishedAt: null });
          s.note(at(6, "the invoices: unchanged"), await invoiceIds(db), invoicesAtBreak);

          // 7. Order kept: 401, then 404, then 400, then 409; a repeat finish needs no row.
          s.note(at(7, "no cookie, POST /api/patients"), shape(await call(server, "POST", CREATE, null, REFUSED_PATIENT)), SIGNED_OUT);
          s.note(at(7, `no cookie, PATCH ${url}`), shape(await call(server, "PATCH", url, null, { dx: "x" })), SIGNED_OUT);
          s.note(at(7, `no cookie, POST ${url}/finish`), shape(await call(server, "POST", `${url}/finish`, null)), SIGNED_OUT);
          for (const other of ["/api/sessions/nope", "/api/sessions/sZ"]) {
            s.note(at(7, `th1 PATCH ${other}`), statusBody(await call(server, "PATCH", other, cookie.th1, { dx: "x" })), NOT_FOUND);
            s.note(at(7, `th1 POST ${other}/finish`), statusBody(await call(server, "POST", `${other}/finish`, cookie.th1)), NOT_FOUND);
          }
          s.note(at(7, "th1 POST /api/patients, a body that isn't JSON"), statusBody(await call(server, "POST", CREATE, cookie.th1, NOT_JSON)), INVALID_JSON);
          s.note(at(7, `th1 PATCH ${url}, a body that isn't JSON`), statusBody(await call(server, "PATCH", url, cookie.th1, NOT_JSON)), INVALID_JSON);
          s.note(at(7, "th1 POST /api/patients, no name"), statusBody(await call(server, "POST", CREATE, cookie.th1, { caseKey: "back" })), INVALID_BODY);
          s.note(
            at(7, 'th1 PATCH /api/sessions/sF {dx:"x"} (finished)'),
            statusBody(await call(server, "PATCH", "/api/sessions/sF", cookie.th1, { dx: "x" })),
            NOT_DRAFT,
          );
          const repeat = await call(server, "POST", "/api/sessions/sF/finish", cookie.th1);
          s.note(
            at(7, "th1 POST /api/sessions/sF/finish (finished already)"),
            { status: repeat.status, "session.status": sessionField(repeat, "status") },
            { status: 200, "session.status": "final" },
          );

          // 8. The pool survives more refusals than it has clients.
          const repeated: number[] = [];
          for (let k = 0; k < 12; k++) repeated.push((await call(server, "PATCH", url, cookie.th1, REFUSED_PATCHES[0])).status);
          s.note(at(8, `th1 PATCH ${url} ${JSON.stringify(REFUSED_PATCHES[0])} twelve more times`), repeated, Array(12).fill(503));
          s.note(at(8, "th1 GET /api/patients"), (await call(server, "GET", CREATE, cookie.th1)).status, 200);
          s.note(at(8, `${id}'s stored dx`), await sessionFields(db, id, ["dx", "status"]), { dx: "قبل", status: "draft" });

          // 9. Nothing was written while it was broken, and the log says why
          // without a name or a text. The line is looked for in what was
          // logged since step 2 (two breaks share a SQLSTATE and the log is
          // cumulative); the strings in all of it.
          s.note(at(9, `rows in ${b.table}`), await countIn(db, b.table), rowsAtBreak);
          s.note(at(9, "the invoices"), await invoiceIds(db), invoicesAtBreak);
          const line = await logLine(() => server.log().slice(logMark), "[access]", b.code);
          s.note(at(9, `a log line since step 2 with [access] and ${b.code}`), line === null ? "none" : "found", "found");
          s.note(at(9, "patient data and refused text in the whole log"), found(server.log(), NEVER_LOGGED), []);

          // 10. Repair: the same create, PATCH and finish save, with their rows.
          for (const sql of b.repair) await db.query(sql);
          const createdAfter = await call(server, "POST", CREATE, cookie.th1, REFUSED_PATIENT);
          s.note(at(10, "after the repair: th1 POST /api/patients"), createdAfter.status, 201);
          s.note(
            at(10, `after the repair: th1 PATCH ${url} {dx:"تشخيص مرفوض"}`),
            (await call(server, "PATCH", url, cookie.th1, REFUSED_PATCHES[0])).status,
            200,
          );
          s.note(at(10, `after the repair: th1 POST ${url}/finish`), (await call(server, "POST", `${url}/finish`, cookie.th1)).status, 200);
          s.note(at(10, "new rows: three"), await fresh(), [
            ["c1", "th1", idIn(createdAfter, "patient"), "patient_created", null],
            ["c1", "th1", "p1", "diagnosis_changed", id],
            ["c1", "th1", "p1", "session_finished", id],
          ]);
          s.note(at(10, "invoices more"), (await invoiceIds(db)).length - invoicesAtBreak.length, 0);
          s.note(at(10, `${id}'s stored dx and status`), await sessionFields(db, id, ["dx", "status"]), { dx: "تشخيص مرفوض", status: "final" });
        }

        s.verify("AC5, steps 1 to 10 for each of the four breaks");
      }),
    ONE_SERVER_MS,
  );

  it(
    "AC6: one refused row refuses the whole request and keeps none of its rows, and a change that fails for another reason answers 500 and keeps no row: a failed UPDATE for a finish, a failed UPDATE for a PATCH",
    () =>
      withCleanup(async (defer) => {
        // Done-when 1. One server. On main (a)'s first PATCH is 200 with the
        // session, not 503.
        const db = await fixtureDb(defer, "ac6");
        const cookie = await cookiesFor(db);
        // All three drafts by INSERT, before any trigger: the triggers below
        // fire for the admin connection too.
        await insertDraft(db, "sD");
        await insertDraft(db, "sD2");
        await insertDraft(db, "sD3");
        const server = await startOn(db, defer);
        const SD = "/api/sessions/sD";
        const fresh = newChanges(db);
        expect(await fresh(), "changes before the first request").toEqual([]);

        // (a) The second of two rows is refused: neither is kept, nothing is saved.
        await db.query(`ALTER TABLE audit_events ADD CONSTRAINT ac_refuse_report CHECK (kind <> 'report_changed') NOT VALID`);
        const rowsAtA = await countIn(db, "audit_events");
        const sdAtA = await sessionRow(db, "sD");
        const both = await call(server, "PATCH", SD, cookie.th1, { dx: "أ", report: "ب" });
        expect(shapeRaw(both), '(a) th1 PATCH /api/sessions/sD {dx:"أ", report:"ب"} while report_changed is refused').toEqual(REFUSED_RAW);

        const s = steps();
        s.note("(a) sD's row, dx and report included: unchanged", await sessionRow(db, "sD"), sdAtA);
        s.note("(a) rows in audit_events: the diagnosis_changed row, inserted first, is not kept", await countIn(db, "audit_events"), rowsAtA);
        s.note('(a) th1 PATCH {dx:"أ"}', (await call(server, "PATCH", SD, cookie.th1, { dx: "أ" })).status, 200);
        s.note("(a) new rows", await fresh(), [["c1", "th1", "p1", "diagnosis_changed", "sD"]]);
        await db.query(`ALTER TABLE audit_events DROP CONSTRAINT ac_refuse_report`);
        s.note('(a) after the constraint is dropped: th1 PATCH {report:"ب"}', (await call(server, "PATCH", SD, cookie.th1, { report: "ب" })).status, 200);
        s.note("(a) new rows", await fresh(), [["c1", "th1", "p1", "report_changed", "sD"]]);
        s.note("(a) sD's stored dx and report", await sessionFields(db, "sD", ["dx", "report"]), { dx: "أ", report: "ب" });

        // (b) A finish whose row is refused: still a draft, no invoice.
        await db.query(`ALTER TABLE audit_events ADD CONSTRAINT ac_refuse_finish CHECK (kind <> 'session_finished') NOT VALID`);
        const invoicesAtB = await invoiceIds(db);
        s.note("(b) th1 POST /api/sessions/sD/finish while session_finished is refused", shapeRaw(await call(server, "POST", `${SD}/finish`, cookie.th1)), REFUSED_RAW);
        s.note("(b) sD is still a draft", await sessionFields(db, "sD", ["status", "finishedAt"]), { status: "draft", finishedAt: null });
        s.note("(b) the invoices: unchanged", await invoiceIds(db), invoicesAtB);
        s.note("(b) new rows: none", await fresh(), []);
        await db.query(`ALTER TABLE audit_events DROP CONSTRAINT ac_refuse_finish`);
        s.note("(b) after the constraint is dropped: th1 POST /api/sessions/sD/finish", (await call(server, "POST", `${SD}/finish`, cookie.th1)).status, 200);
        s.note("(b) new rows", await fresh(), [["c1", "th1", "p1", "session_finished", "sD"]]);
        s.note("(b) invoices more", (await invoiceIds(db)).length - invoicesAtB.length, 0);

        // (c) The change fails, not the row: a BEFORE UPDATE trigger on
        // sessions raises, so the finish's UPDATE fails. No admin UPDATE of
        // sessions runs while it is installed.
        const sd2Before = await sessionRow(db, "sD2");
        const invoicesAtC = await invoiceIds(db);
        await db.query(`
          CREATE FUNCTION mada_test_fail_finish_update() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            RAISE EXCEPTION 'finish UPDATE forced to fail by the AC6 test';
          END
          $$`);
        await db.query(
          "CREATE TRIGGER mada_test_fail_finish_update BEFORE UPDATE ON sessions FOR EACH ROW EXECUTE FUNCTION mada_test_fail_finish_update()",
        );
        s.note("(c) th1 POST /api/sessions/sD2/finish while the UPDATE fails", (await call(server, "POST", "/api/sessions/sD2/finish", cookie.th1)).status, 500);
        s.note("(c) sD2's row, every column: unchanged (a draft, finishedAt null)", await sessionRow(db, "sD2"), sd2Before);
        s.note("(c) the invoices: unchanged", await invoiceIds(db), invoicesAtC);
        s.note("(c) new rows: none (no session_finished for sD2)", await fresh(), []);
        await db.query(`DROP TRIGGER mada_test_fail_finish_update ON sessions`);
        await db.query(`DROP FUNCTION mada_test_fail_finish_update()`);
        s.note("(c) after the trigger is dropped: th1 POST /api/sessions/sD2/finish", (await call(server, "POST", "/api/sessions/sD2/finish", cookie.th1)).status, 200);
        s.note("(c) new rows", await fresh(), [["c1", "th1", "p1", "session_finished", "sD2"]]);
        s.note("(c) invoices more", (await invoiceIds(db)).length - invoicesAtC.length, 0);

        // (d) The same for a PATCH: a trigger that only raises makes the
        // UPDATE fail, after the locking read succeeds.
        const sd3Before = await sessionRow(db, "sD3");
        await db.query(`
          CREATE FUNCTION mada_test_fail_session_update() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            RAISE EXCEPTION 'session update forced to fail by the AC6 test';
          END
          $$`);
        await db.query(
          "CREATE TRIGGER mada_test_fail_session_update BEFORE UPDATE ON sessions FOR EACH ROW EXECUTE FUNCTION mada_test_fail_session_update()",
        );
        const REFUSED_DX = { dx: "لن يُحفظ" };
        s.note('(d) th1 PATCH /api/sessions/sD3 {dx:"لن يُحفظ"} while the UPDATE fails', (await call(server, "PATCH", "/api/sessions/sD3", cookie.th1, REFUSED_DX)).status, 500);
        s.note("(d) sD3's row, every column: unchanged", await sessionRow(db, "sD3"), sd3Before);
        s.note("(d) new rows: none", await fresh(), []);
        await db.query(`DROP TRIGGER mada_test_fail_session_update ON sessions`);
        await db.query(`DROP FUNCTION mada_test_fail_session_update()`);
        s.note("(d) after the trigger is dropped: the same PATCH", (await call(server, "PATCH", "/api/sessions/sD3", cookie.th1, REFUSED_DX)).status, 200);
        s.note("(d) new rows", await fresh(), [["c1", "th1", "p1", "diagnosis_changed", "sD3"]]);
        s.note("(d) sD3's stored dx", await sessionFields(db, "sD3", ["dx"]), REFUSED_DX);

        s.verify("AC6, (a) to (d)");
      }),
    ONE_SERVER_MS,
  );

  it(
    "AC7: a PATCH that waited behind another transaction compares against what that one committed: no row when the value is already stored, one row when it differs, 409 and no row behind a finish; and an open in flight doesn't block a save",
    () =>
      withCleanup(async (defer) => {
        // Done-when 1 (D3). One server; an admin connection holds each
        // transaction open, and the PATCH is seen blocked before the commit.
        // On main (a) passes, then (b)'s new rows are [].
        const db = await fixtureDb(defer, "ac7");
        const cookie = await cookiesFor(db);
        await insertDraft(db, "sD");
        await insertDraft(db, "sD2");
        const server = await startOn(db, defer);
        const held = await heldConnection(db, defer);
        const fresh = newChanges(db);
        expect(await fresh(), "changes before the first request").toEqual([]);

        /**
         * Holds `statement` open on the admin connection, sends th1's PATCH,
         * waits for it to block, commits, and gives the answer. The commit
         * runs whether or not the PATCH was seen blocked, so nothing stays
         * held.
         */
        const behind = async (statement: string, id: string, body: unknown) => {
          await held.query("BEGIN");
          await held.query(statement);
          // Not awaited yet: it has to block on the row lock the statement took.
          const pending = call(server, "PATCH", `/api/sessions/${id}`, cookie.th1, body).then(
            (a) => a,
            (e: unknown) => (e instanceof Error ? e : new Error(String(e))),
          );
          const blocked = await blockedBehind(db, held.pid);
          await held.query("COMMIT");
          return { "the PATCH blocked before the commit": blocked, answer: answered(await pending) };
        };
        const BLOCKED_200 = { "the PATCH blocked before the commit": true, status: 200 };
        const statusOf = (r: Awaited<ReturnType<typeof behind>>) => ({
          "the PATCH blocked before the commit": r["the PATCH blocked before the commit"],
          status: "status" in r.answer ? r.answer.status : r.answer,
        });

        // (a) The value it sends was committed while it waited: no change, no row.
        const a = await behind(`UPDATE sessions SET dx='من نافذة أخرى' WHERE id='sD'`, "sD", { dx: "من نافذة أخرى" });
        expect(
          { ...statusOf(a), "new rows": await fresh(), stored: await sessionFields(db, "sD", ["dx"]) },
          '(a) th1 PATCH sD {dx:"من نافذة أخرى"} behind an UPDATE that sets the same dx',
        ).toEqual({ ...BLOCKED_200, "new rows": [], stored: { dx: "من نافذة أخرى" } });

        // (b) Another value was committed while it waited: exactly one row.
        const b = await behind(`UPDATE sessions SET dx='س' WHERE id='sD'`, "sD", { dx: "ص" });
        expect(
          { ...statusOf(b), "new rows": await fresh(), stored: await sessionFields(db, "sD", ["dx"]) },
          '(b) th1 PATCH sD {dx:"ص"} behind an UPDATE that sets dx to "س"',
        ).toEqual({ ...BLOCKED_200, "new rows": [["c1", "th1", "p1", "diagnosis_changed", "sD"]], stored: { dx: "ص" } });

        const s = steps();

        // (c) A finish was committed while it waited: 409, no row, nothing saved.
        const c = await behind(
          `UPDATE sessions SET status='final', "finishedAt"='2026-12-01T00:00:00.000Z', "updatedAt"='2026-12-01T00:00:00.000Z' WHERE id='sD2'`,
          "sD2",
          { dx: "سباق" },
        );
        s.note('(c) th1 PATCH sD2 {dx:"سباق"} behind a finish', c, { "the PATCH blocked before the commit": true, answer: NOT_DRAFT });
        s.note("(c) new rows: none", await fresh(), []);
        s.note("(c) sD2's stored dx and status", await sessionFields(db, "sD2", ["dx", "status"]), { dx: "", status: "final" });

        // (d) An open in flight holds a key-share lock on sD; a save doesn't wait for it.
        await held.query("BEGIN");
        await held.query(INSERT_EVENT, ["c1", "th1", "p1", "session_opened", "sD"]);
        const during = await call(server, "PATCH", "/api/sessions/sD", cookie.th1, { dx: "أثناء الفتح" }, {}, 5_000).then(
          (ok) => ok,
          (e: unknown) => (e instanceof Error ? e : new Error(String(e))),
        );
        const rowsDuring = await fresh();
        await held.query("ROLLBACK");
        s.note(
          '(d) th1 PATCH sD {dx:"أثناء الفتح"} while an uncommitted session_opened insert for sD is held, within 5 s',
          during instanceof Error ? { failed: during.message } : { status: during.status },
          { status: 200 },
        );
        s.note("(d) new rows, read before the rollback", rowsDuring, [["c1", "th1", "p1", "diagnosis_changed", "sD"]]);
        s.note("(d) sD's stored dx", await sessionFields(db, "sD", ["dx"]), { dx: "أثناء الفتح" });
        s.note("(d) new rows after the rollback: none", await fresh(), []);

        await held.end();
        s.verify("AC7, (c) and (d)");
      }),
    ONE_SERVER_MS,
  );

  it(
    "AC8: 0015_audit_changes.sql applies under a BYPASSRLS owner that isn't a superuser to a database that already has audit rows, changes no row, and replaces the two CHECK constraints under their own names, leaving the columns, the owner, row-level security, the policy and mada_app's INSERT-only grant as they were",
    () =>
      withCleanup(async (defer) => {
        // The upgrade path (SCOPE 1). No server; AE7's pattern. On main the
        // 0001–0014 control passes, then reading
        // migrations/0015_audit_changes.sql gives ENOENT, not "applied".
        const o = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(o.url, BEFORE_0015), `control: 0001–0014 as ${o.role}`).toEqual(applied(BEFORE_0015));

        // As admin: c2, an owner, a patient and a session in each clinic
        // (c1 exists from 0002), and one open of each kind in each.
        await o.db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('c2', $1, $2)`, [C2_NAME, CREATED_AT]);
        for (const [clinic, staff, patient, session] of [
          ["c1", "o8a", "p8a", "s8a"],
          ["c2", "o8b", "p8b", "s8b"],
        ]) {
          await o.db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, 'حساب قائم', NULL, $2, $3)`, [
            staff,
            `${staff}@ac8.test`,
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
          await insertSession(o.db, { id: session, clinic, patient, status: "draft", token: `tok_ac8_${session}`, staffId: staff });
          await o.db.query(INSERT_EVENT, [clinic, staff, patient, "patient_opened", null]);
          await o.db.query(INSERT_EVENT, [clinic, staff, patient, "session_opened", session]);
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
        expect(
          { "audit_events rows": before.audit_events?.length, columns: columnsBefore.map((c) => c.name) },
          "setup: four audit rows, seven columns",
        ).toEqual({ "audit_events rows": 4, columns: ["id", "clinic_id", "staff_id", "patient_id", "kind", "session_id", "at"] });

        expect(await applyEach(o.url, [MIGRATION]), `${MIGRATION} as ${o.role}`).toEqual(applied([MIGRATION]));

        const s = steps();
        s.note("every table's rows after 0015: unchanged, audit_events' four included", await snapshotRows(o.db), before);
        s.note("audit_events' columns: the same seven", await columns(), columnsBefore);
        s.note("audit_events' constraint names: the same", await constraintNames(), namesBefore);
        s.note(
          "the two CHECK constraints",
          await o.db.query(
            `SELECT conname, pg_get_constraintdef(oid) AS def, convalidated AS validated
             FROM pg_constraint WHERE conrelid = 'public.audit_events'::regclass AND contype = 'c' ORDER BY conname`,
          ),
          [
            {
              conname: "audit_events_kind_check",
              def: "CHECK ((kind = ANY (ARRAY['patient_opened'::text, 'session_opened'::text, 'patient_created'::text, 'diagnosis_changed'::text, 'report_changed'::text, 'report_sealed'::text, 'report_unsealed'::text, 'session_finished'::text])))",
              validated: true,
            },
            {
              conname: "audit_events_session_check",
              def: "CHECK (((kind = ANY (ARRAY['patient_opened'::text, 'patient_created'::text])) = (session_id IS NULL)))",
              validated: true,
            },
          ],
        );

        const [table] = await o.db.query(
          `SELECT relrowsecurity, relforcerowsecurity, pg_get_userbyid(relowner) AS owner
           FROM pg_class WHERE oid = 'public.audit_events'::regclass`,
        );
        s.note(
          "the table",
          { owner: table.owner, "row level security": table.relrowsecurity, forced: table.relforcerowsecurity },
          { owner: o.role, "row level security": true, forced: true },
        );
        s.note(
          "its policies",
          await o.db.query(
            `SELECT policyname, permissive, cmd, qual, with_check FROM pg_policies
             WHERE schemaname = 'public' AND tablename = 'audit_events' ORDER BY policyname`,
          ),
          [{ policyname: "clinic_isolation", permissive: "PERMISSIVE", cmd: "ALL", qual: POLICY_TEXT, with_check: POLICY_TEXT }],
        );
        s.note(
          "its triggers",
          (await o.db.query(`SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.audit_events'::regclass AND NOT tgisinternal ORDER BY 1`)).map(
            (r) => r.tgname,
          ),
          [],
        );
        const PRIVILEGES = ["INSERT", "SELECT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
        const heldByApp: Record<string, unknown> = {};
        for (const privilege of PRIVILEGES) {
          heldByApp[privilege] = (await o.db.query(`SELECT has_table_privilege('mada_app', 'public.audit_events', $1) AS has`, [privilege]))[0].has;
        }
        s.note("mada_app's privileges on audit_events", heldByApp, {
          INSERT: true,
          SELECT: false,
          UPDATE: false,
          DELETE: false,
          TRUNCATE: false,
          REFERENCES: false,
          TRIGGER: false,
        });

        s.verify("AC8, after 0015");
      }),
    NO_SERVER_MS,
  );

  it(
    "AC9: mada_app can insert each of the six change kinds for its own clinic, a session kind needs a session and patient_created takes none, an unknown kind is refused, and it still can't change or remove a row or write one for another clinic",
    () =>
      withCleanup(async (defer) => {
        // The schema (review:deep). No server of its own. On main (a)'s
        // first insert, a patient_created row, fails 23514
        // audit_events_kind_check.
        const db = await fixtureDb(defer, "ac9");
        const inC1 = async (statement: Statement) => outcomeOf(await asApp(db, "c1", [statement]));
        const SIX: EventRow[] = [
          ["c1", "th1", "p1", "patient_created", null],
          ...SESSION_KINDS.map((kind): EventRow => ["c1", "th1", "p1", kind, "sA"]),
        ];

        // (a) Six valid rows, each in its own c1 transaction.
        const inserted: Record<string, string> = {};
        for (const row of SIX) inserted[row[3]] = await inC1(insertEvent(row));
        expect(inserted, "(a) as mada_app in c1's context, one row of each kind").toEqual(Object.fromEntries(SIX.map((row) => [row[3], "ok"])));

        const s = steps();

        // (b) The session check: only patient_created (and an open of a patient) has no session.
        s.note(
          "(b) patient_created with session sA",
          await inC1(insertEvent(["c1", "th1", "p1", "patient_created", "sA"])),
          "23514 audit_events_session_check",
        );
        for (const kind of SESSION_KINDS) {
          s.note(`(b) ${kind} with no session`, await inC1(insertEvent(["c1", "th1", "p1", kind, null])), "23514 audit_events_session_check");
        }

        // (c) Unknown kinds, each with a session, so the kind is the only thing wrong.
        for (const kind of ["patient_edited", "report_generated", "session_unsealed", "diagnosis_approved"]) {
          s.note(`(c) kind ${kind} with session sA`, await inC1(insertEvent(["c1", "th1", "p1", kind, "sA"])), "23514 audit_events_kind_check");
        }

        // (d) The policy, the foreign keys and the grant are as #111 left them.
        s.note("(d) c1 context, a c2 change row (own2, pZ, sZ)", await inC1(insertEvent(["c2", "own2", "pZ", "diagnosis_changed", "sZ"])), "42501");
        s.note(
          "(d) report_sealed with staff own2 (c2's)",
          await inC1(insertEvent(["c1", "own2", "p1", "report_sealed", "sA"])),
          "23503 audit_events_staff_fkey",
        );
        s.note(
          "(d) report_sealed with session sZ (c2's)",
          await inC1(insertEvent(["c1", "th1", "p1", "report_sealed", "sZ"])),
          "23503 audit_events_session_fkey",
        );
        s.note("(d) no context, a valid c1 row", outcomeOf(await asApp(db, null, [insertEvent(SIX[1])])), "42501");
        // Since #113 (0016) the role reads its clinic's rows; AV7 in
        // pg-audit-view.test.ts checks what it reads. Red on main until 113a
        // merges, by design.
        s.note("(d) SELECT count(*) FROM audit_events", await inC1(`SELECT count(*) FROM audit_events`), "ok");
        s.note("(d) UPDATE audit_events SET at = '2000-01-01'", await inC1(`UPDATE audit_events SET at = '2000-01-01'`), "42501");
        s.note("(d) DELETE FROM audit_events", await inC1(`DELETE FROM audit_events`), "42501");
        s.note("(d) TRUNCATE audit_events", await inC1(`TRUNCATE audit_events`), "42501");

        // (e) On a copy of this database, with the grant #113 will add and
        // one c2 change row added as admin: each clinic sees only its own.
        const copy = await copyOf(db, "e");
        defer(copy.drop);
        const C2_ROW: EventRow = ["c2", "own2", "pZ", "diagnosis_changed", "sZ"];
        await copy.query(`GRANT SELECT ON audit_events TO mada_app`);
        await copy.query(INSERT_EVENT, C2_ROW);
        s.note("(e) on the copy, c1 context sees (a)'s six rows", await readAsApp(copy, "c1"), SIX);
        s.note("(e) on the copy, c1 context, WHERE clinic_id = 'c2'", await readAsApp(copy, "c1", `WHERE clinic_id = 'c2'`), []);
        s.note("(e) on the copy, c2 context sees only its own", await readAsApp(copy, "c2"), [C2_ROW]);

        // (f) As admin: what is there.
        s.note("(f) changes: exactly (a)'s six rows", await changes(db), SIX);

        s.verify("AC9, (b) to (f)");
      }),
    ONE_SERVER_MS,
  );
});
