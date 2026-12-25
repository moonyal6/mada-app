import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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
  type TestDb,
} from "./pg/harness.mjs";

// T2–T13 of #271 (Clinic sign-up), at SQL level, written before the
// implementation, in a separate session, from the approved spec (v2). PR 271-0
// ships them with no migration and no app code, so every one is red on main by
// design, until 271a merges.
//
// What each does on main, before 0036_clinic_signup.sql exists:
//  - T2: to_regprocedure('public.signup_code_issue(text,text,text)') is NULL.
//  - T3: the founder's run passes (a control), then the first
//    signup_code_issue fails 42883 (function does not exist).
//  - T4–T7, T9, T10, T12: the fixture succeeds, then the first
//    signup_code_issue fails 42883.
//  - T8: the trigger on terms_acceptances fails 42P01.
//  - T11: the insert into signup_codes fails 42P01.
//  - T13: the older migrations apply (a control), then reading
//    migrations/0036_clinic_signup.sql throws ENOENT.
//
// The only app code imported is TERMS_VERSION, by a computed path and only
// where a completion needs it, so on main each test fails on its own SQL.
//
// "As admin" is the harness's superuser (`db.query`). "As app" is `mada_app`
// (`db.url`): one statement per connection, in autocommit. Every call of the
// two sign-up functions is made as app.
//
// Time is never slept through: a test moves rows into the past as admin. The
// helpers follow the ones in pg-login-codes.test.ts and pg-founder.test.ts,
// and nothing is shared.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TERMS_MODULE = path.join(ROOT, "lib", "terms.ts");
const FOUNDER = path.join(ROOT, "scripts", "founder.mjs");
const MIGRATION = "0036_clinic_signup.sql";

/** A test on template copies: the first one in a run also pays for the migrating server start. */
const MIGRATED_MS = SERVER_START_MS + 60_000;
/** T9: several copies, and up to 40 connections at once. */
const RACES_MS = SERVER_START_MS + 180_000;
/** A test with no server. */
const NO_SERVER_MS = 120_000;

const NOW = "2026-12-01T09:00:00.000Z";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The version the app stores. Loaded where it is needed: the module doesn't exist on main. */
const terms = async () => ((await import(/* @vite-ignore */ TERMS_MODULE)) as { TERMS_VERSION: string }).TERMS_VERSION;

type Row = Record<string, unknown>;
type Defer = (cleanup: () => unknown) => void;

type Db = {
  name: string;
  /** `mada_app` on it. */
  url: string;
  /** The admin on it. */
  ownerUrl: string;
  /** One statement as admin, on its own connection. */
  query: (sql: string, params?: unknown[]) => Promise<Row[]>;
};

/* ─── Connections ──────────────────────────────────────────────────────── */

/** Runs one statement on its own connection. */
async function runOn(connectionString: string, sql: string, params?: unknown[]): Promise<Row[]> {
  const client = new pg.Client({ connectionString, statement_timeout: 60_000 });
  await client.connect();
  try {
    return (await client.query(sql, params)).rows as Row[];
  } finally {
    await client.end();
  }
}

/** `url` with another role as its user. Trust auth locally and in CI, so no password. */
function asRole(url: string, role: string) {
  const u = new URL(url);
  u.username = role;
  u.password = "";
  return u.href;
}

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

/** The SQLSTATE, plus the constraint for 23505, and the message for anything else. */
function said(err: PgErr | null): string {
  if (err === null) return "accepted";
  if (err.code === "23505") return `${err.code} ${err.constraint}`;
  return `${err.code} ${err.message}`;
}

/* ─── Databases ────────────────────────────────────────────────────────── */

/** The one database a server migrates in this file; every migrated database is a copy of it. */
let template: Promise<TestDb> | undefined;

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

/** A copy of the migrated database: schema, grants, policies, c1 and the demo rows, no account. */
async function migratedDb(defer: Defer, tag: string): Promise<Db> {
  const db = await migratedTemplate();
  const admin = testDatabaseUrl();
  const name = `${db.name}_${tag}`;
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
  defer(() => runOn(admin, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
  const withName = (url: string) => {
    const u = new URL(url);
    u.pathname = `/${name}`;
    return u.href;
  };
  const ownerUrl = withName(db.ownerUrl);
  return { name, url: withName(db.url), ownerUrl, query: (sql, params) => runOn(ownerUrl, sql, params) };
}

/* ─── The two functions, as app ────────────────────────────────────────── */

const hashOf = (hexChar: string) => hexChar.repeat(64);
const HA = hashOf("a");
const HB = hashOf("b");
const HC = hashOf("c");
const HD = hashOf("d");
/** One of 256 distinct hashes, for the races. */
const hashNo = (i: number) => i.toString(16).padStart(2, "0").repeat(32);

const IP = "198.51.100.1";

const ISSUE = "SELECT signup_code_issue($1, $2, $3) AS outcome";
const COMPLETE = "SELECT signup_complete($1, $2, $3, $4, $5, $6, $7, $8) AS outcome";

type IssueArgs = [email: string | null, ip: string | null, codeHash: string | null];

/** One statement as app. A failure says which call it was and keeps the SQLSTATE: on main that is 42883. */
async function asApp(db: { url: string }, label: string, sql: string, params: unknown[]): Promise<unknown> {
  try {
    const rows = await runOn(db.url, sql, params);
    if (rows.length !== 1) throw new Error(`returned ${rows.length} rows, not 1`);
    return rows[0].outcome;
  } catch (e) {
    const err = e as PgErr;
    throw new Error(`${label} failed: ${err.code} ${err.message}`);
  }
}

/** signup_code_issue as app: `issued` or `limited`. */
const issue = (db: { url: string }, ...args: IssueArgs) => asApp(db, "signup_code_issue", ISSUE, args);

type Signup = {
  email: string;
  ip: string;
  hash: string;
  clinicId: string;
  clinicName: string;
  staffId: string;
  ownerName: string;
};

const newId = (prefix: string) => `${prefix}${randomBytes(6).toString("hex")}`;

const CLINIC_NAME = "عيادة التسجيل الجديدة";
const OWNER_NAME = "مالكة العيادة الجديدة";

/** A completion with fresh ids; `over` replaces what a test is about. */
const signup = (email: string, hash: string, over: Partial<Signup> = {}): Signup => ({
  email,
  ip: IP,
  hash,
  clinicId: newId("c"),
  clinicName: CLINIC_NAME,
  staffId: newId("u"),
  ownerName: OWNER_NAME,
  ...over,
});

const paramsOf = (s: Signup, version: string): (string | null)[] => [
  s.email,
  s.ip,
  s.hash,
  s.clinicId,
  s.clinicName,
  s.staffId,
  s.ownerName,
  version,
];

/** signup_complete as app: `created`, `invalid` or `blocked`. */
async function complete(db: { url: string }, s: Signup): Promise<unknown> {
  return asApp(db, `signup_complete(${s.email})`, COMPLETE, paramsOf(s, await terms()));
}

/* ─── Reading and ageing rows, as admin ────────────────────────────────── */

type Snapshot = Record<string, Row[]>;

/** Every row of every table in `public`, as jsonb. */
async function snapshot(db: Db): Promise<Snapshot> {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    const tables = await client.query(
      `SELECT table_name AS name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`,
    );
    const out: Snapshot = {};
    for (const { name } of tables.rows as { name: string }[]) {
      const res = await client.query(`SELECT to_jsonb(t) AS r FROM public."${name}" t ORDER BY to_jsonb(t)::text`);
      out[name] = res.rows.map((x) => x.r as Row);
    }
    return out;
  } finally {
    await client.end();
  }
}

/** The rows of `from` that `other` lacks, by table; a table with none is left out. */
function only(from: Snapshot, other: Snapshot): Snapshot {
  const out: Snapshot = {};
  for (const [table, rows] of Object.entries(from)) {
    const left = (other[table] ?? []).map((r) => JSON.stringify(r));
    const extra = rows.filter((r) => {
      const at = left.indexOf(JSON.stringify(r));
      if (at < 0) return true;
      left.splice(at, 1);
      return false;
    });
    if (extra.length) out[table] = extra;
  }
  return out;
}

const difference = (before: Snapshot, after: Snapshot) => ({ added: only(after, before), removed: only(before, after) });
const counts = (s: Snapshot) => Object.fromEntries(Object.entries(s).map(([t, rows]) => [t, rows.length]));

/** The tables a sign-up creates rows in (D8), and the event tables of a clinic. */
const CREATION_TABLES = [
  "clinics",
  "staff",
  "memberships",
  "subscriptions",
  "subscription_events",
  "seat_limit_events",
  "terms_acceptances",
  "auth_sessions",
  "staff_events",
  "audit_events",
  "clinic_profiles",
];

async function created(db: Db): Promise<Snapshot> {
  const all = await snapshot(db);
  return Object.fromEntries(CREATION_TABLES.map((t) => [t, all[t] ?? []]));
}

const ageCodes = (db: Db, by: string) =>
  db.query(`UPDATE signup_codes SET created_at = created_at - $1::interval, expires_at = expires_at - $1::interval`, [by]);

const ageEvents = (db: Db, by: string) => db.query(`UPDATE login_events SET at = at - $1::interval`, [by]);

async function eventCount(db: Db, kind: string, identifier?: string): Promise<number> {
  const [row] =
    identifier === undefined
      ? await db.query(`SELECT count(*)::int AS n FROM login_events WHERE kind = $1`, [kind])
      : await db.query(`SELECT count(*)::int AS n FROM login_events WHERE kind = $1 AND identifier = $2`, [kind, identifier]);
  return row.n as number;
}

async function unusedCodes(db: Db, email: string): Promise<number> {
  const [row] = await db.query(`SELECT count(*)::int AS n FROM signup_codes WHERE email = $1 AND used_at IS NULL`, [email]);
  return row.n as number;
}

async function rowCount(db: Db, sql: string, params: unknown[] = []): Promise<number> {
  const [row] = await db.query(`SELECT count(*)::int AS n FROM ${sql}`, params);
  return row.n as number;
}

/* ─── Accounts ─────────────────────────────────────────────────────────── */

async function insertAccount(
  db: Db,
  id: string,
  email: string,
  role: "owner" | "therapist" | null,
  { deactivated = false } = {},
) {
  await db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, $2, NULL, $3, $4)`, [
    id,
    "حساب قائم",
    email,
    NOW,
  ]);
  if (role === null) return;
  await db.query(
    `INSERT INTO memberships(staff_id, clinic_id, role, "createdAt", deactivated_at)
     VALUES ($1, 'c1', $2, $3, $4)`,
    [id, role, NOW, deactivated ? NOW : null],
  );
}

/* ─── The founder ──────────────────────────────────────────────────────── */

/** `node scripts/founder.mjs` with PATH and DATABASE_OWNER_URL only; it must exit 0. */
async function founder(db: Db, clinicName: string, ownerName: string, email: string): Promise<void> {
  if (new URL(db.ownerUrl).username === "") {
    throw new Error("TEST_DATABASE_URL names no user; the founder command is spawned with PATH only.");
  }
  const cwd = mkdtempSync(path.join(tmpdir(), "mada-founder-"));
  try {
    const ran = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [FOUNDER, "--clinic-name", clinicName, "--owner-name", ownerName, "--email", email],
        {
          cwd,
          env: { PATH: process.env.PATH ?? "", DATABASE_OWNER_URL: db.ownerUrl } as unknown as NodeJS.ProcessEnv,
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
      let stderr = "";
      child.stderr.on("data", (d) => (stderr += d));
      const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
      child.once("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stderr });
      });
    });
    expect(ran.code, `founder.mjs stderr: ${ran.stderr}`).toBe(0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

/* ─── Steps ────────────────────────────────────────────────────────────── */

/** A test's steps, each with what it gave and what the spec says; `verify` compares them all at once. */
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
    verify() {
      expect(actual).toEqual(expected);
    },
  };
}

/* ─── Races ────────────────────────────────────────────────────────────── */

/**
 * Sends every call at once, each on its own app connection, all opened first.
 * The statement timeout turns a lock that is never released into an error.
 */
async function together(db: Db, sql: string, calls: unknown[][]): Promise<unknown[]> {
  const clients = calls.map(() => new pg.Client({ connectionString: db.url, statement_timeout: 60_000 }));
  try {
    const opened = await Promise.allSettled(clients.map((c) => c.connect()));
    const refused = opened.find((o) => o.status === "rejected");
    if (refused) throw (refused as PromiseRejectedResult).reason;
    const settled = await Promise.allSettled(clients.map((c, i) => c.query(sql, calls[i])));
    return settled.map((s, i) => {
      if (s.status === "rejected") {
        const err = s.reason as PgErr;
        throw new Error(`call ${i + 1} of ${calls.length} failed: ${err.code} ${err.message}`);
      }
      return s.value.rows[0]?.outcome;
    });
  } finally {
    await Promise.allSettled(clients.map((c) => c.end()));
  }
}

function tally(outcomes: unknown[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const o of outcomes) out[String(o)] = (out[String(o)] ?? 0) + 1;
  return out;
}

const manyIps = (count: number) => Array.from({ length: count }, (_, i) => `198.51.100.${i + 1}`);
const manyEmails = (count: number) => Array.from({ length: count }, (_, i) => `new${i + 1}@clinic.test`);

/**
 * A copy for one race. As admin, every ledger insert on it takes 100 ms more:
 * the count and the insert it guards are then far enough apart that calls
 * fired together overlap for certain, not by luck, when a lock is missing.
 */
async function raceDb(defer: Defer, tag: string): Promise<Db> {
  const db = await migratedDb(defer, tag);
  await db.query(`CREATE FUNCTION public.t9_slow() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_sleep(0.1); RETURN NEW; END $$`);
  await db.query(`CREATE TRIGGER t9_slow BEFORE INSERT ON login_events FOR EACH ROW EXECUTE FUNCTION public.t9_slow()`);
  return db;
}

/** Waits until a `mada_app` call of signup_complete on `db` is waiting for a lock. */
async function waitingCompletion(db: Db): Promise<boolean> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const rows = await db.query(
      `SELECT pid FROM pg_stat_activity
       WHERE datname = $1 AND usename = $2 AND wait_event_type = 'Lock' AND query LIKE '%signup_complete%'`,
      [db.name, APP_ROLE],
    );
    if (rows.length > 0) return true;
    await sleep(50);
  }
  return false;
}

/* ─── Migrations ───────────────────────────────────────────────────────── */

const readMigration = (file: string) => readFileSync(path.join(ROOT, "migrations", file), "utf8");

/** Applies one migration the way the runner does: the file's text in one call, inside BEGIN … COMMIT. */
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

/** A fresh database owned by a new, random-named role. Cleanups run in reverse: database, then role. */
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

/** Every migration before 0036, applied in order as `url`. */
async function applyEarlier(url: string): Promise<void> {
  const files = readdirSync(path.join(ROOT, "migrations"))
    .filter((f) => f.endsWith(".sql") && f < MIGRATION)
    .sort();
  expect(files.length, "migrations before 0036").toBe(35);
  for (const file of files) {
    expect(said(await pgError(() => applyAs(url, readMigration(file)))), file).toBe("accepted");
  }
}

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("clinic sign-up at SQL level (#271)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "T2: both functions are pinned, qualified definers only mada_app may execute, the issue function looks no account up, and mada_app can't touch either new table, both forced under row-level security",
    () =>
      withCleanup(async (defer) => {
        const db = await migratedDb(defer, "t2");
        const functions = [
          {
            name: "signup_code_issue",
            signature: "public.signup_code_issue(text,text,text)",
            args: "p_email text, p_ip text, p_code_hash text",
            tables: ["signup_codes", "login_events"],
          },
          {
            name: "signup_complete",
            signature: "public.signup_complete(text,text,text,text,text,text,text,text)",
            args: "p_email text, p_ip text, p_code_hash text, p_clinic_id text, p_clinic_name text, p_staff_id text, p_owner_name text, p_terms_version text",
            tables: ["signup_codes", "login_events", "staff", "clinics", "memberships", "terms_acceptances"],
          },
        ];
        for (const f of functions) {
          const [{ oid }] = await db.query(`SELECT to_regprocedure($1)::oid::int AS oid`, [f.signature]);
          expect(oid, `to_regprocedure('${f.signature}')`).not.toBeNull();
        }

        const ALL = ["signup_codes", "login_events", "staff", "clinics", "memberships", "terms_acceptances"];
        const unqualified = new RegExp(`\\b(?:from|join|into|update)\\s+"?(?:${ALL.join("|")})\\b`, "i");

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
             CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
             LEFT JOIN pg_roles r ON r.oid = a.grantee
             WHERE p.oid = to_regprocedure($1) AND a.grantee <> p.proowner
             ORDER BY 1, 2`,
            [f.signature],
          );
          const src = (fn.prosrc as string | null) ?? "";
          expect(
            {
              named: fn.named,
              prosecdef: fn.prosecdef,
              provolatile: fn.provolatile,
              proconfig: fn.proconfig,
              result: fn.result,
              arguments: fn.arguments,
              "tables named with public.": f.tables.filter((t) => src.includes(`public.${t}`)),
              "a table named unqualified": unqualified.test(src),
              "reads of clock_timestamp": (src.match(/clock_timestamp/gi) ?? []).length,
              "grantees other than the owner": grants,
            },
            `${f.name} prosrc: ${src}`,
          ).toEqual({
            named: 1,
            prosecdef: true,
            provolatile: "v",
            proconfig: ["search_path=public, pg_temp"],
            result: "text",
            arguments: f.args,
            "tables named with public.": f.tables,
            "a table named unqualified": false,
            "reads of clock_timestamp": 1,
            "grantees other than the owner": [{ grantee: APP_ROLE, privilege: "EXECUTE" }],
          });
          if (f.name === "signup_code_issue") {
            expect(src.match(/\b(?:staff|memberships)\b/gi), "accounts named in signup_code_issue").toBeNull();
          }
        }

        const stranger = `mada_test_stranger_${randomBytes(4).toString("hex")}`;
        const adminUrl = testDatabaseUrl();
        await runOn(adminUrl, `CREATE ROLE ${stranger} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
        defer(async () => {
          await runOn(db.ownerUrl, `DROP OWNED BY ${stranger}`);
          await runOn(adminUrl, `DROP ROLE IF EXISTS ${stranger}`);
        });
        await db.query(`GRANT USAGE ON SCHEMA public TO ${stranger}`);
        const strangerUrl = asRole(db.url, stranger);
        expect({
          signup_code_issue: said(await pgError(() => runOn(strangerUrl, ISSUE, ["x@clinic.test", IP, HA]))),
          signup_complete: said(
            await pgError(() =>
              runOn(strangerUrl, COMPLETE, ["x@clinic.test", IP, HA, "c000000000000", "ع", "u000000000000", "م", "v1"]),
            ),
          ),
        }).toEqual({
          signup_code_issue: "42501 permission denied for function signup_code_issue",
          signup_complete: "42501 permission denied for function signup_complete",
        });

        const refused = steps();
        const statements: [table: string, label: string, sql: string][] = [
          ["signup_codes", "SELECT", `SELECT * FROM signup_codes`],
          [
            "signup_codes",
            "INSERT",
            `INSERT INTO signup_codes(email, code_hash, created_at, expires_at) VALUES ('x@clinic.test', '${HA}', now(), now())`,
          ],
          ["signup_codes", "UPDATE", `UPDATE signup_codes SET used_at = now()`],
          ["signup_codes", "DELETE", `DELETE FROM signup_codes`],
          ["terms_acceptances", "SELECT", `SELECT * FROM terms_acceptances`],
          [
            "terms_acceptances",
            "INSERT",
            `INSERT INTO terms_acceptances(clinic_id, staff_id, version, accepted_at) VALUES ('c1', 'x', 'v1', now())`,
          ],
          ["terms_acceptances", "UPDATE", `UPDATE terms_acceptances SET version = 'v2'`],
          ["terms_acceptances", "DELETE", `DELETE FROM terms_acceptances`],
        ];
        for (const [table, label, sql] of statements) {
          refused.note(
            `as ${APP_ROLE}: ${label} on ${table}`,
            said(await pgError(() => runOn(db.url, sql))),
            `42501 permission denied for table ${table}`,
          );
        }
        refused.verify();

        const flags = await db.query(
          `SELECT c.relname AS "table", c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
                  (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
           FROM pg_class c
           WHERE c.relnamespace = 'public'::regnamespace AND c.relname IN ('signup_codes', 'terms_acceptances')
           ORDER BY 1`,
        );
        expect(flags).toEqual([
          { table: "signup_codes", rls: true, force: true, policies: 0 },
          { table: "terms_acceptances", rls: true, force: true, policies: 1 },
        ]);
      }),
    MIGRATED_MS,
  );

  it(
    "T3: one sign-up writes exactly the founder's rows plus the terms row, with a 30-day trial",
    () =>
      withCleanup(async (defer) => {
        const email = "owner.new@clinic.test";

        // The founder's create on its own copy. It passes on main: a control.
        const byHand = await migratedDb(defer, "t3f");
        const handBefore = await snapshot(byHand);
        await founder(byHand, CLINIC_NAME, OWNER_NAME, email);
        const hand = difference(handBefore, await snapshot(byHand));
        expect(hand.removed, "founder: rows changed or removed").toEqual({});

        const db = await migratedDb(defer, "t3s");
        const before = await snapshot(db);
        expect(await issue(db, email, IP, HA)).toBe("issued");
        const s = signup(email, HA);
        expect(await complete(db, s)).toBe("created");
        const { added, removed } = difference(before, await snapshot(db));

        expect(removed, "rows changed or removed").toEqual({});
        expect(counts(added), "rows added, by table").toEqual({
          clinics: 1,
          login_events: 1,
          memberships: 1,
          seat_limit_events: 2,
          signup_codes: 1,
          staff: 1,
          subscription_events: 1,
          subscriptions: 1,
          terms_acceptances: 1,
        });

        const createdAt = added.staff[0].createdAt as string;
        expect(createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        expect(added.staff).toEqual([{ id: s.staffId, name: OWNER_NAME, phone: null, email, createdAt }]);
        expect(added.clinics).toEqual([{ id: s.clinicId, name: CLINIC_NAME, createdAt, seat_limit: 3 }]);
        expect(added.memberships).toEqual([
          { staff_id: s.staffId, clinic_id: s.clinicId, role: "owner", createdAt, deactivated_at: null },
        ]);
        expect(added.subscriptions[0]).toMatchObject({ clinic_id: s.clinicId, status: "trialing", seats: 3, plan_code: null });
        expect(added.subscription_events[0]).toMatchObject({ clinic_id: s.clinicId, cause: "clinic_created", db_role: APP_ROLE });
        expect(
          added.seat_limit_events
            .map((e) => ({ from: e.old_limit, to: e.new_limit, source: e.source, actor: e.actor, db_role: e.db_role }))
            .sort((a, b) => Number(b.to) - Number(a.to)),
        ).toEqual([
          { from: null, to: 5, source: "clinic_created", actor: APP_ROLE, db_role: APP_ROLE },
          { from: 5, to: 3, source: "clinic_created", actor: APP_ROLE, db_role: APP_ROLE },
        ]);
        expect(added.terms_acceptances[0]).toMatchObject({ clinic_id: s.clinicId, staff_id: s.staffId, version: await terms() });
        expect(added.signup_codes[0]).toMatchObject({ email, code_hash: HA });
        expect(added.signup_codes[0].used_at, "the code is used").not.toBeNull();
        expect(added.login_events[0]).toMatchObject({ kind: "signup_request", identifier: email, ip: IP });

        const [dates] = await db.query(
          `SELECT s.current_period_end =
                    (((s.current_period_start AT TIME ZONE 'Asia/Riyadh')::date + 30)::timestamp AT TIME ZONE 'Asia/Riyadh') AS "30 days",
                  date_trunc('milliseconds', t.accepted_at) = f."createdAt"::timestamptz AS "accepted when created"
           FROM subscriptions s
           JOIN terms_acceptances t ON t.clinic_id = s.clinic_id
           JOIN staff f ON f.id = t.staff_id
           WHERE s.clinic_id = $1`,
          [s.clinicId],
        );
        expect(dates).toEqual({ "30 days": true, "accepted when created": true });

        // The same tables, counts and values as the founder's, but for ids,
        // times and who wrote, and the rows only a sign-up has.
        const MASKED = /^(?:id|clinic_id|staff_id|createdAt|at|current_period_start|current_period_end|actor|db_role)$/;
        const mask = (value: unknown): unknown => {
          if (Array.isArray(value)) return value.map(mask);
          if (typeof value !== "object" || value === null) return value;
          return Object.fromEntries(
            Object.entries(value).map(([k, v]) => [k, v !== null && MASKED.test(k) ? "*" : mask(v)]),
          );
        };
        const comparable = (rows: Snapshot) =>
          Object.fromEntries(
            Object.entries(rows)
              .filter(([t]) => !["signup_codes", "login_events", "terms_acceptances"].includes(t))
              .map(([t, r]) => [t, r.map((x) => JSON.stringify(mask(x))).sort()]),
          );
        expect(comparable(added)).toEqual(comparable(hand.added));
      }),
    MIGRATED_MS,
  );

  it(
    "T4: before verification only a code row and a ledger row exist, and a wrong code adds only a failure",
    () =>
      withCleanup(async (defer) => {
        const db = await migratedDb(defer, "t4");
        const email = "pending@clinic.test";
        const before = await snapshot(db);
        expect(await issue(db, email, IP, HA)).toBe("issued");
        const issued = await snapshot(db);
        const first = difference(before, issued);
        expect(first.removed).toEqual({});
        expect(counts(first.added)).toEqual({ login_events: 1, signup_codes: 1 });
        expect(first.added.login_events[0]).toMatchObject({ kind: "signup_request", identifier: email, ip: IP });
        expect(first.added.signup_codes[0]).toMatchObject({ email, code_hash: HA, used_at: null });

        expect(await complete(db, signup(email, HB))).toBe("invalid");
        const second = difference(issued, await snapshot(db));
        expect(second.removed).toEqual({});
        expect(counts(second.added)).toEqual({ login_events: 1 });
        expect(second.added.login_events[0]).toMatchObject({ kind: "signup_failure", identifier: email, ip: IP });
      }),
    MIGRATED_MS,
  );

  it(
    "T5: an expired, reused, replaced or another email's code is invalid and creates nothing, and the newest code still works at 9 minutes 50 seconds",
    () =>
      withCleanup(async (defer) => {
        const db = await migratedDb(defer, "t5");
        const s = steps();
        /** A completion that must change none of the creation tables. */
        const refused = async (label: string, email: string, hash: string) => {
          const before = await created(db);
          s.note(label, await complete(db, signup(email, hash)), "invalid");
          s.note(`${label}: creates nothing`, difference(before, await created(db)), { added: {}, removed: {} });
        };

        s.note("issue for expiry", await issue(db, "expired@clinic.test", IP, HA), "issued");
        await ageCodes(db, "10 minutes 1 second");
        await refused("a code aged 10 minutes 1 second", "expired@clinic.test", HA);

        s.note("issue for reuse", await issue(db, "reused@clinic.test", IP, HB), "issued");
        s.note("first use", await complete(db, signup("reused@clinic.test", HB)), "created");
        // The account moves to another email, so only the used code can refuse.
        await db.query(`UPDATE staff SET email = 'moved@clinic.test' WHERE email = 'reused@clinic.test'`);
        await refused("the used code again", "reused@clinic.test", HB);

        s.note("issue for one email", await issue(db, "mine@clinic.test", IP, HA), "issued");
        await refused("another email's code", "theirs@clinic.test", HA);

        s.note("issue, older", await issue(db, "twice@clinic.test", IP, HC), "issued");
        s.note("issue, newer", await issue(db, "twice@clinic.test", IP, HD), "issued");
        await refused("the older code", "twice@clinic.test", HC);

        await ageCodes(db, "9 minutes 50 seconds");
        s.note("the newest code, aged 9 minutes 50 seconds", await complete(db, signup("twice@clinic.test", HD)), "created");
        s.verify();
      }),
    MIGRATED_MS,
  );

  it(
    "T6: an email any account holds is invalid with the correct code as with a wrong one, records a failure and creates nothing",
    () =>
      withCleanup(async (defer) => {
        const db = await migratedDb(defer, "t6");
        const accounts = [
          { id: "own1", email: "owner@clinic.test", role: "owner" as const, deactivated: false },
          { id: "th1", email: "therapist@clinic.test", role: "therapist" as const, deactivated: false },
          { id: "th2", email: "left@clinic.test", role: "therapist" as const, deactivated: true },
          { id: "no1", email: "nomember@clinic.test", role: null, deactivated: false },
        ];
        for (const a of accounts) await insertAccount(db, a.id, a.email, a.role, { deactivated: a.deactivated });

        const s = steps();
        for (const a of accounts) {
          s.note(`${a.email}: issue`, await issue(db, a.email, IP, HA), "issued");
          const before = await created(db);
          s.note(`${a.email}: wrong code`, await complete(db, signup(a.email, HB)), "invalid");
          s.note(`${a.email}: failures after it`, await eventCount(db, "signup_failure", a.email), 1);
          s.note(`${a.email}: correct code`, await complete(db, signup(a.email, HA)), "invalid");
          s.note(`${a.email}: failures after it`, await eventCount(db, "signup_failure", a.email), 2);
          s.note(`${a.email}: rows created`, difference(before, await created(db)), { added: {}, removed: {} });
        }

        s.note("control: issue for an unused email", await issue(db, "unused@clinic.test", IP, HA), "issued");
        s.note("control: its completion", await complete(db, signup("unused@clinic.test", HA)), "created");
        s.verify();
      }),
    MIGRATED_MS,
  );

  it(
    "T7: an account made for the email between issue and completion, by the founder or by an insert still uncommitted, makes it invalid; after that insert rolls back it is created",
    () =>
      withCleanup(async (defer) => {
        const db = await migratedDb(defer, "t7");

        // (a) founder.mjs takes the email.
        const taken = "raced@clinic.test";
        expect(await issue(db, taken, IP, HA)).toBe("issued");
        const clinicsBefore = await rowCount(db, "clinics");
        await founder(db, "عيادة المؤسس", "مالك المؤسس", taken);
        const afterFounder = await created(db);
        expect(await complete(db, signup(taken, HA))).toBe("invalid");
        expect(difference(afterFounder, await created(db))).toEqual({ added: {}, removed: {} });
        expect(await rowCount(db, "staff WHERE email = $1", [taken])).toBe(1);
        expect(await rowCount(db, "clinics"), "one clinic more, the founder's").toBe(clinicsBefore + 1);

        // (b) an uncommitted insert, committed and then rolled back.
        for (const [end, email, outcome] of [
          ["COMMIT", "held@clinic.test", "invalid"],
          ["ROLLBACK", "released@clinic.test", "created"],
        ] as const) {
          expect(await issue(db, email, IP, HA)).toBe("issued");
          const before = await created(db);
          const holder = new pg.Client({ connectionString: db.ownerUrl });
          await holder.connect();
          try {
            await holder.query("BEGIN");
            await holder.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, $2, NULL, $3, $4)`, [
              `hold_${end.toLowerCase()}`,
              "حساب معلق",
              email,
              NOW,
            ]);
            // Settled into a value, so a failure can't go unhandled while we wait.
            const running = complete(db, signup(email, HA)).then(
              (value) => ({ value }),
              (error: Error) => ({ error: error.message }),
            );
            const waited = await waitingCompletion(db);
            await holder.query(end);
            expect({ waited, result: await running }, `${end}: the completion`).toEqual({
              waited: true,
              result: { value: outcome },
            });
          } finally {
            await holder.end();
          }
          if (end === "COMMIT") {
            const { added, removed } = difference(before, await created(db));
            expect(removed).toEqual({});
            expect(counts(added), "only the other transaction's account").toEqual({ staff: 1 });
          }
        }
      }),
    MIGRATED_MS,
  );

  it(
    "T8: a failure part way leaves no row and the code unused, and it is not taken for a used email",
    () =>
      withCleanup(async (defer) => {
        const db = await migratedDb(defer, "t8");
        await db.query(`CREATE FUNCTION public.t8_fail() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 't8 injected failure'; END $$`);
        await db.query(`CREATE TRIGGER t8_fail BEFORE INSERT ON terms_acceptances FOR EACH ROW EXECUTE FUNCTION public.t8_fail()`);

        const email = "atomic@clinic.test";
        expect(await issue(db, email, IP, HA)).toBe("issued");
        const issued = await snapshot(db);
        const version = await terms();
        const call = (s: Signup) => pgError(() => runOn(db.url, COMPLETE, paramsOf(s, version)));

        expect(said(await call(signup(email, HA)))).toBe("P0001 t8 injected failure");
        expect(difference(issued, await snapshot(db)), "after the failed call").toEqual({ added: {}, removed: {} });
        expect(await unusedCodes(db, email)).toBe(1);

        await db.query(`DROP TRIGGER t8_fail ON terms_acceptances`);
        // Another unique violation than the email's: it raises too.
        expect(said(await call(signup(email, HA, { clinicId: "c1" })))).toBe("23505 clinics_pkey");
        expect(difference(issued, await snapshot(db)), "after the repeated clinic id").toEqual({ added: {}, removed: {} });
        expect(await unusedCodes(db, email)).toBe(1);

        expect(await complete(db, signup(email, HA)), "the same code").toBe("created");
      }),
    MIGRATED_MS,
  );

  it(
    "T9: 3 code requests per email and 20 per address, 5 failures per email and 20 per address, also when the calls arrive together",
    () =>
      withCleanup(async (defer) => {
        const s = steps();

        // One after another.
        const perEmail = await migratedDb(defer, "t9a");
        for (let i = 1; i <= 3; i++) {
          s.note(`request ${i} for one email`, await issue(perEmail, "cap@clinic.test", `198.51.100.${i}`, hashNo(i)), "issued");
        }
        s.note("the 4th", await issue(perEmail, "cap@clinic.test", "198.51.100.4", HA), "limited");
        s.note("requests recorded", await eventCount(perEmail, "signup_request", "cap@clinic.test"), 3);

        const perAddress = await migratedDb(defer, "t9b");
        const emails = manyEmails(21);
        const first: unknown[] = [];
        for (let i = 0; i < 20; i++) first.push(await issue(perAddress, emails[i], IP, hashNo(i)));
        s.note("20 requests from one address", tally(first), { issued: 20 });
        s.note("the 21st", await issue(perAddress, emails[20], IP, HA), "limited");
        s.note("requests recorded", await eventCount(perAddress, "signup_request"), 20);

        const failEmail = await migratedDb(defer, "t9c");
        s.note("issue", await issue(failEmail, "fail@clinic.test", IP, HA), "issued");
        for (let i = 1; i <= 5; i++) {
          s.note(
            `failure ${i} for one email`,
            await complete(failEmail, signup("fail@clinic.test", HB, { ip: `198.51.100.${i}` })),
            "invalid",
          );
        }
        s.note("the correct code", await complete(failEmail, signup("fail@clinic.test", HA)), "blocked");
        await ageEvents(failEmail, "15 minutes 1 second");
        s.note("the correct code, 15 minutes 1 second later", await complete(failEmail, signup("fail@clinic.test", HA)), "created");

        const failAddress = await migratedDb(defer, "t9d");
        const wrong: unknown[] = [];
        for (const email of manyEmails(20)) wrong.push(await complete(failAddress, signup(email, HB)));
        s.note("20 failures from one address", tally(wrong), { invalid: 20 });
        s.note("issue for another email", await issue(failAddress, "other@clinic.test", "198.51.100.9", HA), "issued");
        s.note("its correct code from that address", await complete(failAddress, signup("other@clinic.test", HA)), "blocked");
        await ageEvents(failAddress, "15 minutes 1 second");
        s.note("15 minutes 1 second later", await complete(failAddress, signup("other@clinic.test", HA)), "created");

        // All at once.
        const version = await terms();

        const r1 = await raceDb(defer, "t9e");
        s.note(
          "12 issues for one email from 12 addresses",
          tally(await together(r1, ISSUE, manyIps(12).map((ip, i) => ["race@clinic.test", ip, hashNo(i)]))),
          { issued: 3, limited: 9 },
        );
        s.note("unused codes", await unusedCodes(r1, "race@clinic.test"), 1);

        const r2 = await raceDb(defer, "t9f");
        s.note(
          "40 issues from one address for 40 emails",
          tally(await together(r2, ISSUE, manyEmails(40).map((email, i) => [email, IP, hashNo(i)]))),
          { issued: 20, limited: 20 },
        );

        const r3 = await raceDb(defer, "t9g");
        s.note(
          "10 wrong completions for one email from 10 addresses",
          tally(
            await together(
              r3,
              COMPLETE,
              manyIps(10).map((ip) => paramsOf(signup("race@clinic.test", HB, { ip }), version)),
            ),
          ),
          { invalid: 5, blocked: 5 },
        );

        const r4 = await raceDb(defer, "t9h");
        s.note(
          "40 wrong completions from one address for 40 emails",
          tally(await together(r4, COMPLETE, manyEmails(40).map((email) => paramsOf(signup(email, HB), version)))),
          { invalid: 20, blocked: 20 },
        );
        s.verify();
      }),
    RACES_MS,
  );

  it(
    "T10: sign-up's caps and login's caps don't count each other",
    () =>
      withCleanup(async (defer) => {
        const db = await migratedDb(defer, "t10");
        await insertAccount(db, "own1", "first@clinic.test", "owner");
        await insertAccount(db, "own2", "second@clinic.test", "owner");
        const s = steps();

        const loginIssue = (email: string, hash: string) =>
          asApp(db, "login_code_issue", "SELECT login_code_issue($1, $2, $3) AS outcome", [email, IP, hash]);
        const loginCheck = (email: string, hash: string) =>
          asApp(db, "login_code_check", "SELECT outcome FROM login_code_check($1, $2, $3)", [email, IP, hash]);

        // Sign-up's caps used up.
        const a = "first@clinic.test";
        for (let i = 1; i <= 3; i++) s.note(`sign-up request ${i}`, await issue(db, a, IP, hashNo(i)), "issued");
        s.note("sign-up request 4", await issue(db, a, IP, HA), "limited");
        for (let i = 1; i <= 5; i++) s.note(`sign-up failure ${i}`, await complete(db, signup(a, HB)), "invalid");
        s.note("sign-up, blocked", await complete(db, signup(a, hashNo(3))), "blocked");
        s.note("login still issues", await loginIssue(a, HC), "issued");
        s.note("login still accepts the code", await loginCheck(a, HC), "ok");

        // And the reverse.
        const b = "second@clinic.test";
        for (let i = 1; i <= 3; i++) s.note(`login request ${i}`, await loginIssue(b, hashNo(i)), "issued");
        s.note("login request 4", await loginIssue(b, HA), "limited");
        for (let i = 1; i <= 5; i++) s.note(`login failure ${i}`, await loginCheck(b, HB), "invalid");
        s.note("login, blocked", await loginCheck(b, hashNo(3)), "blocked");
        s.note("sign-up still issues", await issue(db, b, IP, HD), "issued");
        // The account moves away, so sign-up can accept its code.
        await db.query(`UPDATE staff SET email = 'moved@clinic.test' WHERE email = $1`, [b]);
        s.note("sign-up still accepts the code", await complete(db, signup(b, HD)), "created");
        s.verify();
      }),
    MIGRATED_MS,
  );

  it(
    "T11: each function prunes rows older than 24 hours, and every bad argument is 22023 with a fixed message and writes nothing",
    () =>
      withCleanup(async (defer) => {
        const db = await migratedDb(defer, "t11");

        const addOld = async (email: string, age: string) => {
          await db.query(
            `INSERT INTO signup_codes(email, code_hash, created_at, expires_at)
             VALUES ($1, $2, now() - $3::interval, now() - $3::interval + interval '10 minutes')`,
            [email, HC, age],
          );
          for (const kind of ["signup_request", "signup_failure"]) {
            await db.query(`INSERT INTO login_events(kind, identifier, ip, at) VALUES ($1, $2, $3, now() - $4::interval)`, [
              kind,
              email,
              IP,
              age,
            ]);
          }
        };
        const left = async (email: string) => ({
          codes: await rowCount(db, "signup_codes WHERE email = $1", [email]),
          events: await rowCount(db, "login_events WHERE identifier = $1", [email]),
        });

        for (const [name, run] of [
          ["signup_code_issue", () => issue(db, "trigger1@clinic.test", IP, HA)],
          ["signup_complete", () => complete(db, signup("trigger2@clinic.test", HB))],
        ] as const) {
          await addOld(`old.${name}@clinic.test`, "24 hours 1 second");
          await addOld(`recent.${name}@clinic.test`, "23 hours");
          await run();
          expect({ old: await left(`old.${name}@clinic.test`), recent: await left(`recent.${name}@clinic.test`) }, name).toEqual(
            { old: { codes: 0, events: 0 }, recent: { codes: 1, events: 2 } },
          );
        }

        // Live codes, so a missing check would get through.
        const good = "args@clinic.test";
        expect(await issue(db, good, IP, HA)).toBe("issued");
        const notLower = "Args.Upper@clinic.test";
        const noAt = "args.clinic.test";
        for (const email of [notLower, noAt]) {
          await db.query(
            `INSERT INTO signup_codes(email, code_hash, created_at, expires_at)
             VALUES ($1, $2, now(), now() + interval '10 minutes')`,
            [email, HA],
          );
        }
        const version = await terms();
        const before = await snapshot(db);

        const badEmails: [string, string | null][] = [
          ["a NULL email", null],
          ["an empty email", ""],
          ["an email that isn't lower-case", notLower],
          ["an email with no @", noAt],
          ["an email with a space", "a rgs@clinic.test"],
        ];
        const badIps: [string, string | null][] = [
          ["a NULL address", null],
          ["an empty address", ""],
        ];
        const badHashes: [string, string | null][] = [
          ["a NULL hash", null],
          ["an empty hash", ""],
          ["63 characters", "a".repeat(63)],
          ["upper-case hex", "A".repeat(64)],
          ["a plain code", "12345678"],
        ];

        const issueCases: [string, IssueArgs][] = [
          ...badEmails.map(([label, v]): [string, IssueArgs] => [label, [v, IP, HA]]),
          ...badIps.map(([label, v]): [string, IssueArgs] => [label, [good, v, HA]]),
          ...badHashes.map(([label, v]): [string, IssueArgs] => [label, [good, IP, v]]),
        ];

        const base = paramsOf(signup(good, HA), version);
        const withArg = (i: number, v: string | null) => base.map((x, j) => (j === i ? v : x));
        const names = ["clinic id", "clinic name", "staff id", "owner name", "terms version"];
        const completeCases: [string, (string | null)[]][] = [
          ...badEmails.map(([label, v]): [string, (string | null)[]] => [label, withArg(0, v)]),
          ...badIps.map(([label, v]): [string, (string | null)[]] => [label, withArg(1, v)]),
          ...badHashes.map(([label, v]): [string, (string | null)[]] => [label, withArg(2, v)]),
          ...names.flatMap((name, i): [string, (string | null)[]][] => [
            [`a NULL ${name}`, withArg(3 + i, null)],
            [`an empty ${name}`, withArg(3 + i, "")],
          ]),
          ...[4, 6].flatMap((i): [string, (string | null)[]][] => [
            [`argument ${i + 1}: a leading space`, withArg(i, " اسم")],
            [`argument ${i + 1}: a trailing space`, withArg(i, "اسم ")],
            [`argument ${i + 1}: 101 characters`, withArg(i, "س".repeat(101))],
          ]),
          ["a version with a space", withArg(7, "draft 1")],
          ["a version of 41 characters", withArg(7, "v".repeat(41))],
        ];

        for (const [name, sql, cases] of [
          ["signup_code_issue", ISSUE, issueCases],
          ["signup_complete", COMPLETE, completeCases],
        ] as const) {
          const codes: Record<string, string> = {};
          const messages = new Set<string>();
          const repeated: string[] = [];
          for (const [label, params] of cases) {
            const err = await pgError(() => runOn(db.url, sql, [...params]));
            codes[label] = err === null ? "accepted" : String(err.code);
            if (err === null) continue;
            messages.add(err.message);
            for (const p of params) if (p !== null && p.length > 2 && err.message.includes(p)) repeated.push(label);
          }
          expect(codes, name).toEqual(Object.fromEntries(cases.map(([label]) => [label, "22023"])));
          expect([...messages], `${name}: one fixed message`).toHaveLength(1);
          expect(repeated, `${name}: cases whose message repeats an argument`).toEqual([]);
        }

        expect(difference(before, await snapshot(db)), "nothing written").toEqual({ added: {}, removed: {} });
      }),
    MIGRATED_MS,
  );

  it(
    "T12: a terms record can't be changed or removed, and a clinic reads only its own",
    () =>
      withCleanup(async (defer) => {
        const db = await migratedDb(defer, "t12");
        const clinics: string[] = [];
        for (const email of ["a@clinic.test", "b@clinic.test"]) {
          expect(await issue(db, email, IP, HA)).toBe("issued");
          const s = signup(email, HA);
          expect(await complete(db, s)).toBe("created");
          clinics.push(s.clinicId);
        }

        expect({
          UPDATE: (await pgError(() => db.query(`UPDATE terms_acceptances SET version = 'v2'`)))?.code,
          DELETE: (await pgError(() => db.query(`DELETE FROM terms_acceptances`)))?.code,
          TRUNCATE: (await pgError(() => db.query(`TRUNCATE terms_acceptances`)))?.code,
        }).toEqual({ UPDATE: "55000", DELETE: "55000", TRUNCATE: "55000" });
        expect(await rowCount(db, "terms_acceptances")).toBe(2);

        await db.query(`GRANT SELECT ON terms_acceptances TO ${APP_ROLE}`);
        const seenByFirst = async () => {
          const client = new pg.Client({ connectionString: db.url });
          await client.connect();
          try {
            await client.query("BEGIN");
            await client.query(`SELECT set_config('app.clinic_id', $1, true)`, [clinics[0]]);
            const { rows } = await client.query(`SELECT clinic_id FROM terms_acceptances`);
            await client.query("COMMIT");
            return rows.map((r) => r.clinic_id as string).sort();
          } finally {
            await client.end();
          }
        };
        expect(await seenByFirst()).toEqual([clinics[0]]);

        // Control: with the policy opened, both are there to be seen.
        await db.query(`DROP POLICY clinic_isolation ON terms_acceptances`);
        await db.query(`CREATE POLICY clinic_isolation ON terms_acceptances FOR ALL USING (true)`);
        expect(await seenByFirst()).toEqual([...clinics].sort());
      }),
    MIGRATED_MS,
  );

  it(
    "T13: 0036 applies with a NOSUPERUSER BYPASSRLS owner over existing ledger rows, and is refused without BYPASSRLS",
    () =>
      withCleanup(async (defer) => {
        const owner = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        await applyEarlier(owner.url);
        const db: Db = owner.db;
        for (const kind of ["request", "failure"]) {
          await db.query(`INSERT INTO login_events(kind, identifier, ip, at) VALUES ($1, 'old@clinic.test', $2, now())`, [
            kind,
            IP,
          ]);
        }
        const before = await snapshot(db);
        expect(said(await pgError(() => applyAs(owner.url, readMigration(MIGRATION))))).toBe("accepted");
        const changed = difference(before, await snapshot(db));
        expect(changed, "existing rows").toEqual({ added: {}, removed: {} });
        expect(await issue(db, "new@clinic.test", IP, HA)).toBe("issued");
        expect(await complete(db, signup("new@clinic.test", HA))).toBe("created");

        const plain = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        await applyEarlier(plain.url);
        await runOn(testDatabaseUrl(), `ALTER ROLE ${plain.role} NOBYPASSRLS`);
        const refused = await pgError(() => applyAs(plain.url, readMigration(MIGRATION)));
        expect(refused?.code, refused?.message).toBe("P0001");
        expect(refused?.message).toContain(plain.role);
        const [left] = await plain.db.query(
          `SELECT to_regclass('public.signup_codes')::text AS codes, to_regclass('public.terms_acceptances')::text AS terms`,
        );
        expect(left).toEqual({ codes: null, terms: null });
      }),
    NO_SERVER_MS + MIGRATED_MS,
  );
});
