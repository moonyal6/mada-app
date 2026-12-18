import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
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
  type TestDb,
} from "./pg/harness.mjs";

// SS1–SS9 of #130 (the subscription sets the seat limit), written before the
// implementation, in a separate session, from the approved spec (v3). PR
// 130-0 ships them with no migration, so SS1–SS7, SS8(b) and SS9 are red on
// main by design, until 130a merges. The edits E1–E10 are in pg-migrations
// (T1), pg-clinic-schema (S1), pg-seats (SL3, SL4, SL5, SE6, SL7, SL8, and
// the setLimit helper), pg-seats-client, pg-staff-admin and pg-subscriptions
// (SB3, SB6), each marked "#130" where it stands. F26–F29 are in
// pg-founder.test.ts.
//
// What each does on main, where migrations/0019_seat_limit_follows_subscription.sql
// doesn't exist, `seat_limit_events` has no `source`, and nothing moves
// `clinics.seat_limit` with the subscription:
//  - SS1: (a)'s 0001–0017 control and 0018 apply, then reading
//    migrations/0019_seat_limit_follows_subscription.sql gives ENOENT, not
//    "applied".
//  - SS2: the 0001–0018 control passes, then reading the 0019 file gives
//    ENOENT, not P0001.
//  - SS3: to_regprocedure('public.subscription_seat_limit()') is NULL, asserted
//    first.
//  - SS4: inside the founder's transaction `seat_limit` still reads 5, not 8,
//    asserted before any read of `source`.
//  - SS5: (a) is GREEN on main (a guard: 22023 and 23514 come from 0018).
//    (b), (c) and (d) are red: the subscription update succeeds, because
//    nothing writes clinics, so there is no P0001, no 23514 `zz` and no 42501.
//  - SS6: the first direct UPDATE of `seat_limit` succeeds, not 55000.
//  - SS7: the column `source` is not in information_schema, asserted before
//    any read of it.
//  - SS8: (a) is GREEN on main (a guard). (b)'s first probe returns `added`,
//    not 55P03, because no clinic lock is held.
//  - SS9: scripts/founder.mjs matches the scan on main (the planted-string
//    controls are green).
//
// "Admin" is the harness's admin URL (`db.query`, `db.ownerUrl`), a
// superuser; its session_user is read with `SELECT session_user`. "As
// mada_app" is `db.url`. A writer declares its cause with
// set_config('mada.subscription_cause', <cause>, true) in the transaction.
// "Unchanged" means the `row::text` of the tables is the same before and
// after. FOUNDER_TX(n) is `founderTx` here: one pg.Client transaction that
// sets the cause `founder`, then updates a clinic's subscription to n seats
// with a reason.
//
// The tests import no app code: everything goes through SQL, the migration
// files as text, or `git ls-files`. The helpers are copied from
// pg-subscriptions.test.ts and pg-seats.test.ts. Nothing is shared. Every
// value is a bound parameter, times come from the database clock, jsonb
// timestamps are compared as timestamptz (SB1's way), and every regex is
// applied in JavaScript: in a Postgres regex `\b` is a backspace.

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** One server on a template copy: the first test in a run also pays for the migrating server start. */
const ONE_SERVER_MS = 2 * SERVER_START_MS + 120_000;
/** A test with no server. */
const NO_SERVER_MS = 120_000;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const MIGRATION = "0019_seat_limit_follows_subscription.sql";
const SUBSCRIPTIONS_MIGRATION = "0018_subscriptions.sql";
const REASON = "اختبار";
const SOURCES = ["owner", "payment", "scheduled_job", "founder", "migration", "clinic_created", "direct"];

/** The migrations before 0018, in the runner's order. */
const BEFORE_0018 = [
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
  "0016_audit_reads.sql",
  "0017_plans.sql",
];
const BEFORE_0019 = [...BEFORE_0018, SUBSCRIPTIONS_MIGRATION];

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

const C2_NAME = "عيادة الاختبار الثانية";

/** A template copy (c1 with its subscription) plus clinic c2, inserted as admin. */
async function fixtureDb(defer: Defer, tag: string): Promise<Db> {
  const db = await templateCopy(defer, tag);
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, ["c2", C2_NAME, CREATED_AT]);
  return db;
}

/* ─── Errors and transactions ──────────────────────────────────────────── */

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

/** "ok", or the SQLSTATE. */
const said = (err: PgErr | null) => (err === null ? "ok" : (err.code ?? err.message));
/** "ok", or the SQLSTATE and the constraint's name. */
const saidWith = (err: PgErr | null) => (err === null ? "ok" : `${err.code} ${err.constraint ?? ""}`.trim());

/** A statement for `runTx`: SQL text, or SQL with its parameters. */
type Statement = string | { sql: string; params?: unknown[] };

type TxOptions = {
  /** app.clinic_id, transaction-local, when given. */
  clinic?: string;
  /** mada.subscription_cause, transaction-local, when given. */
  cause?: string;
  /** mada.seat_limit_by, transaction-local, when given. */
  by?: string;
};

/** BEGIN, then the transaction-local settings `options` names, on `client`. */
async function begin(client: pg.Client, options: TxOptions): Promise<void> {
  await client.query("BEGIN");
  if (options.clinic !== undefined) await client.query(`SELECT set_config('app.clinic_id', $1, true)`, [options.clinic]);
  if (options.cause !== undefined) await client.query(`SELECT set_config('mada.subscription_cause', $1, true)`, [options.cause]);
  if (options.by !== undefined) await client.query(`SELECT set_config('mada.seat_limit_by', $1, true)`, [options.by]);
}

/**
 * One transaction on its own connection: BEGIN, the settings, each statement
 * in order, then COMMIT. The last statement's rows are returned. At the first
 * failure it rolls back and throws that error. The connection is ended
 * either way.
 */
async function runTx(url: string, options: TxOptions, statements: Statement[]): Promise<Row[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await begin(client, options);
    let rows: Row[] = [];
    for (const s of statements) {
      const { sql, params } = typeof s === "string" ? { sql: s, params: undefined } : s;
      rows = (await client.query(sql, params)).rows as Row[];
    }
    await client.query("COMMIT");
    return rows;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/** The statement FOUNDER_TX runs: seats and a reason. */
const SET_SEATS = (seats: number, clinic = "c1"): Statement => ({
  sql: `UPDATE subscriptions SET seats = $1, reason = $3 WHERE clinic_id = $2`,
  params: [seats, clinic, REASON],
});

/** FOUNDER_TX(seats): one transaction as `url` with the cause `founder` that sets a clinic's seats. */
const founderTx = (url: string, seats: number, clinic = "c1", by?: string) =>
  runTx(url, { cause: "founder", by }, [SET_SEATS(seats, clinic)]);

/** A held transaction, for the lock probes: BEGIN, the settings, then the statements, with no COMMIT. */
async function openTx(db: Db, defer: Defer, options: TxOptions, statements: Statement[]): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  client.on("error", () => {});
  await client.connect();
  defer(() => client.end().catch(() => {}));
  await begin(client, options);
  for (const s of statements) {
    const { sql, params } = typeof s === "string" ? { sql: s, params: undefined } : s;
    await client.query(sql, params);
  }
  return client;
}

/** What `asApp` gives: the last statement's rows, or the first failure. */
type AppOutcome = { rows: Row[] } | { code: string | undefined; message: string };

/** One transaction as mada_app, with a clinic's context and a cause when given. */
async function asApp(db: Db, options: TxOptions, statements: Statement[]): Promise<AppOutcome> {
  try {
    return { rows: await runTx(db.url, options, statements) };
  } catch (e) {
    const err = e as PgErr;
    return { code: err.code, message: err.message };
  }
}

/* ─── Rows ─────────────────────────────────────────────────────────────── */

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** The rows of one table, as text, sorted. */
const tableText = async (db: Db, table: string) =>
  (await db.query(`SELECT t::text AS r FROM ${quoteIdent(table)} t ORDER BY 1`)).map((r) => r.r as string);

/** The rows of the named tables, as text, by table. */
async function tablesText(db: Db, tables: string[]): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const table of tables) out[table] = await tableText(db, table);
  return out;
}

/** Every row of every table in public, as text. */
async function snapshotRows(db: Db): Promise<Record<string, string[]>> {
  const tables = await db.query(
    `SELECT table_name AS name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`,
  );
  return tablesText(
    db,
    tables.map((t) => t.name as string),
  );
}

/** The tables a seat change may touch, as text: "unchanged" compares these before and after. */
const STATE = ["subscriptions", "subscription_events", "clinics", "seat_limit_events"];

/** The admin's session_user on `db`. */
const adminRole = async (db: Db) => (await db.query(`SELECT session_user AS r`))[0].r as string;

/** A clinic's seat limit, as admin. */
const limitOf = async (db: Db, clinic = "c1") =>
  (await db.query(`SELECT seat_limit FROM clinics WHERE id = $1`, [clinic]))[0]?.seat_limit as number | undefined;

/** A subscription's seats, as admin. */
const seatsOf = async (db: Db, clinic = "c1") =>
  (await db.query(`SELECT seats FROM subscriptions WHERE clinic_id = $1`, [clinic]))[0]?.seats as number | undefined;

/**
 * The jsonb column `col` of a subscription row or event, as the tests compare
 * it: the two timestamps as timestamptz text, and the rest of the jsonb
 * without them. `to_jsonb` writes a timestamptz in the session's TimeZone, so
 * the two timestamps are never compared as jsonb text.
 */
const parts = (col: string, prefix: string) =>
  `${col} - 'current_period_start' - 'current_period_end' AS ${prefix}rest,
   (${col}->>'current_period_start')::timestamptz::text AS ${prefix}start,
   (${col}->>'current_period_end')::timestamptz::text AS ${prefix}end`;

/** A subscription's row as `parts` gives it, as admin. */
const rowParts = async (db: Db, clinic: string) =>
  (
    await db.query(
      `SELECT to_jsonb(s) - 'current_period_start' - 'current_period_end' AS rest,
              s.current_period_start::text AS start, s.current_period_end::text AS "end"
       FROM subscriptions s WHERE s.clinic_id = $1`,
      [clinic],
    )
  )[0];

const lastSubscriptionEventId = async (db: Db) =>
  Number((await db.query(`SELECT coalesce(max(id), 0) AS n FROM subscription_events`))[0].n);

const lastLimitEventId = async (db: Db) => Number((await db.query(`SELECT coalesce(max(id), 0) AS n FROM seat_limit_events`))[0].n);

/** The subscription events with an id above `after`, in id order: clinic and cause. */
const subscriptionEventsAfter = (db: Db, after: number) =>
  db.query(`SELECT clinic_id, cause FROM subscription_events WHERE id > $1 ORDER BY id`, [after]);

/** The seat-limit events with an id above `after`, in id order, with their source. */
const limitEventsAfter = (db: Db, after: number) =>
  db.query(
    `SELECT clinic_id, old_limit, new_limit, actor, db_role, source FROM seat_limit_events WHERE id > $1 ORDER BY id`,
    [after],
  );

/** One seat_limit_events row as `limitEventsAfter` reads it. */
const limitEvent = (clinic: string, oldLimit: number | null, newLimit: number, actor: string, dbRole: string, source: string) => ({
  clinic_id: clinic,
  old_limit: oldLimit,
  new_limit: newLimit,
  actor,
  db_role: dbRole,
  source,
});

/* ─── Applying migrations as a chosen owner ────────────────────────────── */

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

/* ─── Catalog reads ────────────────────────────────────────────────────── */

const FUNCTION_ATTRIBUTES = `SELECT p.proname, p.prosecdef, p.provolatile::text AS volatility, l.lanname AS language,
          (SELECT array_agg(c ORDER BY c) FROM unnest(p.proconfig) AS c) AS proconfig,
          EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0) AS public_holds_execute,
          has_function_privilege('mada_app', p.oid, 'EXECUTE') AS mada_app_may_execute
   FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
   WHERE p.pronamespace = 'public'::regnamespace AND p.proname = ANY($1::text[]) ORDER BY 1`;

const TRIGGER_NAMES = (table: string) =>
  `SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.${table}'::regclass AND NOT tgisinternal ORDER BY 1`;

const functionExists = async (db: Db, signature: string) =>
  (await db.query(`SELECT to_regprocedure($1)::text AS f`, [signature]))[0].f !== null;

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("the subscription sets the seat limit (#130)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "SS1: 0019 on a drifted database makes the subscription's seats follow the live limit, writes one `migration` event and no seat event, leaves no cause behind, labels the old seat events, and from then on refuses a direct write while a founder transaction moves the limit",
    () =>
      withCleanup(async (defer) => {
        // Done-when 3 and 4, and the D5 reconcile. No server. On main (a)'s
        // 0001–0017 control and 0018 apply, then reading
        // migrations/0019_seat_limit_follows_subscription.sql gives ENOENT,
        // not "applied".
        const a = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(a.url, BEFORE_0018), `(a) control: 0001–0017 as ${a.role}`).toEqual(applied(BEFORE_0018));

        // As admin: cA's limit is 3, cZ's is 0, with one membership in cA.
        await a.db.query(
          `INSERT INTO clinics(id, name, "createdAt", seat_limit) VALUES ('cA', 'عيادة أ', $1, 3), ('cZ', 'عيادة ز', $1, 0)`,
          [CREATED_AT],
        );
        await a.db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ('oA', 'حساب اختبار', NULL, 'oa@ss1.test', $1)`, [
          CREATED_AT,
        ]);
        await a.db.query(`INSERT INTO memberships(staff_id, clinic_id, role, "createdAt") VALUES ('oA', 'cA', 'owner', $1)`, [CREATED_AT]);
        expect(await applyEach(a.url, [SUBSCRIPTIONS_MIGRATION]), `(a) control: 0018 as ${a.role}`).toEqual(applied([SUBSCRIPTIONS_MIGRATION]));

        // The drift: c1's limit is 8 and its subscription's seats are 5.
        await runTx(a.db.ownerUrl, { by: "مشرف" }, [`UPDATE clinics SET seat_limit = 8 WHERE id = 'c1'`]);
        expect(
          { limit: await limitOf(a.db), seats: await seatsOf(a.db), clinics: await a.db.query(`SELECT id FROM clinics ORDER BY id`) },
          "setup: c1 has drifted",
        ).toEqual({ limit: 8, seats: 5, clinics: [{ id: "c1" }, { id: "cA" }, { id: "cZ" }] });

        const before = await snapshotRows(a.db);
        const c1Before = await rowParts(a.db, "c1");
        const limitEventsBefore = await a.db.query(
          `SELECT clinic_id, old_limit, new_limit, actor, db_role, at::text AS at FROM seat_limit_events ORDER BY id`,
        );
        const afterEvent = await lastSubscriptionEventId(a.db);

        // (b) One R client: BEGIN, t0, 0019's text, the cause setting, COMMIT, t1.
        const r = new pg.Client({ connectionString: a.url });
        await r.connect();
        defer(() => r.end());
        await r.query("BEGIN");
        const t0 = (await r.query(`SELECT clock_timestamp()::text AS t`)).rows[0].t as string;
        await r.query(readMigration(MIGRATION));
        const cause = (await r.query(`SELECT current_setting('mada.subscription_cause', true) AS c`)).rows[0].c as string | null;
        await r.query("COMMIT");
        const t1 = (await r.query(`SELECT clock_timestamp()::text AS t`)).rows[0].t as string;
        expect(cause, "(b) mada.subscription_cause after 0019, in the same transaction").toBe("");

        // (c) c1's subscription: seats 8, everything else as it was.
        const c1After = await rowParts(a.db, "c1");
        expect(
          { rest: c1After.rest, start: c1After.start, end: c1After.end },
          "(c) c1's subscription: seats 8, every other column unchanged",
        ).toEqual({ rest: { ...(c1Before.rest as object), seats: 8 }, start: c1Before.start, end: c1Before.end });

        // (d) The rows of every table that is not meant to change are as they were.
        const after = await snapshotRows(a.db);
        const BY_DESIGN = ["subscriptions", "subscription_events", "seat_limit_events"];
        for (const table of Object.keys(before).filter((t) => !BY_DESIGN.includes(t))) {
          expect(after[table], `(d) ${table}: unchanged`).toEqual(before[table]);
        }
        const subscriptionsBefore = before.subscriptions.filter((r0) => !r0.startsWith("(c1,"));
        expect(
          after.subscriptions.filter((r0) => !r0.startsWith("(c1,")),
          "(d) cA's and cZ's subscriptions: unchanged",
        ).toEqual(subscriptionsBefore);

        // (e) Exactly one new subscription event: c1, `migration`, the row before and after.
        expect(
          await a.db.query(
            `SELECT clinic_id, cause, db_role, ${parts("old_values", "old_")}, ${parts("new_values", "new_")},
                    (at BETWEEN $2::timestamptz AND $3::timestamptz) AS in_window
             FROM subscription_events WHERE id > $1 ORDER BY id`,
            [afterEvent, t0, t1],
          ),
          "(e) the new subscription events",
        ).toEqual([
          {
            clinic_id: "c1",
            cause: "migration",
            db_role: a.role,
            old_rest: c1Before.rest,
            old_start: c1Before.start,
            old_end: c1Before.end,
            new_rest: c1After.rest,
            new_start: c1After.start,
            new_end: c1After.end,
            in_window: true,
          },
        ]);

        // (f) No new seat event; each old one has its source, in id order.
        expect(
          await a.db.query(`SELECT clinic_id, old_limit, new_limit, actor, db_role, at::text AS at FROM seat_limit_events ORDER BY id`),
          "(f) seat_limit_events: the same rows, no new one",
        ).toEqual(limitEventsBefore);
        expect(
          await a.db.query(`SELECT clinic_id, old_limit, new_limit, source FROM seat_limit_events ORDER BY id`),
          "(f) the source of each seat event, in id order",
        ).toEqual([
          { clinic_id: "c1", old_limit: null, new_limit: 5, source: "migration" },
          { clinic_id: "cA", old_limit: null, new_limit: 3, source: "clinic_created" },
          { clinic_id: "cZ", old_limit: null, new_limit: 0, source: "clinic_created" },
          { clinic_id: "c1", old_limit: 5, new_limit: 8, source: "direct" },
        ]);

        // (g) The column and its check.
        expect(
          {
            column: await a.db.query(
              `SELECT data_type, is_nullable, column_default FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'seat_limit_events' AND column_name = 'source'`,
            ),
            check: await a.db.query(`SELECT conname, contype::text AS contype FROM pg_constraint WHERE conname = 'seat_limit_events_source_check'`),
          },
          "(g) seat_limit_events.source",
        ).toEqual({
          column: [{ data_type: "text", is_nullable: "NO", column_default: null }],
          check: [{ conname: "seat_limit_events_source_check", contype: "c" }],
        });

        // (h) From now on: a direct write is refused, a founder transaction moves the limit.
        expect(
          said(await pgError(() => runOn(a.url, `UPDATE clinics SET seat_limit = 9 WHERE id = 'c1'`))),
          `(h) ${a.role}: UPDATE clinics SET seat_limit = 9`,
        ).toBe("55000");
        expect({ limit: await limitOf(a.db), seats: await seatsOf(a.db) }, "(h) after the refused write").toEqual({ limit: 8, seats: 8 });
        await founderTx(a.url, 9);
        expect({ limit: await limitOf(a.db), seats: await seatsOf(a.db) }, `(h) after FOUNDER_TX(9) as ${a.role}`).toEqual({
          limit: 9,
          seats: 9,
        });
      }),
    NO_SERVER_MS,
  );

  it(
    "SS2: 0019 under an owner without BYPASSRLS fails P0001 naming the role and leaves no column, function, trigger or changed function behind",
    () =>
      withCleanup(async (defer) => {
        // Done-when "the guard refuses a role that RLS would blind" (D13). No
        // server. On main (b) gives ENOENT, not P0001.
        const a = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(a.url, BEFORE_0019), `(a) control: 0001–0018 as ${a.role}`).toEqual(applied(BEFORE_0019));
        await runOn(testDatabaseUrl(), `ALTER ROLE ${a.role} NOBYPASSRLS`);

        const triggers = async () => ({
          clinics: await a.db.query(TRIGGER_NAMES("clinics")),
          subscriptions: await a.db.query(TRIGGER_NAMES("subscriptions")),
        });
        const recordSource = async () => (await a.db.query(`SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('public.seat_limit_record()')`))[0].prosrc;
        const triggersBefore = await triggers();
        const recordBefore = await recordSource();

        // (b)
        const err = await pgError(() => applyAs(a.url, readMigration(MIGRATION)));
        expect(err, `(b) ${MIGRATION} as ${a.role} without BYPASSRLS`).toMatchObject({
          code: "P0001",
          message: expect.stringContaining(a.role),
        });
        expect(/superuser/i.test(err?.message ?? ""), "(b) the message says superuser").toBe(true);
        expect(/BYPASSRLS/i.test(err?.message ?? ""), "(b) the message says BYPASSRLS").toBe(true);

        // (c)
        expect(
          {
            "seat_limit_events.source": await a.db.query(
              `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'seat_limit_events' AND column_name = 'source'`,
            ),
            subscription_seat_limit: (await a.db.query(`SELECT to_regprocedure('public.subscription_seat_limit()')::text AS f`))[0].f,
            seat_limit_guard: (await a.db.query(`SELECT to_regprocedure('public.seat_limit_guard()')::text AS f`))[0].f,
            triggers: await triggers(),
            "seat_limit_record's prosrc": await recordSource(),
          },
          "(c) nothing is left behind",
        ).toEqual({
          "seat_limit_events.source": [],
          subscription_seat_limit: null,
          seat_limit_guard: null,
          triggers: triggersBefore,
          "seat_limit_record's prosrc": recordBefore,
        });
      }),
    NO_SERVER_MS,
  );

  it(
    "SS3: a fresh database has the two new functions as invoker functions with a pinned search_path that mada_app may not execute, seat_limit_record as before, the sync trigger on seats and the guard with its WHEN, and exactly four triggers on clinics and five on subscriptions",
    () =>
      withCleanup(async (defer) => {
        // Done-when "the objects are exactly as specified". A template copy.
        // On main to_regprocedure('public.subscription_seat_limit()') is
        // NULL, asserted first.
        const db = await templateCopy(defer, "ss3");
        expect(await functionExists(db, "public.subscription_seat_limit()"), "to_regprocedure('public.subscription_seat_limit()') is not NULL").toBe(true);
        expect(await functionExists(db, "public.seat_limit_guard()"), "to_regprocedure('public.seat_limit_guard()') is not NULL").toBe(true);

        const pinned = "search_path=public, pg_temp";
        const invoker = {
          prosecdef: false,
          volatility: "v",
          language: "plpgsql",
          proconfig: [pinned],
          public_holds_execute: false,
          mada_app_may_execute: false,
        };
        expect(
          await db.query(FUNCTION_ATTRIBUTES, [["subscription_seat_limit", "seat_limit_guard", "seat_limit_record"]]),
          "the three functions' attributes",
        ).toEqual([
          { proname: "seat_limit_guard", ...invoker },
          { proname: "seat_limit_record", ...invoker },
          { proname: "subscription_seat_limit", ...invoker },
        ]);
        const record = String((await db.query(`SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('public.seat_limit_record()')`))[0].prosrc);
        expect(
          {
            "names public.seat_limit_events": record.includes("public.seat_limit_events"),
            "matches /\\bdelete\\b/i": /\bdelete\b/i.test(record),
            "matches /\\btruncate\\b/i": /\btruncate\b/i.test(record),
          },
          "seat_limit_record's prosrc, as SL3 reads it",
        ).toEqual({ "names public.seat_limit_events": true, "matches /\\bdelete\\b/i": false, "matches /\\btruncate\\b/i": false });

        const triggers = (table: string) =>
          db.query(
            `SELECT t.tgname, t.tgenabled::text AS enabled, p.proname,
                    concat_ws(' OR ', CASE WHEN t.tgtype & 4 > 0 THEN 'INSERT' END, CASE WHEN t.tgtype & 16 > 0 THEN 'UPDATE' END,
                              CASE WHEN t.tgtype & 8 > 0 THEN 'DELETE' END, CASE WHEN t.tgtype & 32 > 0 THEN 'TRUNCATE' END) AS events,
                    CASE WHEN t.tgtype & 2 > 0 THEN 'BEFORE' WHEN t.tgtype & 64 > 0 THEN 'INSTEAD OF' ELSE 'AFTER' END AS timing,
                    CASE WHEN t.tgtype & 1 > 0 THEN 'ROW' ELSE 'STATEMENT' END AS level,
                    (SELECT array_agg(a.attname::text ORDER BY a.attnum) FROM pg_attribute a WHERE a.attrelid = t.tgrelid AND a.attnum = ANY(t.tgattr::int2[])) AS columns,
                    pg_get_triggerdef(t.oid) AS def
             FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
             WHERE NOT t.tgisinternal AND t.tgrelid = $1::regclass ORDER BY t.tgname`,
            [`public.${table}`],
          );
        const onClinics = await triggers("clinics");
        const onSubscriptions = await triggers("subscriptions");
        const named = (rows: Row[], name: string) => rows.find((t) => t.tgname === name);

        const sync = named(onSubscriptions, "subscriptions_seat_limit");
        expect(
          sync === undefined ? "no such trigger" : { ...sync, def: undefined },
          "subscriptions_seat_limit",
        ).toEqual({
          tgname: "subscriptions_seat_limit",
          enabled: "O",
          proname: "subscription_seat_limit",
          events: "INSERT OR UPDATE",
          timing: "AFTER",
          level: "ROW",
          columns: ["seats"],
          def: undefined,
        });

        const guard = named(onClinics, "clinics_seat_limit_guard");
        expect(
          guard === undefined ? "no such trigger" : { ...guard, def: undefined },
          "clinics_seat_limit_guard",
        ).toEqual({
          tgname: "clinics_seat_limit_guard",
          enabled: "O",
          proname: "seat_limit_guard",
          events: "UPDATE",
          timing: "BEFORE",
          level: "ROW",
          columns: null,
          def: undefined,
        });
        expect(
          /WHEN \(\(old\.seat_limit IS DISTINCT FROM new\.seat_limit\)\)/.test(String(guard?.def ?? "")),
          `the guard's definition has its WHEN: ${String(guard?.def)}`,
        ).toBe(true);

        expect(
          { clinics: onClinics.map((t) => t.tgname), subscriptions: onSubscriptions.map((t) => t.tgname) },
          "the non-internal triggers",
        ).toEqual({
          clinics: ["clinics_seat_limit_changed", "clinics_seat_limit_guard", "clinics_seat_limit_inserted", "clinics_subscription_created"],
          subscriptions: [
            "subscriptions_guard",
            "subscriptions_no_delete",
            "subscriptions_no_truncate",
            "subscriptions_record",
            "subscriptions_seat_limit",
          ],
        });
      }),
    ONE_SERVER_MS,
  );

  it(
    "SS4: a change of a subscription's seats moves the clinic's limit in the same transaction and records one event with the cause as its source and the actor of its transaction, while a change of anything else, the same seats, or a rolled-back change records none",
    () =>
      withCleanup(async (defer) => {
        // Done-when 2, positive. A template copy; client F is admin.
        // On main inside F `seat_limit` reads 5, not 8, asserted before any
        // read of `source`.
        const db = await templateCopy(defer, "ss4");
        const admin = await adminRole(db);
        const eventsFrom = await lastLimitEventId(db);
        const subscriptionEventsFrom = await lastSubscriptionEventId(db);

        const F = new pg.Client({ connectionString: db.ownerUrl });
        await F.connect();
        defer(() => F.end().catch(() => {}));
        await begin(F, { cause: "founder", by: "مشرف المنصة" });
        await F.query(`UPDATE subscriptions SET seats = 8, reason = $1 WHERE clinic_id = 'c1'`, [REASON]);
        expect(
          {
            inside: (await F.query(`SELECT seat_limit FROM clinics WHERE id = 'c1'`)).rows,
            "a second connection": await db.query(`SELECT seat_limit FROM clinics WHERE id = 'c1'`),
          },
          "(1) c1's seat_limit inside F before COMMIT, and on a second connection",
        ).toEqual({ inside: [{ seat_limit: 8 }], "a second connection": [{ seat_limit: 5 }] });
        await F.query("COMMIT");
        expect(await limitOf(db), "(1) after COMMIT").toBe(8);

        // (2) One seat event and one subscription event.
        expect(
          { limit: await limitEventsAfter(db, eventsFrom), subscription: await subscriptionEventsAfter(db, subscriptionEventsFrom) },
          "(2) the events of F",
        ).toEqual({
          limit: [limitEvent("c1", 5, 8, "مشرف المنصة", admin, "founder")],
          subscription: [{ clinic_id: "c1", cause: "founder" }],
        });

        // (3) Each other cause: its own source, and the transaction's actor.
        let seats = 8;
        for (const cause of ["owner", "payment", "scheduled_job"]) {
          const from = await lastLimitEventId(db);
          const old = seats;
          seats += 1;
          await runTx(db.ownerUrl, { cause }, [SET_SEATS(seats)]);
          expect(await limitEventsAfter(db, from), `(3) cause ${cause}: seats ${old} → ${seats}`).toEqual([
            limitEvent("c1", old, seats, admin, admin, cause),
          ]);
        }
        expect(await limitOf(db), "(3) the limit follows the last").toBe(11);

        // (4) The same seats, with a new reason: no seat event.
        {
          const from = await lastLimitEventId(db);
          await runTx(db.ownerUrl, { cause: "founder" }, [
            { sql: `UPDATE subscriptions SET seats = 11, reason = $1 WHERE clinic_id = 'c1'`, params: ["سبب آخر"] },
          ]);
          expect({ events: await limitEventsAfter(db, from), limit: await limitOf(db) }, "(4) seats set to the current value").toEqual({
            events: [],
            limit: 11,
          });
        }

        // (5) Seats 0 gives limit 0.
        {
          const from = await lastLimitEventId(db);
          await founderTx(db.ownerUrl, 0);
          expect({ events: await limitEventsAfter(db, from), limit: await limitOf(db) }, "(5) seats 0").toEqual({
            events: [limitEvent("c1", 11, 0, admin, admin, "founder")],
            limit: 0,
          });
        }

        // (6) BEGIN, seats 12, ROLLBACK: nothing changed.
        {
          const stateBefore = await tablesText(db, STATE);
          const R = await openTx(db, defer, { cause: "founder" }, [SET_SEATS(12)]);
          const inside = (await R.query(`SELECT seat_limit FROM clinics WHERE id = 'c1'`)).rows;
          await R.query("ROLLBACK");
          expect(
            { inside, after: await tablesText(db, STATE), limit: await limitOf(db), seats: await seatsOf(db) },
            "(6) seats 12 inside a transaction that is rolled back",
          ).toEqual({ inside: [{ seat_limit: 12 }], after: stateBefore, limit: 0, seats: 0 });
        }

        // (7) A change of only reason, override or status: the limit stays, no seat event.
        for (const [label, set, params] of [
          ["only the reason", `reason = $1`, ["سبب ثالث"]],
          ["only the price override", `price_per_seat_override_halalas = 1500, reason = $1`, [REASON]],
          ["only the status", `status = 'cancelled', reason = $1`, ["إلغاء"]],
        ] as const) {
          const from = await lastLimitEventId(db);
          const subscriptionFrom = await lastSubscriptionEventId(db);
          await runTx(db.ownerUrl, { cause: "founder" }, [{ sql: `UPDATE subscriptions SET ${set} WHERE clinic_id = 'c1'`, params: [...params] }]);
          expect(
            {
              "seat events": await limitEventsAfter(db, from),
              limit: await limitOf(db),
              "subscription events": (await subscriptionEventsAfter(db, subscriptionFrom)).length,
            },
            `(7) ${label}`,
          ).toEqual({ "seat events": [], limit: 0, "subscription events": 1 });
        }
      }),
    ONE_SERVER_MS,
  );

  it(
    "SS5: if either side fails, neither changes: no cause, a negative seat count, a planted refusal on clinics or on seat_limit_events, and an app role with no right to update clinics all leave the subscription, its events, the clinic and its events as they were",
    () =>
      withCleanup(async (defer) => {
        // Done-when 2, negative. Each case asserts `subscriptions`,
        // `subscription_events`, `clinics` and `seat_limit_events` unchanged.
        // On main (a) is GREEN (a guard: 22023 and 23514 come from 0018).
        // (b), (c) and (d) are red: the update succeeds, because nothing
        // writes clinics.
        const db = await templateCopy(defer, "ss5");
        const before = await tablesText(db, STATE);

        // (a)
        expect(
          {
            "no cause": saidWith(await pgError(() => runTx(db.ownerUrl, {}, [SET_SEATS(9)]))),
            "seats -1": saidWith(await pgError(() => runTx(db.ownerUrl, { cause: "founder" }, [SET_SEATS(-1)]))),
          },
          "(a) no cause, and a negative seat count",
        ).toEqual({ "no cause": "22023", "seats -1": "23514 subscriptions_seats_check" });
        expect(await tablesText(db, STATE), "(a) the four tables").toEqual(before);

        // (b) A planted BEFORE UPDATE trigger on clinics that raises P0001, on a copy.
        {
          const b = await copyOf(await migratedTemplate(), "ss5b");
          defer(b.drop);
          const stateB = await tablesText(b, STATE);
          await b.query(
            `CREATE FUNCTION zz_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
             BEGIN RAISE EXCEPTION 'planted' USING ERRCODE = 'P0001'; END $$`,
          );
          await b.query(`CREATE TRIGGER zz_refuse BEFORE UPDATE ON clinics FOR EACH ROW EXECUTE FUNCTION zz_refuse()`);
          expect(said(await pgError(() => founderTx(b.ownerUrl, 12))), "(b) FOUNDER_TX(12) with a refusing trigger on clinics").toBe("P0001");
          expect(await tablesText(b, STATE), "(b) the four tables").toEqual(stateB);
        }

        // (c) A planted check on seat_limit_events that 12 fails, on a copy.
        {
          const c = await copyOf(await migratedTemplate(), "ss5c");
          defer(c.drop);
          const stateC = await tablesText(c, STATE);
          await c.query(`ALTER TABLE seat_limit_events ADD CONSTRAINT zz CHECK (new_limit < 11) NOT VALID`);
          expect(saidWith(await pgError(() => founderTx(c.ownerUrl, 12))), "(c) FOUNDER_TX(12) with a check on seat_limit_events").toBe("23514 zz");
          expect(await tablesText(c, STATE), "(c) the four tables").toEqual(stateC);
        }

        // (d) mada_app may update subscriptions and insert events, but not update clinics, on a copy.
        {
          const d = await copyOf(await migratedTemplate(), "ss5d");
          defer(d.drop);
          await d.query(`GRANT UPDATE ON subscriptions TO mada_app`);
          await d.query(`GRANT INSERT ON subscription_events TO mada_app`);
          const stateD = await tablesText(d, STATE);
          const own = { clinic: "c1", cause: "owner" };
          expect(
            await asApp(d, own, [{ sql: `UPDATE subscriptions SET seats = 9, reason = $1 WHERE clinic_id = 'c1'`, params: [REASON] }]),
            "(d) mada_app: UPDATE subscriptions SET seats = 9",
          ).toEqual({ code: "42501", message: "permission denied for table clinics" });
          expect(await tablesText(d, STATE), "(d) the four tables").toEqual(stateD);

          // Control, on the same copy: a change that moves no limit succeeds with one event, so the grants work.
          const from = await lastSubscriptionEventId(d);
          expect(
            await asApp(d, own, [{ sql: `UPDATE subscriptions SET status = 'cancelled', reason = $1 WHERE clinic_id = 'c1'`, params: [REASON] }]),
            "(d) control: mada_app: UPDATE subscriptions SET status = 'cancelled'",
          ).toEqual({ rows: [] });
          expect(await subscriptionEventsAfter(d, from), "(d) control: one event").toEqual([{ clinic_id: "c1", cause: "owner" }]);
        }
      }),
    ONE_SERVER_MS,
  );

  it(
    "SS6: nothing but the subscription writes seat_limit: a direct update is refused 55000 for the superuser with or without a cause or the actor setting, an update of every row too, while the same value or a name-only update passes; with the guard disabled the same write makes drift",
    () =>
      withCleanup(async (defer) => {
        // Done-when 1. As admin on a copy with c1 and c2.
        // On main the first UPDATE succeeds, not 55000.
        const db = await fixtureDb(defer, "ss6");
        const direct = `UPDATE clinics SET seat_limit = 3 WHERE id = 'c1'`;

        // (1) On its own.
        expect(said(await pgError(() => runTx(db.ownerUrl, {}, [direct]))), "(1) UPDATE clinics SET seat_limit = 3").toBe("55000");

        const before = await tablesText(db, STATE);
        expect(
          {
            "with mada.seat_limit_by": said(await pgError(() => runTx(db.ownerUrl, { by: "x" }, [direct]))),
            "with the cause founder": said(await pgError(() => runTx(db.ownerUrl, { cause: "founder" }, [direct]))),
            "every row, seat_limit + 1": said(await pgError(() => runTx(db.ownerUrl, {}, [`UPDATE clinics SET seat_limit = seat_limit + 1`]))),
          },
          "(2) the other refused forms",
        ).toEqual({ "with mada.seat_limit_by": "55000", "with the cause founder": "55000", "every row, seat_limit + 1": "55000" });
        expect(
          {
            "the same value": said(await pgError(() => runTx(db.ownerUrl, {}, [`UPDATE clinics SET seat_limit = 5 WHERE id = 'c1'`]))),
            "name = name": said(await pgError(() => runTx(db.ownerUrl, {}, [`UPDATE clinics SET name = name WHERE id = 'c1'`]))),
          },
          "(3) writes that don't change the limit",
        ).toEqual({ "the same value": "ok", "name = name": "ok" });
        expect(await tablesText(db, STATE), "(4) the four tables after all of it").toEqual(before);

        // (5) Control: with the guard disabled, the same write makes drift.
        await db.query(`ALTER TABLE clinics DISABLE TRIGGER clinics_seat_limit_guard`);
        const from = await lastLimitEventId(db);
        expect(said(await pgError(() => runTx(db.ownerUrl, { cause: "founder" }, [direct]))), "(5) control: the same UPDATE, guard disabled").toBe("ok");
        const admin = await adminRole(db);
        expect(
          { limit: await limitOf(db), seats: await seatsOf(db), events: await limitEventsAfter(db, from) },
          "(5) control: a limit that disagrees with the seats, and an event",
        ).toEqual({ limit: 3, seats: 5, events: [limitEvent("c1", 5, 3, admin, admin, "founder")] });
      }),
    ONE_SERVER_MS,
  );

  it(
    "SS7: every seat change has a source in the allowed set: the 0012 row `migration`, a new clinic `clinic_created` whatever cause is set, a trial default's 3 seats moving the limit with two `clinic_created` events, and a bogus or missing source is refused by the table",
    () =>
      withCleanup(async (defer) => {
        // Done-when 4. A template copy. On main the column `source` is not
        // in information_schema, asserted before any read of it.
        const db = await templateCopy(defer, "ss7");
        expect(
          await db.query(
            `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'seat_limit_events' AND column_name = 'source'`,
          ),
          "seat_limit_events has a column `source`",
        ).toEqual([{ column_name: "source" }]);

        // (a) The 0012 row.
        expect(
          await db.query(`SELECT clinic_id, old_limit, new_limit, source FROM seat_limit_events ORDER BY id`),
          "(a) a fresh copy's seat events",
        ).toEqual([{ clinic_id: "c1", old_limit: null, new_limit: 5, source: "migration" }]);

        // (b) A new clinic, with the cause `founder` set first.
        await runTx(db.ownerUrl, { cause: "founder" }, [
          { sql: `INSERT INTO clinics(id, name, "createdAt") VALUES ('cN', 'عيادة جديدة', $1)`, params: [CREATED_AT] },
        ]);
        expect(
          await db.query(`SELECT clinic_id, old_limit, new_limit, source FROM seat_limit_events WHERE clinic_id = 'cN' ORDER BY id`),
          "(b) cN's events, with the cause `founder` set",
        ).toEqual([
          // #134 (PR 134-0): red on main until 134a merges, by design. The
          // trial's 3 seats move the limit from 5 to 3 in the same statement.
          { clinic_id: "cN", old_limit: null, new_limit: 5, source: "clinic_created" },
          { clinic_id: "cN", old_limit: 5, new_limit: 3, source: "clinic_created" },
        ]);

        // (c) A copy whose default subscription is a 3-seat trial (#134's shape).
        {
          const t = await copyOf(await migratedTemplate(), "ss7t");
          defer(t.drop);
          await t.query(
            `CREATE OR REPLACE FUNCTION public.subscription_create_default() RETURNS trigger LANGUAGE plpgsql VOLATILE
             SET search_path = public, pg_temp AS $$
             DECLARE saved text := current_setting('mada.subscription_cause', true);
             BEGIN
               PERFORM set_config('mada.subscription_cause', 'clinic_created', true);
               INSERT INTO public.subscriptions(clinic_id, status, plan_code, plan_version, seats,
                 price_per_seat_override_halalas, current_period_start, current_period_end, reason)
               VALUES (NEW.id, 'trialing', NULL, NULL, 3, NULL, now(), NULL, NULL);
               PERFORM set_config('mada.subscription_cause', coalesce(saved, ''), true);
               RETURN NULL;
             END $$`,
          );
          await t.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('cT', 'عيادة تجريبية', $1)`, [CREATED_AT]);
          expect(
            {
              "cT's limit": await limitOf(t, "cT"),
              "cT's seats": await seatsOf(t, "cT"),
              events: await t.query(`SELECT clinic_id, old_limit, new_limit, source FROM seat_limit_events WHERE clinic_id = 'cT' ORDER BY id`),
            },
            "(c) a clinic inserted with a 3-seat default",
          ).toEqual({
            "cT's limit": 3,
            "cT's seats": 3,
            events: [
              { clinic_id: "cT", old_limit: null, new_limit: 5, source: "clinic_created" },
              { clinic_id: "cT", old_limit: 5, new_limit: 3, source: "clinic_created" },
            ],
          });
        }

        // (d) Every stored source is in the set.
        const stored = (await db.query(`SELECT DISTINCT source FROM seat_limit_events ORDER BY 1`)).map((r) => r.source as string);
        expect(
          stored.filter((s) => !SOURCES.includes(s)),
          `(d) sources outside the set, of ${JSON.stringify(stored)}`,
        ).toEqual([]);

        // (e) The table refuses a source of its own making and a missing one.
        const insert = (source: string | null) =>
          pgError(() =>
            db.query(
              `INSERT INTO seat_limit_events(clinic_id, old_limit, new_limit, actor, db_role, at, source) VALUES ('c1', 5, 6, 'x', 'x', now(), $1)`,
              [source],
            ),
          );
        expect(
          { bogus: saidWith(await insert("bogus")), missing: saidWith(await insert(null)) },
          "(e) INSERT INTO seat_limit_events with source 'bogus', and with NULL",
        ).toEqual({ bogus: "23514 seat_limit_events_source_check", missing: "23502" });
      }),
    ONE_SERVER_MS,
  );

  it(
    "SS8: staff_add, staff_reactivate and staff_deactivate are the 0018 functions, and a seat change takes the clinic's lock, so an add waits for an uncommitted change, a committed lower limit refuses an add and a reactivation, a rolled-back higher one changes nothing, and a committed higher one lets an add in",
    () =>
      withCleanup(async (defer) => {
        // Done-when 5. On main (a) is GREEN (a guard) and (b)'s first probe
        // returns `added`, not 55P03, because no clinic lock is held.
        const db = await templateCopy(defer, "ss8");

        // (a) The three function definitions, against a database at 0001–0018.
        const FUNCTIONS = ["staff_add", "staff_reactivate", "staff_deactivate"];
        const hashes = (query: Db["query"]) =>
          query(
            `SELECT p.proname, md5(pg_get_functiondef(p.oid)) AS md5 FROM pg_proc p
             WHERE p.pronamespace = 'public'::regnamespace AND p.proname = ANY($1::text[]) ORDER BY 1`,
            [FUNCTIONS],
          );
        const old = await createTestDb();
        defer(old.drop);
        expect(await applyEach(old.ownerUrl, BEFORE_0019), "(a) control: 0001–0018 as admin").toEqual(applied(BEFORE_0019));
        const wanted = await hashes((sql, params) => runOn(old.ownerUrl, sql, params));
        expect(wanted.length, "(a) the three functions exist at 0018").toBe(3);
        expect(await hashes(db.query), "(a) md5 of pg_get_functiondef, against a database at 0001–0018").toEqual(wanted);

        // Control: a copy whose staff_add gains a comment differs.
        {
          const c = await copyOf(await migratedTemplate(), "ss8c");
          defer(c.drop);
          const def = String((await c.query(`SELECT pg_get_functiondef(to_regprocedure('public.staff_add(text,text,text,text,text,text)')) AS d`))[0].d);
          const changed = def.replace(/\nBEGIN\n/, "\nBEGIN\n  -- control\n");
          expect(changed === def, "(a) control: the comment was added to the definition").toBe(false);
          await c.query(changed);
          const now = await hashes(c.query);
          expect(
            now.map((h, i) => h.md5 === wanted[i].md5),
            "(a) control: only staff_add differs",
          ).toEqual(wanted.map((h) => h.proname !== "staff_add"));
        }

        // (b) c1 at limit 5, with the owner and one active therapist (2 used) and one deactivated therapist.
        for (const [id, email] of [
          ["o1", "o1@ss8.test"],
          ["t1", "t1@ss8.test"],
          ["t2", "t2@ss8.test"],
        ]) {
          await db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, 'حساب اختبار', NULL, $2, $3)`, [id, email, CREATED_AT]);
        }
        await db.query(
          `INSERT INTO memberships(staff_id, clinic_id, role, "createdAt", deactivated_at)
           VALUES ('o1', 'c1', 'owner', $1, NULL), ('t1', 'c1', 'therapist', $1, NULL), ('t2', 'c1', 'therapist', $1, now())`,
          [CREATED_AT],
        );
        expect(
          {
            limit: await limitOf(db),
            used: (await db.query(`SELECT count(*)::int AS n FROM memberships WHERE clinic_id = 'c1' AND deactivated_at IS NULL`))[0].n,
          },
          "(b) setup: c1's limit and seats used",
        ).toEqual({ limit: 5, used: 2 });

        let phone = 700;
        /** staff_add as mada_app on one connection with a lock timeout, or the SQLSTATE it fails with. */
        const probe = async (lockTimeout: string | null) => {
          const client = new pg.Client({ connectionString: db.url });
          await client.connect();
          try {
            if (lockTimeout !== null) await client.query(`SET lock_timeout = '${lockTimeout}'`);
            phone += 1;
            const res = await client.query(`SELECT staff_add($1, $2, $3, $4, $5, $6) AS r`, [
              "c1",
              "o1",
              `u_ss8_${phone}`,
              "معالج اختبار",
              `+966500000${phone}`,
              null,
            ]);
            return res.rows[0].r as string;
          } catch (e) {
            return `ERR ${(e as PgErr).code}`;
          } finally {
            await client.end();
          }
        };
        const reactivate = async () =>
          (await runOn(db.url, `SELECT staff_reactivate($1, $2, $3) AS r`, ["c1", "o1", "t2"]))[0].r as string;

        // U = 2, which differs from the limit, so each FOUNDER_TX really updates the clinic's row.
        const held = await openTx(db, defer, { cause: "founder" }, [SET_SEATS(2)]);
        expect(await probe("300ms"), "(b) staff_add while F holds FOUNDER_TX(2) uncommitted").toBe("ERR 55P03");
        await held.query("COMMIT");
        expect(
          { "staff_add": await probe(null), "staff_reactivate of t2": await reactivate() },
          "(b) after F commits limit 2 with 2 used",
        ).toEqual({ staff_add: "seat_limit_reached", "staff_reactivate of t2": "seat_limit_reached" });

        const held2 = await openTx(db, defer, { cause: "founder" }, [SET_SEATS(3)]);
        await held2.query("ROLLBACK");
        expect(await probe(null), "(b) after F2's FOUNDER_TX(3) is rolled back").toBe("seat_limit_reached");

        await founderTx(db.ownerUrl, 3);
        expect(await probe(null), "(b) after F3 commits limit 3").toBe("added");
      }),
    ONE_SERVER_MS,
  );

  it(
    "SS9: no tracked source file updates the clinics table: the scan flags `UPDATE clinics` in any spelling, and finds no match in lib, app, components, scripts, verify or the root's own .ts and .mjs files",
    () => {
      // Done-when 1, code. No database. The scan flags any `UPDATE clinics`,
      // not only seat-limit writes: a future clinic-rename writer would have
      // to change this scan. On main scripts/founder.mjs matches (the
      // controls are green).
      const UPDATES_CLINICS = /\bupdate\s+(only\s+)?(public\.)?"?clinics"?\b/i;
      const DIRS = ["lib/", "app/", "components/", "scripts/", "verify/"];
      const TEXT_FILE = /\.(ts|tsx|js|mjs|cjs)$/;

      // The scan's controls, through the same expression.
      expect(
        {
          "UPDATE clinics SET seat_limit = $2": UPDATES_CLINICS.test("UPDATE clinics SET seat_limit = $2"),
          "update public.clinics": UPDATES_CLINICS.test("update public.clinics"),
          "UPDATE ONLY \"clinics\"": UPDATES_CLINICS.test('UPDATE ONLY "clinics"'),
          "SELECT seat_limit FROM clinics": UPDATES_CLINICS.test("SELECT seat_limit FROM clinics"),
          "UPDATE clinics_archive": UPDATES_CLINICS.test("UPDATE clinics_archive SET x = 1"),
        },
        "the scan's controls",
      ).toEqual({
        "UPDATE clinics SET seat_limit = $2": true,
        "update public.clinics": true,
        'UPDATE ONLY "clinics"': true,
        "SELECT seat_limit FROM clinics": false,
        "UPDATE clinics_archive": false,
      });

      const listed = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
        .split("\0")
        .filter((p) => p !== "")
        .filter((p) => DIRS.some((d) => p.startsWith(d)) || /^[^/]+\.(ts|mjs)$/.test(p))
        .filter((p) => TEXT_FILE.test(p))
        .sort();
      expect(listed.length, "the number of tracked files scanned").toBeGreaterThan(20);
      expect(listed, "the scan reads the founder script").toContain("scripts/founder.mjs");
      const hits = listed.filter((p) => UPDATES_CLINICS.test(readFileSync(path.join(ROOT, p), "utf8")));
      expect(hits, "tracked files that contain an UPDATE of clinics").toEqual([]);
    },
    NO_SERVER_MS,
  );
});
