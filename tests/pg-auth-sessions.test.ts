import { randomBytes } from "node:crypto";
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
  request,
  startServer,
  testDatabaseUrl,
  withCleanup,
  type TestDb,
} from "./pg/harness.mjs";

// A1–A7 of #46 (sign-in and sign-out), at SQL level, written before the
// implementation, in a separate session, from the approved spec (v2). PR
// 46-0 ships them with no migration, so every one is red on main by design,
// until 46a merges.
//
// What each does on main, before 0006_auth_sessions.sql exists:
//  - A1: the first statement fails 42P01 (relation "auth_sessions" does not
//    exist), not 42501.
//  - A2: to_regprocedure('public.auth_session_create(text,text)') is NULL.
//  - A3, A4, A6: the fixture inserts succeed, then the first call fails
//    42883 (function auth_session_create does not exist).
//  - A5: the fixture succeeds, then the admin insert of HD fails 42P01.
//  - A7: the 0001–0005 control passes, then reading
//    migrations/0006_auth_sessions.sql throws ENOENT.
//
// "As admin" is the harness's superuser (`db.query`). "As app" is `mada_app`
// (`db.url`): one statement per connection, in autocommit, never setting
// app.clinic_id. Every call of the three functions is made as app.
//
// Time is never slept through. The database clock is the only clock, so a
// test moves rows into the past as admin ("age sessions by X", always in
// hours and minutes). The lifetime is pinned from both sides: at 719 hours
// 59 minutes a session is found, and 1 minute 1 second later it is not.
//
// The helpers follow the ones in pg-login-codes.test.ts, and nothing is
// shared. A migrated database here is a template copy of one database
// migrated once in this file, by a server start, the first time a test asks
// for one.

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** A test on template copies: the first one in a run also pays for the migrating server start. */
const MIGRATED_MS = SERVER_START_MS + 60_000;
/** A test with no server. */
const NO_SERVER_MS = 120_000;

const NOW = "2026-11-28T09:00:00.000Z";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Row = Record<string, unknown>;
type Defer = (cleanup: () => unknown) => void;

/** What the tests need of a database: the harness's TestDb, or a template copy. */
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
  const client = new pg.Client({ connectionString });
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

/**
 * What a statement did, in the terms the spec asserts: the SQLSTATE, plus
 * the constraint for 23514, 23503 and 23505, and the message for anything
 * else.
 */
function said(err: PgErr | null): string {
  if (err === null) return "accepted";
  if (err.code === "23514" || err.code === "23503" || err.code === "23505") return `${err.code} ${err.constraint}`;
  return `${err.code} ${err.message}`;
}

/* ─── Databases ────────────────────────────────────────────────────────── */

/** The one database a server migrates in this file; every migrated database is a copy of it. */
let template: Promise<TestDb> | undefined;

/**
 * A fresh database migrated (and seeded with c1 and the demo rows) by one
 * server start and GET /api/patients. Built once, by the first test that
 * needs it; a failed build fails every such test with the same error.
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
        const res = await request(server.base, "GET", "/api/patients");
        expect(
          res.status,
          `migrating start as ${APP_ROLE}, GET /api/patients: ${JSON.stringify(res.body).slice(0, 300)}`,
        ).toBe(200);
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

/** One migrated database: c1, the demo seed, and no account. `tag` keeps the copies' names apart. */
async function migratedDb(defer: Defer, tag: string): Promise<Db> {
  const db = await copyOf(await migratedTemplate(), tag);
  defer(db.drop);
  return db;
}

/* ─── Fixture ──────────────────────────────────────────────────────────── */

const STAFF = [
  { id: "s1", name: "موظف أول", phone: "+966500000001", email: "s1@clinic.test" },
  { id: "s2", name: "موظف ثان", phone: "+966500000002", email: null },
  { id: "s3", name: "موظف ثالث", phone: null, email: "s3@clinic.test" },
];

/** s3 has no membership. */
const MEMBERSHIPS = [
  { staff_id: "s1", clinic_id: "c1", role: "owner" },
  { staff_id: "s2", clinic_id: "c2", role: "therapist" },
];

const insertStaff = (db: Db, s: { id: string; name: string; phone: string | null; email: string | null }) =>
  db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, $2, $3, $4, $5)`, [
    s.id,
    s.name,
    s.phone,
    s.email,
    NOW,
  ]);

const insertMembership = (db: Db, m: { staff_id: string; clinic_id: string; role: string }) =>
  db.query(`INSERT INTO memberships(staff_id, clinic_id, role, "createdAt") VALUES ($1, $2, $3, $4)`, [
    m.staff_id,
    m.clinic_id,
    m.role,
    NOW,
  ]);

/**
 * As admin (c1 exists from 0002): clinic c2, the three accounts and the two
 * memberships. These inserts succeed on main.
 */
async function buildFixture(db: Db): Promise<void> {
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, ["c2", "عيادة الاختبار الثانية", NOW]);
  for (const s of STAFF) await insertStaff(db, s);
  for (const m of MEMBERSHIPS) await insertMembership(db, m);
}

/** A migrated database holding the fixture. */
async function fixtureDb(defer: Defer, tag: string): Promise<Db> {
  const db = await migratedDb(defer, tag);
  await buildFixture(db);
  return db;
}

/* ─── The three functions, as app ──────────────────────────────────────── */

/** SQL-level hashes are fixed strings: one hex character, 64 times. */
const hashOf = (hexChar: string) => hexChar.repeat(64);
const HA = hashOf("a");
const HB = hashOf("b");
const HC = hashOf("c");
const HD = hashOf("d");

const CREATE = "SELECT auth_session_create($1, $2) AS created";
const LOOKUP = "SELECT staff_id, clinic_id, role FROM auth_session_lookup($1)";
const REVOKE = "SELECT auth_session_revoke($1) AS revoked";

/** An argument, short enough to read in a failure. */
const shownArg = (a: string | null) => (a === null ? "NULL" : a.length >= 60 ? `'${a.slice(0, 2)}…'×${a.length}` : `'${a}'`);

/**
 * One statement as app, on its own connection, in autocommit. A failure says
 * which call it was and keeps the SQLSTATE: on main that is 42883.
 */
async function asApp(db: { url: string }, label: string, sql: string, params: unknown[]): Promise<pg.QueryResult> {
  const client = new pg.Client({ connectionString: db.url });
  await client.connect();
  try {
    return await client.query(sql, params);
  } catch (e) {
    const err = e as PgErr;
    throw new Error(`${label} failed: ${err.code} ${err.message}`);
  } finally {
    await client.end();
  }
}

/** auth_session_create as app. */
async function create(db: { url: string }, tokenHash: string | null, staffId: string | null): Promise<void> {
  await asApp(db, `auth_session_create(${shownArg(tokenHash)}, ${shownArg(staffId)})`, CREATE, [tokenHash, staffId]);
}

/** auth_session_lookup as app: its rows. */
async function lookup(db: { url: string }, tokenHash: string | null): Promise<Row[]> {
  return (await asApp(db, `auth_session_lookup(${shownArg(tokenHash)})`, LOOKUP, [tokenHash])).rows;
}

/** auth_session_revoke as app: its one value. */
async function revoke(db: { url: string }, tokenHash: string | null): Promise<unknown> {
  const res = await asApp(db, `auth_session_revoke(${shownArg(tokenHash)})`, REVOKE, [tokenHash]);
  if (res.rows.length !== 1) throw new Error(`auth_session_revoke(${shownArg(tokenHash)}) returned ${res.rows.length} rows, not 1`);
  return res.rows[0].revoked;
}

const found = (staff_id: string, clinic_id: string, role: string) => [{ staff_id, clinic_id, role }];

/* ─── Reading and ageing rows, as admin ────────────────────────────────── */

/** Every session row, oldest first: its hash, whose it is, its revocation time as text, and its lifetime in seconds. */
const sessions = (db: Db) =>
  db.query(
    `SELECT token_hash, staff_id, revoked_at::text AS revoked_at,
            extract(epoch from expires_at - created_at)::float8 AS lifetime_s
     FROM auth_sessions ORDER BY id`,
  );

/** One session's revocation time, as text (NULL when not revoked). */
const revokedAt = async (db: Db, tokenHash: string) =>
  (await db.query(`SELECT revoked_at::text AS revoked_at FROM auth_sessions WHERE token_hash = $1`, [tokenHash]))[0]
    ?.revoked_at;

/** "Age sessions by X": every session was created, and expires, X earlier. */
const ageSessions = (db: Db, by: string) =>
  db.query(`UPDATE auth_sessions SET created_at = created_at - $1::interval, expires_at = expires_at - $1::interval`, [by]);

/** The same, for one session only. */
const ageSession = (db: Db, tokenHash: string, by: string) =>
  db.query(
    `UPDATE auth_sessions SET created_at = created_at - $1::interval, expires_at = expires_at - $1::interval
     WHERE token_hash = $2`,
    [by, tokenHash],
  );

/* ─── Steps ────────────────────────────────────────────────────────────── */

/**
 * A test's steps, in order, each with what it gave and what the spec says it
 * gives; `verify` compares them all at once, so a failure shows the whole
 * sequence. A call that throws (on main: 42883) fails the test where it is.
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
    verify() {
      expect(actual).toEqual(expected);
    },
  };
}

/* ─── A7 ───────────────────────────────────────────────────────────────── */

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

describe("sign-in sessions, at SQL level (#46)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "A1: mada_app can't read or write auth_sessions (42501), it is forced under row-level security with no policy and no grant, and it refuses a plain token, an unknown staff_id and a duplicate token_hash",
    () =>
      withCleanup(async (defer) => {
        // The table is reached only through the three functions (D2): the
        // app role holds no privilege on it at all, and the hash column
        // can't hold a plain token.
        // On main the first statement fails 42P01, not 42501.
        const db = await fixtureDb(defer, "a1");

        const refused = steps();
        const statements: { label: string; sql: string; params?: unknown[] }[] = [
          { label: "SELECT", sql: `SELECT * FROM auth_sessions` },
          {
            label: "INSERT",
            sql: `INSERT INTO auth_sessions(token_hash, staff_id, created_at, expires_at)
                  VALUES ($1, 's1', now(), now() + interval '720 hours')`,
            params: [HA],
          },
          { label: "UPDATE", sql: `UPDATE auth_sessions SET revoked_at = now()` },
          { label: "DELETE", sql: `DELETE FROM auth_sessions` },
        ];
        for (const s of statements) {
          // The missing privilege must be what refuses it: with a privilege
          // granted, row-level security refuses an insert with 42501 too,
          // under another message.
          refused.note(
            `as ${APP_ROLE}: ${s.label} on auth_sessions`,
            said(await pgError(() => runOn(db.url, s.sql, s.params))),
            "42501 permission denied for table auth_sessions",
          );
        }
        refused.verify();

        // Catalog, as admin.
        const flags = await db.query(
          `SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
                  (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
           FROM pg_class c
           WHERE c.oid = to_regclass('public.auth_sessions')`,
        );
        const [{ sequence }] = await db.query(`SELECT pg_get_serial_sequence('public.auth_sessions', 'id') AS sequence`);
        // What the app role holds, itself or through PUBLIC, on the table,
        // its columns and its sequence.
        const relationGrants = await db.query(
          `SELECT c.relname AS relation, CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE r.rolname END AS grantee,
                  a.privilege_type AS privilege
           FROM pg_class c
           CROSS JOIN LATERAL aclexplode(c.relacl) a
           LEFT JOIN pg_roles r ON r.oid = a.grantee
           WHERE c.oid IN (to_regclass('public.auth_sessions'), to_regclass($1))
             AND (a.grantee = 0 OR r.rolname = $2)
           ORDER BY 1, 2, 3`,
          [sequence, APP_ROLE],
        );
        const columnGrants = await db.query(
          `SELECT c.relname || '.' || at.attname AS "column", CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE r.rolname END AS grantee,
                  a.privilege_type AS privilege
           FROM pg_attribute at
           JOIN pg_class c ON c.oid = at.attrelid
           CROSS JOIN LATERAL aclexplode(at.attacl) a
           LEFT JOIN pg_roles r ON r.oid = a.grantee
           WHERE c.oid = to_regclass('public.auth_sessions')
             AND (a.grantee = 0 OR r.rolname = $1)
           ORDER BY 1, 2, 3`,
          [APP_ROLE],
        );
        expect({
          flags,
          "auth_sessions.id has a sequence": sequence !== null,
          [`grants to ${APP_ROLE} or PUBLIC on the table and its sequence`]: relationGrants,
          [`column grants to ${APP_ROLE} or PUBLIC`]: columnGrants,
        }).toEqual({
          flags: [{ rls: true, force: true, policies: 0 }],
          "auth_sessions.id has a sequence": true,
          [`grants to ${APP_ROLE} or PUBLIC on the table and its sequence`]: [],
          [`column grants to ${APP_ROLE} or PUBLIC`]: [],
        });

        // Three bad inserts, as admin. Each row is valid but for the one
        // thing its label names, so the constraint in the error is the proof.
        const insertSession = `INSERT INTO auth_sessions(token_hash, staff_id, created_at, expires_at)
                               VALUES ($1, $2, now(), now() + interval '720 hours')`;
        const bad = steps();
        bad.note(
          "token_hash = 'abc'",
          said(await pgError(() => db.query(insertSession, ["abc", "s1"]))),
          "23514 auth_sessions_token_hash_format",
        );
        bad.note(
          "staff_id = 'zz' (no such account)",
          said(await pgError(() => db.query(insertSession, [HA, "zz"]))),
          "23503 auth_sessions_staff_id_fkey",
        );
        bad.note("control: HA for s1", said(await pgError(() => db.query(insertSession, [HA, "s1"]))), "accepted");
        bad.note(
          "HA for s1 again (a duplicate token_hash)",
          said(await pgError(() => db.query(insertSession, [HA, "s1"]))),
          "23505 auth_sessions_token_hash_key",
        );
        bad.verify();
      }),
    MIGRATED_MS,
  );

  it(
    "A2: auth_session_create, auth_session_lookup and auth_session_revoke are SECURITY DEFINER with search_path pinned and a schema-qualified body, of the stated volatility, results and arguments, and only mada_app (besides the owner) may execute them",
    () =>
      withCleanup(async (defer) => {
        // No fixture: this reads the catalog. A SECURITY DEFINER function
        // runs as its owner, so who may call it, and what its unqualified
        // names resolve to, is the whole of its safety.
        // On main to_regprocedure('public.auth_session_create(text,text)')
        // is NULL.
        const db = await migratedDb(defer, "a2");
        const functions = [
          {
            name: "auth_session_create",
            signature: "public.auth_session_create(text,text)",
            volatility: "v",
            result: "void",
            arguments: "p_token_hash text, p_staff_id text",
            tables: ["auth_sessions", "memberships"],
          },
          {
            name: "auth_session_lookup",
            signature: "public.auth_session_lookup(text)",
            volatility: "s",
            result: "TABLE(staff_id text, clinic_id text, role text)",
            arguments: "p_token_hash text",
            tables: ["auth_sessions", "memberships"],
          },
          {
            name: "auth_session_revoke",
            signature: "public.auth_session_revoke(text)",
            volatility: "v",
            result: "boolean",
            arguments: "p_token_hash text",
            tables: ["auth_sessions"],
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
              "grantees other than the owner": grants,
              "PUBLIC (grantee 0) holds a grant": grants.some((g) => g.grantee === "PUBLIC"),
            },
            `${f.name} prosrc: ${src}`,
          ).toEqual({
            [`functions in public named ${f.name}`]: 1,
            prosecdef: true,
            provolatile: f.volatility,
            proconfig: ["search_path=public, pg_temp"],
            pg_get_function_result: f.result,
            pg_get_function_identity_arguments: f.arguments,
            ...Object.fromEntries(f.tables.map((t) => [`prosrc contains public.${t}`, true])),
            "prosrc has FROM, JOIN, INTO or UPDATE followed directly by a bare auth_sessions, memberships or staff": false,
            "grantees other than the owner": [{ grantee: APP_ROLE, privilege: "EXECUTE" }],
            "PUBLIC (grantee 0) holds a grant": false,
          });
        }

        // A role with nothing but USAGE on the schema can't call any of
        // them. Roles are cluster-wide: this one is dropped with its grant,
        // before the database (cleanups run in reverse).
        const stranger = `mada_test_stranger_${randomBytes(4).toString("hex")}`;
        const adminUrl = testDatabaseUrl();
        await runOn(adminUrl, `CREATE ROLE ${stranger} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
        defer(async () => {
          await runOn(db.ownerUrl, `DROP OWNED BY ${stranger}`);
          await runOn(adminUrl, `DROP ROLE IF EXISTS ${stranger}`);
        });
        await db.query(`GRANT USAGE ON SCHEMA public TO ${stranger}`);
        const strangerUrl = asRole(db.url, stranger);
        expect(
          {
            auth_session_create: said(await pgError(() => runOn(strangerUrl, CREATE, [HA, "s1"]))),
            auth_session_lookup: said(await pgError(() => runOn(strangerUrl, LOOKUP, [HA]))),
            auth_session_revoke: said(await pgError(() => runOn(strangerUrl, REVOKE, [HA]))),
          },
          "a fresh role with only USAGE on public calls each function",
        ).toEqual({
          auth_session_create: "42501 permission denied for function auth_session_create",
          auth_session_lookup: "42501 permission denied for function auth_session_lookup",
          auth_session_revoke: "42501 permission denied for function auth_session_revoke",
        });
      }),
    MIGRATED_MS,
  );

  it(
    "A3: create stores one row with a 2,592,000-second lifetime; lookup finds the account's live membership; revoke answers true once, then false, and a revoked session is no longer found; NULL and empty arguments find nothing and raise nothing",
    () =>
      withCleanup(async (defer) => {
        // Done-when "sign-out or revocation takes effect", at SQL level (D5,
        // D6).
        // On main the fixture succeeds, then the first create fails 42883.
        const db = await fixtureDb(defer, "a3");
        const s = steps();

        await create(db, HA, "s1");
        s.note("the rows after create(HA, s1)", await sessions(db), [
          { token_hash: HA, staff_id: "s1", revoked_at: null, lifetime_s: 2592000 },
        ]);
        s.note("lookup(HA)", await lookup(db, HA), found("s1", "c1", "owner"));
        s.note("lookup(HB), before it exists", await lookup(db, HB), []);

        await create(db, HB, "s2");
        s.note("lookup(HB), after create(HB, s2)", await lookup(db, HB), found("s2", "c2", "therapist"));

        s.note("revoke(HA)", await revoke(db, HA), true);
        const firstRevokedAt = await revokedAt(db, HA);
        s.note("HA's revoked_at is set by the first revoke", firstRevokedAt !== null && firstRevokedAt !== undefined, true);
        s.note("revoke(HA) again", await revoke(db, HA), false);
        s.note("HA's revoked_at after the second revoke", await revokedAt(db, HA), firstRevokedAt);
        s.note("lookup(HA), revoked", await lookup(db, HA), []);
        s.note("lookup(HB), still live", await lookup(db, HB), found("s2", "c2", "therapist"));

        s.note("revoke(HC), no such session", await revoke(db, HC), false);
        s.note("lookup(NULL)", await lookup(db, null), []);
        s.note("lookup('')", await lookup(db, ""), []);
        s.note("revoke(NULL)", await revoke(db, null), false);
        s.verify();
      }),
    MIGRATED_MS,
  );

  it(
    "A4: a session is found at 719 hours 59 minutes and not 1 minute 1 second later, and lookup reads the role and the membership live",
    () =>
      withCleanup(async (defer) => {
        // Done-when "expired sessions are rejected" (D5), and D1: the
        // clinic and role are not frozen in the session.
        // On main the fixture succeeds, then the first create fails 42883.
        const db = await fixtureDb(defer, "a4");
        const s = steps();

        await create(db, HA, "s1");
        await ageSessions(db, "719 hours 59 minutes");
        s.note("lookup(HA), aged 719 hours 59 minutes", await lookup(db, HA), found("s1", "c1", "owner"));
        await ageSessions(db, "1 minute 1 second");
        s.note("lookup(HA), aged 1 minute 1 second more", await lookup(db, HA), []);

        await create(db, HB, "s1");
        await db.query(`UPDATE memberships SET role = 'therapist' WHERE staff_id = 's1'`);
        s.note("lookup(HB), after s1's role becomes therapist", await lookup(db, HB), found("s1", "c1", "therapist"));
        await db.query(`DELETE FROM memberships WHERE staff_id = 's1'`);
        s.note("lookup(HB), after s1's membership is deleted", await lookup(db, HB), []);
        s.verify();
      }),
    MIGRATED_MS,
  );

  it(
    "A5: create refuses a malformed hash and a missing, empty, membership-less or unknown staff id with 22023 and a fixed message, writing and pruning nothing",
    () =>
      withCleanup(async (defer) => {
        // D3 and D2: only a 64-character lower-case hex hash of a member's
        // session is stored; a refused call has no effect at all, the prune
        // included.
        // On main the fixture succeeds, then the admin insert of HD fails
        // 42P01.
        const db = await fixtureDb(defer, "a5");
        await db.query(
          `INSERT INTO auth_sessions(token_hash, staff_id, created_at, expires_at)
           VALUES ($1, 's1', now() - interval '744 hours', now() - interval '744 hours' + interval '720 hours')`,
          [HD],
        );

        // A 43-character base64url token, as the cookie carries it.
        const plainToken = "Kq3_vY8-ZpN0aW1sT2bRf4HcLx7EjUoD9gMi5tAeQyB";
        if (!/^[A-Za-z0-9_-]{43}$/.test(plainToken)) throw new Error("A5 setup: the plain token is not 43 base64url characters");

        const calls: { label: string; args: [string | null, string | null] }[] = [
          { label: "hash NULL", args: [null, "s1"] },
          { label: "hash 'zz'", args: ["zz", "s1"] },
          { label: "hash of 63 hex characters", args: ["a".repeat(63), "s1"] },
          { label: "hash of 64 upper-case hex characters", args: ["A".repeat(64), "s1"] },
          { label: "hash = a 43-character base64url token", args: [plainToken, "s1"] },
          { label: "staff id NULL", args: [HA, null] },
          { label: "staff id ''", args: [HA, ""] },
          { label: "staff id s3 (no membership)", args: [HA, "s3"] },
          { label: "staff id nobody (no account)", args: [HA, "nobody"] },
        ];
        const s = steps();
        for (const c of calls) {
          s.note(
            `as ${APP_ROLE}: create with ${c.label}`,
            said(await pgError(() => runOn(db.url, CREATE, c.args))),
            "22023 auth_session_create: invalid argument",
          );
        }
        s.note(
          "the table afterwards",
          (await db.query(`SELECT token_hash FROM auth_sessions ORDER BY id`)).map((r) => r.token_hash),
          [HD],
        );
        s.verify();
      }),
    MIGRATED_MS,
  );

  it(
    "A6: create prunes expired sessions and keeps live ones and revoked ones that have not expired",
    () =>
      withCleanup(async (defer) => {
        // D14: the prune removes only what has expired; a revoked session
        // stays, as an audit trail, until it does.
        // On main the fixture succeeds, then the first create fails 42883.
        const db = await fixtureDb(defer, "a6");

        await create(db, HA, "s1");
        await create(db, HB, "s2");
        await create(db, HD, "s1");
        expect(await revoke(db, HB), "revoke(HB)").toBe(true);
        await ageSession(db, HA, "720 hours 1 second");
        await ageSession(db, HD, "696 hours");
        await create(db, HC, "s1");

        expect(
          await db.query(`SELECT token_hash, revoked_at IS NOT NULL AS revoked FROM auth_sessions ORDER BY token_hash`),
          "auth_sessions after create(HC, s1)",
        ).toEqual([
          { token_hash: HB, revoked: true },
          { token_hash: HC, revoked: false },
          { token_hash: HD, revoked: false },
        ]);
      }),
    MIGRATED_MS,
  );

  it(
    "A7: 0006_auth_sessions.sql refuses a migrating role that is neither superuser nor BYPASSRLS with P0001, and under a BYPASSRLS owner it applies and a session can be created and looked up",
    () =>
      withCleanup(async (defer) => {
        // No server. The functions run as their owner, and under FORCE only
        // a superuser or a BYPASSRLS role reads past the policies: with a
        // plain owner they would find no membership. So the migration must
        // refuse such an owner (a), and a BYPASSRLS owner must really make
        // them work (b).
        // On main the control in (a) passes, then reading
        // migrations/0006_auth_sessions.sql throws ENOENT.
        const before = ["0001_init.sql", "0002_clinics.sql", "0003_rls.sql", "0004_staff.sql", "0005_login_codes.sql"];
        const sessionMigration = "0006_auth_sessions.sql";
        const adminUrl = testDatabaseUrl();

        // (a) An owner that loses BYPASSRLS after 0005.
        const a = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(a.url, before), `(a) control: 0001–0005 as ${a.role}`).toEqual(applied(before));
        await runOn(adminUrl, `ALTER ROLE ${a.role} NOBYPASSRLS`);
        const sessionSql = readMigration(sessionMigration);
        const refused = await pgError(() => applyAs(a.url, sessionSql));
        const message = refused?.message ?? "";
        const [{ table }] = await a.db.query(`SELECT to_regclass('public.auth_sessions')::text AS "table"`);
        expect(
          {
            code: refused?.code ?? null,
            "message matches /superuser/i": /superuser/i.test(message),
            "message matches /BYPASSRLS/i": /BYPASSRLS/i.test(message),
            "message contains the role's name": message.includes(a.role),
            "to_regclass('public.auth_sessions')": table,
          },
          `(a) ${sessionMigration} as ${a.role}: ${refused === null ? "applied" : message}`,
        ).toEqual({
          code: "P0001",
          "message matches /superuser/i": true,
          "message matches /BYPASSRLS/i": true,
          "message contains the role's name": true,
          "to_regclass('public.auth_sessions')": null,
        });

        // (b) A BYPASSRLS owner.
        const b = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        const all = [...before, sessionMigration];
        expect(await applyEach(b.url, all), `(b) 0001–0006 as ${b.role}`).toEqual(applied(all));
        await insertStaff(b.db, { id: "b1", name: "موظف ب", phone: "+966500000008", email: null });
        await insertMembership(b.db, { staff_id: "b1", clinic_id: "c1", role: "owner" });
        await create(b.db, HA, "b1");
        expect(await lookup(b.db, HA), `(b) ${APP_ROLE} looks up the session it created`).toEqual(found("b1", "c1", "owner"));
      }),
    NO_SERVER_MS,
  );
});
