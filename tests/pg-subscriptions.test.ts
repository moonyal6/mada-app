import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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

// SB1–SB9 of #129 (every clinic has a subscription), written before the
// implementation, in a separate session, from the approved spec (v3) and the
// review's clarification for SB9. PR 129-0 ships them with no migration, so
// every one is red on main by design, until 129a merges. The edits E1–E4 are
// in pg-migrations (T1), pg-clinic-schema (S1), pg-rls (R4) and pg-seats
// (SL3), each marked "#129" where it stands.
//
// What each does on main, where migrations/0018_subscriptions.sql doesn't
// exist and neither `subscriptions` nor `subscription_events` does:
//  - SB1: (a)'s 0001–0017 control passes, then reading
//    migrations/0018_subscriptions.sql gives ENOENT, not "applied".
//  - SB2: (a)'s 0001–0017 control passes, then reading
//    migrations/0018_subscriptions.sql gives ENOENT, not P0001.
//  - SB3: the first read, c1's row in `subscriptions`, fails 42P01.
//  - SB4: (a) fails 42P01 reading `subscriptions`. (b)'s founder run exits 0,
//    then reading `subscriptions` fails 42P01. (c)'s UPDATE fails 42P01, not
//    22023. (d)'s DISABLE TRIGGER fails 42704 (no such trigger). (e)'s
//    insert succeeds (no trigger), then reading `subscription_events` fails
//    42P01.
//  - SB5, SB6, SB7, SB8, SB9: the first read of `subscriptions` as admin
//    fails 42P01.
//
// "Admin" is the harness's admin URL (`db.query`, `db.ownerUrl`), a
// superuser; its session_user is read with `SELECT session_user`. "As
// mada_app" is `db.url`, through `runTx`. A writer declares its cause with
// set_config('mada.subscription_cause', <cause>, true) in the transaction
// (`runTx`'s `cause` option). "Unchanged" means the `row::text` of both new
// tables is the same before and after. Every refused write is followed by
// that comparison.
//
// The tests import no app code: everything goes through SQL, the migration
// file as text, or the founder command. The helpers are copied from
// pg-seats.test.ts, pg-plans.test.ts and pg-founder.test.ts. Nothing is
// shared. Every value is a bound parameter, times come from the database
// clock, and rows are compared as `row::text` or `to_jsonb`.
//
// #130 (PR 130-0) edits this file on purpose (E10), each place marked "#130":
// SB3's trigger lists gain `subscriptions_seat_limit` and
// `clinics_seat_limit_guard`, and its function list gains
// `subscription_seat_limit` (red on main until 130a merges, by design); SB6's
// control updates `status` instead of `seats` (green on main and on 130a).

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = path.join(ROOT, "scripts", "founder.mjs");

/** One server on a template copy: the first test in a run also pays for the migrating server start. */
const ONE_SERVER_MS = 2 * SERVER_START_MS + 120_000;
/** A test with no server. */
const NO_SERVER_MS = 120_000;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const MIGRATION = "0018_subscriptions.sql";
const FOUNDER_REASON = "تجربة";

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

type PgErr = { code?: string; constraint?: string; column?: string; message: string };

/** The Postgres error a statement fails with, or null when it succeeds. */
async function pgError(run: () => Promise<unknown>): Promise<PgErr | null> {
  try {
    await run();
    return null;
  } catch (e) {
    const err = e as PgErr;
    return { code: err.code, constraint: err.constraint, column: err.column, message: err.message };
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
};

/**
 * One transaction on its own connection: BEGIN, then app.clinic_id and
 * mada.subscription_cause (transaction-local) when given, then each
 * statement in order, then COMMIT. The last statement's rows are returned. At
 * the first failure it rolls back and throws that error. The connection is
 * ended either way.
 */
async function runTx(url: string, options: TxOptions, statements: Statement[]): Promise<Row[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("BEGIN");
    if (options.clinic !== undefined) await client.query(`SELECT set_config('app.clinic_id', $1, true)`, [options.clinic]);
    if (options.cause !== undefined) await client.query(`SELECT set_config('mada.subscription_cause', $1, true)`, [options.cause]);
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

/** One statement as admin in its own transaction with `cause`; the Postgres error, or null. */
const asAdmin = (db: Db, cause: string | undefined, sql: string, params?: unknown[]) =>
  pgError(() => runTx(db.ownerUrl, { cause }, [{ sql, params }]));

/** What `asApp` gives: the last statement's rows, or the first failure's SQLSTATE. */
type AppOutcome = { rows: Row[] } | { code: string | undefined };

/** One transaction as mada_app, with c1's (or another) clinic context when given. */
async function asApp(db: Db, options: TxOptions, statements: Statement[]): Promise<AppOutcome> {
  try {
    return { rows: await runTx(db.url, options, statements) };
  } catch (e) {
    return { code: (e as PgErr).code };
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

const SUBSCRIPTION_TABLES = ["subscriptions", "subscription_events"];
/** Both new tables, as text: "unchanged" compares this before and after. */
const subscriptionState = (db: Db) => tablesText(db, SUBSCRIPTION_TABLES);

/** The database clock, as text (compared in SQL, never as a JS Date). */
const dbClock = async (db: Db) => (await db.query(`SELECT clock_timestamp()::text AS t`))[0].t as string;

/** The admin's session_user on `db`. */
const adminRole = async (db: Db) => (await db.query(`SELECT session_user AS r`))[0].r as string;

/** One subscription, as text. */
const rowText = async (db: Db, clinic: string) =>
  (await db.query(`SELECT s::text AS r FROM subscriptions s WHERE s.clinic_id = $1`, [clinic])).map((r) => r.r as string);

const eventCount = async (db: Db, clinic?: string) =>
  Number(
    (
      await db.query(`SELECT count(*) AS n FROM subscription_events WHERE $1::text IS NULL OR clinic_id = $1`, [
        clinic ?? null,
      ])
    )[0].n,
  );

/** The clinics that have no subscription, as admin. */
const clinicsWithoutSubscription = async (db: Db) =>
  (await db.query(`SELECT c.id FROM clinics c LEFT JOIN subscriptions s ON s.clinic_id = c.id WHERE s.clinic_id IS NULL ORDER BY 1`)).map(
    (r) => r.id as string,
  );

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

/** The events with an id above `after`, in id order, as `parts` gives them; `window` is whether `at` lies in [t0, t1]. */
const eventsAfter = (db: Db, after: number, t0: string, t1: string) =>
  db.query(
    `SELECT clinic_id, cause, db_role, ${parts("old_values", "old_")}, ${parts("new_values", "new_")},
            (at BETWEEN $2::timestamptz AND $3::timestamptz) AS in_window
     FROM subscription_events WHERE id > $1 ORDER BY id`,
    [after, t0, t1],
  );

const lastEventId = async (db: Db) => Number((await db.query(`SELECT coalesce(max(id), 0) AS n FROM subscription_events`))[0].n);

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

/* ─── Plans (pg-plans.test.ts) ─────────────────────────────────────────── */

const DASH = "impact_dashboard";

type PlanFields = {
  code: string;
  version: number;
  name_ar: string;
  name_en: string;
  price_per_seat_halalas: number;
  min_seats: number;
  max_seats: number;
  report_allowance_per_seat: number | null;
  features: string[];
  active: boolean;
  public: boolean;
  created_at: string;
};

/** The defaults of `insertPlan`: an inactive enterprise version. */
const PLAN_DEFAULTS: PlanFields = {
  code: "enterprise",
  version: 1,
  name_ar: "خطة",
  name_en: "Plan",
  price_per_seat_halalas: 5000,
  min_seats: 1,
  max_seats: 9999,
  report_allowance_per_seat: null,
  features: [],
  active: false,
  public: false,
  created_at: CREATED_AT,
};

const CLINIC_PLAN: Partial<PlanFields> = {
  code: "clinic",
  price_per_seat_halalas: 2000,
  min_seats: 2,
  max_seats: 50,
  report_allowance_per_seat: null,
  features: [DASH],
};

/** Inserts one plans row as admin, every value a bound parameter. */
async function insertPlan(db: Db, overrides: Partial<PlanFields> = {}): Promise<void> {
  const p = { ...PLAN_DEFAULTS, ...overrides };
  await db.query(
    `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats,
                       report_allowance_per_seat, features, active, public, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[], $10, $11, $12)`,
    [
      p.code,
      p.version,
      p.name_ar,
      p.name_en,
      p.price_per_seat_halalas,
      p.min_seats,
      p.max_seats,
      p.report_allowance_per_seat,
      p.features,
      p.active,
      p.public,
      p.created_at,
    ],
  );
}

/* ─── The founder command (pg-founder.test.ts) ─────────────────────────── */

type Ran = { code: number | null; stdout: string; stderr: string };

/**
 * Spawns `node scripts/founder.mjs` with `args` as its argv, never through a
 * shell, in a new empty directory, with exactly PATH and DATABASE_OWNER_URL
 * as its environment. A run still going after 30 s is killed, by its PID.
 */
function runFounder(args: string[], ownerUrl: string): Promise<Ran> {
  const cwd = mkdtempSync(path.join(tmpdir(), "mada-founder-"));
  const childEnv: Record<string, string> = { PATH: process.env.PATH ?? "", DATABASE_OWNER_URL: ownerUrl };
  return new Promise<Ran>((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      cwd,
      env: childEnv as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (stdout += d));
    child.stderr.on("data", (d: string) => (stderr += d));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, 30_000);
    child.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error(`founder ${JSON.stringify(args)} did not exit within 30 s.\nstdout: ${stdout}\nstderr: ${stderr}`));
      else resolve({ code, stdout, stderr });
    });
  }).finally(() => rmSync(cwd, { recursive: true, force: true }));
}

/* ─── Tests ────────────────────────────────────────────────────────────── */

/** The columns of c1's backfilled subscription and of any new clinic's, as the tests read them. */
const SUBSCRIPTION_COLUMNS = `clinic_id, status, plan_code, plan_version, seats, price_per_seat_override_halalas, current_period_end, reason`;

/**
 * #134 (PR 134-0): the new-clinic columns, with the period's start and end as
 * epoch milliseconds, so `endIsTrialRule` can judge the end.
 */
const NEW_CLINIC_COLUMNS = `clinic_id, status, plan_code, plan_version, seats, price_per_seat_override_halalas, reason,
  floor(extract(epoch FROM current_period_start) * 1000)::float8 AS start_ms,
  floor(extract(epoch FROM current_period_end) * 1000)::float8 AS end_ms`;

const DAY_MS = 86_400_000;
const RIYADH_MS = 3 * 3_600_000;

/** The trial's end by the JS rule: 00:00 Riyadh, 30 Riyadh dates after the start's date. */
const trialEndMs = (startMs: number) => (Math.floor((startMs + RIYADH_MS) / DAY_MS) + 30) * DAY_MS - RIYADH_MS;

/** A new-clinic row with its start and end replaced by whether the end follows the trial rule. */
function withEndJudged(row: Row): Row {
  const { start_ms, end_ms, ...rest } = row as Row & { start_ms: number; end_ms: number | null };
  return { ...rest, end_is_trial_rule: end_ms === null ? null : end_ms === trialEndMs(start_ms) };
}

describe("every clinic has a subscription (#129)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "SB1: 0018_subscriptions.sql under a BYPASSRLS owner gives each existing clinic one comped subscription with seats equal to its limit, no plan, no override and no end, with one `migration` event each, and changes no other table",
    () =>
      withCleanup(async (defer) => {
        // Done-when "every clinic has one" and "every change recorded" (D9).
        // No server. On main (c)'s 0001–0017 control passes, then reading
        // migrations/0018_subscriptions.sql gives ENOENT, not "applied".

        // (a) A BYPASSRLS owner that isn't a superuser: the control.
        const a = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(a.url, BEFORE_0018), `(a) control: 0001–0017 as ${a.role}`).toEqual(applied(BEFORE_0018));

        // (b) As admin: c1 stays at 5, cA's limit is updated to 3, cB is at
        // 7 and cZ at 0, with memberships.
        await a.db.query(
          `INSERT INTO clinics(id, name, "createdAt", seat_limit) VALUES ('cA', 'عيادة أ', $1, 5), ('cB', 'عيادة ب', $1, 7), ('cZ', 'عيادة ز', $1, 0)`,
          [CREATED_AT],
        );
        await a.db.query(`UPDATE clinics SET seat_limit = 3 WHERE id = 'cA'`);
        for (const [id, clinic, role] of [
          ["oA", "cA", "owner"],
          ["tA", "cA", "therapist"],
          ["oB", "cB", "owner"],
          ["tB", "cB", "therapist"],
          ["oZ", "cZ", "owner"],
        ]) {
          await a.db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, 'حساب اختبار', NULL, $2, $3)`, [
            id,
            `${id.toLowerCase()}@sb1.test`,
            CREATED_AT,
          ]);
          await a.db.query(`INSERT INTO memberships(staff_id, clinic_id, role, "createdAt") VALUES ($1, $2, $3, $4)`, [
            id,
            clinic,
            role,
            CREATED_AT,
          ]);
        }
        const OTHERS = ["clinics", "memberships", "seat_limit_events", "staff_events", "plans"];
        const othersBefore = await tablesText(a.db, OTHERS);
        const ids = (await a.db.query(`SELECT id FROM clinics ORDER BY id`)).map((r) => r.id as string);
        expect(ids, "setup: the clinics").toEqual(["c1", "cA", "cB", "cZ"]);

        // (c) Apply 0018 between two reads of the database clock.
        const t0 = await dbClock(a.db);
        const result = await applyEach(a.url, [MIGRATION]);
        const t1 = await dbClock(a.db);
        expect(result, `(c) ${MIGRATION} as ${a.role}`).toEqual(applied([MIGRATION]));

        // (d)
        expect(
          await a.db.query(`SELECT ${SUBSCRIPTION_COLUMNS} FROM subscriptions ORDER BY clinic_id`),
          "(d) one subscription per clinic",
        ).toEqual(
          ["c1", "cA", "cB", "cZ"].map((id, n) => ({
            clinic_id: id,
            status: "comped",
            plan_code: null,
            plan_version: null,
            seats: [5, 3, 7, 0][n],
            price_per_seat_override_halalas: null,
            current_period_end: null,
            reason: null,
          })),
        );
        expect(
          (
            await a.db.query(
              `SELECT count(DISTINCT current_period_start)::int AS distinct_starts,
                      bool_and(current_period_start BETWEEN $1::timestamptz AND $2::timestamptz) AS in_window
               FROM subscriptions`,
              [t0, t1],
            )
          )[0],
          "(d) every current_period_start is equal and within [t0, t1]",
        ).toEqual({ distinct_starts: 1, in_window: true });

        // (e) One event per clinic, in clinic id order; new_values is the row.
        const role = a.role;
        expect(
          await a.db.query(
            `SELECT e.clinic_id, e.cause, e.old_values IS NULL AS old_is_null, e.db_role,
                    (e.new_values - 'current_period_start' - 'current_period_end') = (to_jsonb(s) - 'current_period_start' - 'current_period_end') AS rest_matches,
                    ((e.new_values->>'current_period_start')::timestamptz = s.current_period_start) AS start_matches,
                    ((e.new_values->>'current_period_end')::timestamptz IS NOT DISTINCT FROM s.current_period_end) AS end_matches,
                    (e.at BETWEEN $1::timestamptz AND $2::timestamptz) AS in_window
             FROM subscription_events e JOIN subscriptions s ON s.clinic_id = e.clinic_id
             ORDER BY e.id`,
            [t0, t1],
          ),
          "(e) the events",
        ).toEqual(
          ids.map((id) => ({
            clinic_id: id,
            cause: "migration",
            old_is_null: true,
            db_role: role,
            rest_matches: true,
            start_matches: true,
            end_matches: true,
            in_window: true,
          })),
        );
        expect(await eventCount(a.db), "(e) no other event").toBe(4);

        // (f)
        expect(await tablesText(a.db, OTHERS), "(f) clinics, memberships, seat_limit_events, staff_events and plans").toEqual(
          othersBefore,
        );
      }),
    NO_SERVER_MS,
  );

  it(
    "SB2: 0018_subscriptions.sql under an owner without BYPASSRLS fails P0001 naming the role and leaves no table, function or trigger behind",
    () =>
      withCleanup(async (defer) => {
        // Done-when "the guard refuses a role that RLS would blind" (D11). No
        // server. On main (b) gives ENOENT, not P0001.
        const a = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(a.url, BEFORE_0018), `(a) control: 0001–0017 as ${a.role}`).toEqual(applied(BEFORE_0018));
        await runOn(testDatabaseUrl(), `ALTER ROLE ${a.role} NOBYPASSRLS`);

        // (b)
        const err = await pgError(() => applyAs(a.url, readMigration(MIGRATION)));
        expect(err, `(b) ${MIGRATION} as ${a.role} without BYPASSRLS`).toMatchObject({
          code: "P0001",
          message: expect.stringContaining(a.role),
        });

        // (c)
        expect(
          {
            subscriptions: (await a.db.query(`SELECT to_regclass('public.subscriptions')::text AS t`))[0].t,
            subscription_events: (await a.db.query(`SELECT to_regclass('public.subscription_events')::text AS t`))[0].t,
            "subscription_* functions": await a.db.query(
              `SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname LIKE 'subscription\\_%' ORDER BY 1`,
            ),
            "triggers on clinics": await a.db.query(
              `SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.clinics'::regclass AND NOT tgisinternal ORDER BY 1`,
            ),
          },
          "(c) nothing is left behind",
        ).toEqual({
          subscriptions: null,
          subscription_events: null,
          "subscription_* functions": [],
          "triggers on clinics": [{ tgname: "clinics_seat_limit_changed" }, { tgname: "clinics_seat_limit_inserted" }],
        });
      }),
    NO_SERVER_MS,
  );

  it(
    "SB3: a fresh database has both tables with the named constraints, keys and policies, the eight triggers, and five invoker functions with a pinned search_path that mada_app may not execute",
    () =>
      withCleanup(async (defer) => {
        // Done-when "the objects are exactly as specified". A template copy,
        // no server. On main the first read, c1's row, fails 42P01.
        const db = await templateCopy(defer, "sb3");
        expect(
          await db.query(`SELECT clinic_id, status, seats FROM subscriptions WHERE clinic_id = 'c1'`),
          "c1's subscription",
        ).toEqual([{ clinic_id: "c1", status: "comped", seats: 5 }]);

        const constraints = await db.query(
          `SELECT conrelid::regclass::text AS tbl, conname, contype::text AS contype FROM pg_constraint
           WHERE conrelid IN ('public.subscriptions'::regclass, 'public.subscription_events'::regclass) AND contype IN ('p', 'f', 'c')
           ORDER BY 1, 2`,
        );
        const want = (tbl: string, contype: string, names: string[]) => names.map((conname) => ({ tbl, conname, contype }));
        const expectedConstraints = [
          // #143 (PR 143a-0): 0031 adds subscription_events_actor_check; red on
          // main until 143a merges, by design.
          ...want("subscription_events", "c", ["subscription_events_actor_check", "subscription_events_cause_check"]),
          ...want("subscription_events", "f", ["subscription_events_clinic_id_fkey"]),
          ...want("subscription_events", "p", ["subscription_events_pkey"]),
          ...want("subscriptions", "c", [
            "subscriptions_enterprise_price_check",
            "subscriptions_paid_plan_check",
            "subscriptions_period_check",
            "subscriptions_plan_pair_check",
            "subscriptions_price_override_check",
            "subscriptions_reason_check",
            "subscriptions_seats_check",
            "subscriptions_status_check",
          ]),
          ...want("subscriptions", "f", ["subscriptions_clinic_id_fkey", "subscriptions_plan_fkey"]),
          ...want("subscriptions", "p", ["subscriptions_pkey"]),
        ].sort((x, y) => (x.tbl + x.conname < y.tbl + y.conname ? -1 : 1));
        expect(
          [...constraints].sort((x, y) => (String(x.tbl) + String(x.conname) < String(y.tbl) + String(y.conname) ? -1 : 1)),
          "constraints (contype p, f, c)",
        ).toEqual(expectedConstraints);

        const fkColumns = (col: "conkey" | "confkey", rel: "conrelid" | "confrelid") =>
          `(SELECT array_agg(a.attname::text ORDER BY k.n) FROM unnest(${col}) WITH ORDINALITY AS k(attnum, n)
            JOIN pg_attribute a ON a.attrelid = ${rel} AND a.attnum = k.attnum)`;
        const [rls1, rls2] = [
          await db.query(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.subscriptions'::regclass`),
          await db.query(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.subscription_events'::regclass`),
        ];
        const triggerSql = `SELECT c.relname AS tbl, t.tgname, t.tgenabled, p.proname,
                    concat_ws(' OR ', CASE WHEN t.tgtype & 4 > 0 THEN 'INSERT' END, CASE WHEN t.tgtype & 16 > 0 THEN 'UPDATE' END,
                              CASE WHEN t.tgtype & 8 > 0 THEN 'DELETE' END, CASE WHEN t.tgtype & 32 > 0 THEN 'TRUNCATE' END) AS events,
                    CASE WHEN t.tgtype & 2 > 0 THEN 'BEFORE' WHEN t.tgtype & 64 > 0 THEN 'INSTEAD OF' ELSE 'AFTER' END AS timing,
                    CASE WHEN t.tgtype & 1 > 0 THEN 'ROW' ELSE 'STATEMENT' END AS level
             FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid JOIN pg_class c ON c.oid = t.tgrelid
             WHERE NOT t.tgisinternal AND c.oid = ANY($1::regclass[]) ORDER BY 1, 2`;
        expect(
          {
            "foreign keys": await db.query(
              `SELECT conname, conrelid::regclass::text AS tbl, ${fkColumns("conkey", "conrelid")} AS cols,
                      confrelid::regclass::text AS ref, ${fkColumns("confkey", "confrelid")} AS ref_cols,
                      confupdtype::text AS on_update, confdeltype::text AS on_delete
               FROM pg_constraint WHERE contype = 'f' AND conrelid IN ('public.subscriptions'::regclass, 'public.subscription_events'::regclass)
               ORDER BY 1`,
            ),
            "row security": { subscriptions: rls1[0], subscription_events: rls2[0] },
            policies: await db.query(
                `SELECT tablename, policyname, cmd, qual ~ 'app\\.clinic_id' AS using_names_clinic, with_check ~ 'app\\.clinic_id' AS check_names_clinic
                 FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('subscriptions', 'subscription_events') ORDER BY 1, 2`,
            ),
            "triggers on the new tables": await db.query(triggerSql, [["public.subscriptions", "public.subscription_events"]]),
            "triggers on clinics": (await db.query(triggerSql, [["public.clinics"]])).map((t) => ({
              tgname: t.tgname,
              tgenabled: t.tgenabled,
              proname: t.proname,
            })),
            "clinics_subscription_created": (await db.query(triggerSql, [["public.clinics"]])).filter(
              (t) => t.tgname === "clinics_subscription_created",
            ),
          },
          "keys, row security, policies and triggers",
        ).toEqual({
          "foreign keys": [
            {
              conname: "subscription_events_clinic_id_fkey",
              tbl: "subscription_events",
              cols: ["clinic_id"],
              ref: "clinics",
              ref_cols: ["id"],
              on_update: "a",
              on_delete: "a",
            },
            {
              conname: "subscriptions_clinic_id_fkey",
              tbl: "subscriptions",
              cols: ["clinic_id"],
              ref: "clinics",
              ref_cols: ["id"],
              on_update: "a",
              on_delete: "a",
            },
            {
              conname: "subscriptions_plan_fkey",
              tbl: "subscriptions",
              cols: ["plan_code", "plan_version"],
              ref: "plans",
              ref_cols: ["code", "version"],
              on_update: "a",
              on_delete: "a",
            },
          ],
          "row security": {
            subscriptions: { relrowsecurity: true, relforcerowsecurity: true },
            subscription_events: { relrowsecurity: true, relforcerowsecurity: true },
          },
          policies: [
            { tablename: "subscription_events", policyname: "clinic_isolation", cmd: "ALL", using_names_clinic: true, check_names_clinic: true },
            { tablename: "subscriptions", policyname: "clinic_isolation", cmd: "ALL", using_names_clinic: true, check_names_clinic: true },
          ],
          "triggers on the new tables": [
            { tbl: "subscription_events", tgname: "subscription_events_no_change", tgenabled: "O", proname: "subscription_refuse", events: "UPDATE OR DELETE", timing: "BEFORE", level: "ROW" },
            { tbl: "subscription_events", tgname: "subscription_events_no_truncate", tgenabled: "O", proname: "subscription_refuse", events: "TRUNCATE", timing: "BEFORE", level: "STATEMENT" },
            { tbl: "subscriptions", tgname: "subscriptions_guard", tgenabled: "O", proname: "subscription_guard", events: "INSERT OR UPDATE", timing: "BEFORE", level: "ROW" },
            { tbl: "subscriptions", tgname: "subscriptions_no_delete", tgenabled: "O", proname: "subscription_refuse", events: "DELETE", timing: "BEFORE", level: "ROW" },
            { tbl: "subscriptions", tgname: "subscriptions_no_truncate", tgenabled: "O", proname: "subscription_refuse", events: "TRUNCATE", timing: "BEFORE", level: "STATEMENT" },
            { tbl: "subscriptions", tgname: "subscriptions_record", tgenabled: "O", proname: "subscription_record", events: "INSERT OR UPDATE", timing: "AFTER", level: "ROW" },
            // 0019_seat_limit_follows_subscription.sql (#130, PR 130-0): red
            // on main until 130a merges, by design.
            { tbl: "subscriptions", tgname: "subscriptions_seat_limit", tgenabled: "O", proname: "subscription_seat_limit", events: "INSERT OR UPDATE", timing: "AFTER", level: "ROW" },
          ],
          "triggers on clinics": [
            { tgname: "clinics_seat_limit_changed", tgenabled: "O", proname: "seat_limit_record" },
            // #130 (PR 130-0): red on main until 130a merges, by design.
            { tgname: "clinics_seat_limit_guard", tgenabled: "O", proname: "seat_limit_guard" },
            { tgname: "clinics_seat_limit_inserted", tgenabled: "O", proname: "seat_limit_record" },
            { tgname: "clinics_subscription_created", tgenabled: "O", proname: "subscription_create_default" },
          ],
          clinics_subscription_created: [
            { tbl: "clinics", tgname: "clinics_subscription_created", tgenabled: "O", proname: "subscription_create_default", events: "INSERT", timing: "AFTER", level: "ROW" },
          ],
        });

        const functions = await db.query(
          `SELECT p.proname, p.prosecdef, p.provolatile::text AS volatility, l.lanname AS language, (SELECT array_agg(c ORDER BY c) FROM unnest(p.proconfig) AS c) AS proconfig,
                  EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0) AS public_holds_execute,
                  has_function_privilege('mada_app', p.oid, 'EXECUTE') AS mada_app_may_execute
           FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
           WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'subscription\\_%' AND p.proname NOT LIKE 'subscription\\_invoice%' ORDER BY 1`,
        );
        const pinned = "search_path=public, pg_temp";
        const invoker = (proconfig: string[]) => ({
          prosecdef: false,
          volatility: "v",
          language: "plpgsql",
          proconfig,
          public_holds_execute: false,
          mada_app_may_execute: false,
        });
        expect(functions, "the subscription_* functions").toEqual([
          { proname: "subscription_create_default", ...invoker([pinned]) },
          { proname: "subscription_guard", ...invoker([pinned]) },
          { proname: "subscription_record", ...invoker([pinned]) },
          { proname: "subscription_refuse", ...invoker([pinned]) },
          // #130 (PR 130-0): red on main until 130a merges, by design.
          { proname: "subscription_seat_limit", ...invoker([pinned]) },
        ]);
      }),
    ONE_SERVER_MS,
  );

  it(
    "SB4: a clinic created after the migration gets one comped subscription and one `clinic_created` event, also through founder.mjs, without the cause leaking into the rest of the transaction, and a cause set beforehand is restored (e); with the trigger disabled it gets none",
    () =>
      withCleanup(async (defer) => {
        // Done-when "every new clinic has one" (D8). Template copies, no
        // server. On main (a) fails 42P01, (b)'s run exits 0 and then the
        // read fails 42P01, (c)'s UPDATE fails 42P01 (not 22023), (d)'s
        // DISABLE TRIGGER fails 42704.

        // (a) One admin transaction, two clinics: the default limit and 2.
        const a = await templateCopy(defer, "sb4a");
        const client = new pg.Client({ connectionString: a.ownerUrl });
        await client.connect();
        let created: { subscriptions: Row[]; events: Row[] };
        try {
          await client.query("BEGIN");
          await client.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('cN', 'عيادة جديدة', $1)`, [CREATED_AT]);
          await client.query(`INSERT INTO clinics(id, name, "createdAt", seat_limit) VALUES ('cM', 'عيادة م', $1, 2)`, [CREATED_AT]);
          created = {
            subscriptions: (
              await client.query(
                `SELECT ${NEW_CLINIC_COLUMNS}, (current_period_start = now()) AS starts_now FROM subscriptions WHERE clinic_id IN ('cN', 'cM') ORDER BY clinic_id`,
              )
            ).rows.map(withEndJudged) as Row[],
            events: (
              await client.query(
                `SELECT clinic_id, cause, old_values IS NULL AS old_is_null FROM subscription_events WHERE clinic_id IN ('cN', 'cM') ORDER BY clinic_id`,
              )
            ).rows as Row[],
          };
          await client.query("COMMIT");
        } catch (e) {
          await client.query("ROLLBACK").catch(() => {});
          throw e;
        } finally {
          await client.end();
        }
        // #134 (PR 134-0): red on main until 134a merges, by design. A new
        // clinic is on a trial: seats 3 whatever its limit, and the end is the
        // trial rule's.
        const row = (id: string, seats: number) => ({
          clinic_id: id,
          status: "trialing",
          plan_code: null,
          plan_version: null,
          seats,
          price_per_seat_override_halalas: null,
          reason: null,
          end_is_trial_rule: true,
          starts_now: true,
        });
        expect(created, "(a) cN (default limit) and cM (limit 2) inserted in one transaction").toEqual({
          subscriptions: [row("cM", 3), row("cN", 3)],
          events: [
            { clinic_id: "cM", cause: "clinic_created", old_is_null: true },
            { clinic_id: "cN", cause: "clinic_created", old_is_null: true },
          ],
        });

        // (b) The real path: the founder command's create-clinic mode.
        const b = await templateCopy(defer, "sb4b");
        const ran = await runFounder(["--clinic-name", "عيادة المؤسس", "--owner-name", "مالك", "--phone", "+966522220001"], b.ownerUrl);
        expect({ code: ran.code }, `(b) founder.mjs --clinic-name … exits 0; stderr: ${ran.stderr}`).toEqual({ code: 0 });
        const made = (JSON.parse(ran.stdout) as { clinic: { id: string } }).clinic.id;
        expect(
          {
            subscriptions: (await b.query(`SELECT ${NEW_CLINIC_COLUMNS} FROM subscriptions WHERE clinic_id = $1`, [made])).map(withEndJudged),
            events: await b.query(`SELECT cause, old_values IS NULL AS old_is_null FROM subscription_events WHERE clinic_id = $1`, [made]),
          },
          "(b) the new clinic's rows",
        ).toEqual({
          subscriptions: [
            {
              // #134 (PR 134-0): red on main until 134a merges, by design.
              clinic_id: made,
              status: "trialing",
              plan_code: null,
              plan_version: null,
              seats: 3,
              price_per_seat_override_halalas: null,
              reason: null,
              end_is_trial_rule: true,
            },
          ],
          events: [{ cause: "clinic_created", old_is_null: true }],
        });

        // (c) Negative, no leak: after the insert, the same transaction's
        // UPDATE has no cause, so it is refused; the transaction rolls back.
        const c = await templateCopy(defer, "sb4c");
        const leaked = await pgError(() =>
          runTx(c.ownerUrl, {}, [
            { sql: `INSERT INTO clinics(id, name, "createdAt") VALUES ('cL', 'عيادة ل', $1)`, params: [CREATED_AT] },
            `UPDATE subscriptions SET seats = 6 WHERE clinic_id = 'cL'`,
          ]),
        );
        expect(leaked?.code, "(c) the UPDATE with no cause, after the insert in the same transaction").toBe("22023");
        expect(await c.query(`SELECT id FROM clinics WHERE id = 'cL'`), "(c) after rollback cL doesn't exist").toEqual([]);

        // (d) Negative control: only clinics_subscription_created is disabled.
        const d = await templateCopy(defer, "sb4d");
        await d.query(`ALTER TABLE clinics DISABLE TRIGGER clinics_subscription_created`);
        await d.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('cQ', 'عيادة ق', $1)`, [CREATED_AT]);
        expect(await clinicsWithoutSubscription(d), "(d) with the trigger disabled, cQ has no subscription").toEqual(["cQ"]);

        // (e) The cause is restored: a cause set beforehand survives the
        // insert (not left as clinic_created, not reset to ''). One admin
        // transaction on a pg.Client, since (ii) must read inside it.
        const e = await templateCopy(defer, "sb4e");
        const eClient = new pg.Client({ connectionString: e.ownerUrl });
        await eClient.connect();
        let restored: { inserted: unknown; current: unknown; updated: unknown };
        try {
          await eClient.query("BEGIN");
          await eClient.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
          await eClient.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('cR', 'عيادة ر', $1)`, [CREATED_AT]);
          const insertedCause = (await eClient.query(`SELECT cause FROM subscription_events WHERE clinic_id = 'cR' ORDER BY id DESC LIMIT 1`)).rows[0]?.cause;
          const currentCause = (await eClient.query(`SELECT current_setting('mada.subscription_cause', true) AS v`)).rows[0]?.v;
          await eClient.query(`UPDATE subscriptions SET seats = 6, reason = $1 WHERE clinic_id = 'cR'`, [FOUNDER_REASON]);
          await eClient.query("COMMIT");
          const updatedCause = (await eClient.query(`SELECT cause FROM subscription_events WHERE clinic_id = 'cR' ORDER BY id DESC LIMIT 1`)).rows[0]?.cause;
          restored = { inserted: insertedCause, current: currentCause, updated: updatedCause };
        } catch (err) {
          await eClient.query("ROLLBACK").catch(() => {});
          throw err;
        } finally {
          await eClient.end();
        }
        expect(restored.inserted, "(e)(i) cR's event cause is clinic_created").toBe("clinic_created");
        expect(restored.current, "(e)(ii) the cause set beforehand reads founder after the insert").toBe("founder");
        expect(restored.updated, "(e)(iii) the later UPDATE is recorded with cause founder").toBe("founder");
      }),
    ONE_SERVER_MS,
  );

  it(
    "SB5: a second row for a clinic, a changed clinic_id, a DELETE and a TRUNCATE are all refused, so every clinic keeps exactly one subscription; with the delete refusal dropped a clinic loses it",
    () =>
      withCleanup(async (defer) => {
        // Done-when "one current subscription per clinic" (D1, D7). Template
        // copies, no server. On main the first read fails 42P01.
        const db = await fixtureDb(defer, "sb5");
        expect(await rowText(db, "c1"), "setup: c1's subscription").toHaveLength(1);
        expect(await rowText(db, "c2"), "setup: c2's subscription").toHaveLength(1);
        const before = await subscriptionState(db);

        const founder = (sql: string, params?: unknown[]) => asAdmin(db, "founder", sql, params);
        expect(
          {
            "second row for c1": saidWith(
              await founder(
                `INSERT INTO subscriptions(clinic_id, status, seats, current_period_start, reason) VALUES ('c1', 'comped', 1, now(), $1)`,
                [FOUNDER_REASON],
              ),
            ),
            "c2's row moved to c1": said(await founder(`UPDATE subscriptions SET clinic_id = 'c1', reason = $1 WHERE clinic_id = 'c2'`, [FOUNDER_REASON])),
            "c1's clinic_id changed to a new id": said(
              await founder(`UPDATE subscriptions SET clinic_id = 'cX', reason = $1 WHERE clinic_id = 'c1'`, [FOUNDER_REASON]),
            ),
            "DELETE of c1's row": said(await founder(`DELETE FROM subscriptions WHERE clinic_id = 'c1'`)),
            TRUNCATE: said(await founder(`TRUNCATE subscriptions`)),
            "clinics without a subscription": await clinicsWithoutSubscription(db),
            "both tables": await subscriptionState(db),
          },
          "refused writes as admin with cause founder",
        ).toEqual({
          "second row for c1": "23505 subscriptions_pkey",
          "c2's row moved to c1": "55000",
          "c1's clinic_id changed to a new id": "55000",
          "DELETE of c1's row": "55000",
          TRUNCATE: "55000",
          "clinics without a subscription": [],
          "both tables": before,
        });

        // Control: with the delete refusal dropped, the DELETE leaves c1 without one.
        const control = await fixtureDb(defer, "sb5c");
        await control.query(`DROP TRIGGER subscriptions_no_delete ON subscriptions`);
        expect(said(await asAdmin(control, "founder", `DELETE FROM subscriptions WHERE clinic_id = 'c1'`)), "control: DELETE").toBe("ok");
        expect(await clinicsWithoutSubscription(control), "control: c1 has no subscription").toEqual(["c1"]);
      }),
    ONE_SERVER_MS,
  );

  it(
    "SB6: mada_app sees only its clinic's subscription, can write nothing on either table, may execute no function that writes them, and the refusal comes from the grants and the policy",
    () =>
      withCleanup(async (defer) => {
        // Done-when "the app role can't change a subscription" (D10).
        // Template copies, no server. On main the first read, as admin, fails
        // 42P01.
        const db = await fixtureDb(defer, "sb6");
        const c1 = await rowText(db, "c1");
        const c2 = await rowText(db, "c2");
        expect([c1.length, c2.length], "setup: one row each").toEqual([1, 1]);
        const before = await subscriptionState(db);

        // Reads as mada_app.
        const READ = `SELECT s::text AS r FROM subscriptions s ORDER BY s.clinic_id`;
        expect(
          {
            "c1 context": await asApp(db, { clinic: "c1" }, [READ]),
            "c2 context": await asApp(db, { clinic: "c2" }, [READ]),
            "no context": await asApp(db, {}, [READ]),
            "c1 context, WHERE clinic_id = 'c2'": await asApp(db, { clinic: "c1" }, [
              `SELECT s::text AS r FROM subscriptions s WHERE s.clinic_id = 'c2'`,
            ]),
          },
          "SELECT as mada_app",
        ).toEqual({
          "c1 context": { rows: [{ r: c1[0] }] },
          "c2 context": { rows: [{ r: c2[0] }] },
          "no context": { rows: [] },
          "c1 context, WHERE clinic_id = 'c2'": { rows: [] },
        });

        // Writes as mada_app, with c1 context and the cause set.
        const withCause = { clinic: "c1", cause: "owner" };
        const denied = (sql: string) => asApp(db, withCause, [sql]);
        const DENIED = { code: "42501" };
        expect(
          {
            "INSERT subscriptions": await denied(
              `INSERT INTO subscriptions(clinic_id, status, seats, current_period_start) VALUES ('c1', 'comped', 1, now())`,
            ),
            "UPDATE subscriptions": await denied(`UPDATE subscriptions SET seats = 9 WHERE clinic_id = 'c1'`),
            "DELETE subscriptions": await denied(`DELETE FROM subscriptions WHERE clinic_id = 'c1'`),
            "TRUNCATE subscriptions": await denied(`TRUNCATE subscriptions`),
            "SELECT subscription_events": await denied(`SELECT * FROM subscription_events`),
            "INSERT subscription_events": await denied(
              `INSERT INTO subscription_events(clinic_id, cause, new_values, db_role, at) VALUES ('c1', 'owner', '{}'::jsonb, 'x', now())`,
            ),
            "UPDATE subscription_events": await denied(`UPDATE subscription_events SET db_role = 'x' WHERE clinic_id = 'c1'`),
            "DELETE subscription_events": await denied(`DELETE FROM subscription_events WHERE clinic_id = 'c1'`),
            "DISABLE TRIGGER subscriptions_guard": await denied(`ALTER TABLE subscriptions DISABLE TRIGGER subscriptions_guard`),
            "both tables": await subscriptionState(db),
          },
          "writes as mada_app with c1 context and the cause set",
        ).toEqual({
          "INSERT subscriptions": DENIED,
          "UPDATE subscriptions": DENIED,
          "DELETE subscriptions": DENIED,
          "TRUNCATE subscriptions": DENIED,
          "SELECT subscription_events": DENIED,
          "INSERT subscription_events": DENIED,
          "UPDATE subscription_events": DENIED,
          "DELETE subscription_events": DENIED,
          "DISABLE TRIGGER subscriptions_guard": DENIED,
          "both tables": before,
        });

        // The privilege matrix.
        const held = async (table: string) =>
          (
            await db.query(
              `SELECT ARRAY(SELECT p FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) WITH ORDINALITY AS t(p, n)
                            WHERE has_table_privilege('mada_app', $1::regclass, p) ORDER BY n) AS held`,
              [table],
            )
          )[0].held;
        expect({ subscriptions: await held("public.subscriptions"), subscription_events: await held("public.subscription_events") }, "mada_app's privileges").toEqual({
          subscriptions: ["SELECT"],
          subscription_events: [],
        });

        // Functions: the regex is applied in JavaScript, because in a
        // Postgres regex `\b` is a backspace.
        const WRITES_SUBSCRIPTIONS =
          /(insert\s+into|update|delete\s+from|truncate)\s+(only\s+)?(public\.)?"?(subscriptions|subscription_events)\b/i;
        const writers = (
          await db.query(
            `SELECT p.proname, p.prosrc, has_function_privilege('mada_app', p.oid, 'EXECUTE') AS executable
             FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace ORDER BY 1`,
          )
        ).filter((f) => WRITES_SUBSCRIPTIONS.test(String(f.prosrc)));
        expect(
          writers.filter((f) => f.executable === true).map((f) => f.proname),
          "functions mada_app may execute whose prosrc writes the new tables",
        ).toEqual(["cancellation_request", "cancellation_undo", "checkout_paid", "renewal_begin", "renewal_declined", "renewal_paid"]); // #142 (PR 142a-0): cancellation_request and cancellation_undo (0029) set the status; red on main until 142a merges, by design. // #138 (PR 138a-0): checkout_paid (0023) activates the subscription; #139 (PR 139a-0): 0024's renewal_begin, renewal_declined and renewal_paid write it too; red on main until 139a merges, by design.
        expect(
          writers.map((f) => f.proname),
          "control: the regex matches subscription_create_default and subscription_record",
        ).toEqual(expect.arrayContaining(["subscription_create_default", "subscription_record"]));

        // Negative proof 1: with the policy replaced by USING (true), c1 sees c2's row.
        const open = await fixtureDb(defer, "sb6p");
        await open.query(`DROP POLICY clinic_isolation ON subscriptions`);
        await open.query(`CREATE POLICY clinic_isolation ON subscriptions FOR ALL USING (true) WITH CHECK (true)`);
        expect(
          await asApp(open, { clinic: "c1" }, [`SELECT s.clinic_id FROM subscriptions s ORDER BY 1`]),
          "control: policy USING (true), c1 context",
        ).toEqual({ rows: [{ clinic_id: "c1" }, { clinic_id: "c2" }] });

        // Negative proof 2: with the grants, mada_app's UPDATE is accepted
        // and recorded (subscription_record is SECURITY INVOKER), so the
        // refusal above comes from the grants.
        const granted = await fixtureDb(defer, "sb6g");
        await granted.query(`GRANT UPDATE ON subscriptions TO mada_app`);
        await granted.query(`GRANT INSERT ON subscription_events TO mada_app`);
        const eventsBefore = await eventCount(granted, "c1");
        // #130 (PR 130-0): the control changes the status, not the seats: from
        // 130a a seats change also updates clinics, which mada_app may not do
        // (SS5 (d)). Green on main and on 130a.
        const outcome = await asApp(granted, { clinic: "c1", cause: "owner" }, [`UPDATE subscriptions SET status = 'cancelled' WHERE clinic_id = 'c1'`]);
        expect(
          {
            update: outcome,
            status: await granted.query(`SELECT status FROM subscriptions WHERE clinic_id = 'c1'`),
            "new events": (await eventCount(granted, "c1")) - eventsBefore,
            "the last event": (
              await granted.query(`SELECT cause, db_role FROM subscription_events WHERE clinic_id = 'c1' ORDER BY id DESC LIMIT 1`)
            )[0],
          },
          "control: UPDATE on subscriptions and INSERT on subscription_events granted",
        ).toEqual({ update: { rows: [] }, status: [{ status: "cancelled" }], "new events": 1, "the last event": { cause: "owner", db_role: "mada_app" } });
      }),
    ONE_SERVER_MS,
  );

  it(
    "SB7: every change is one event with its cause, the old and new row and the writer's role; a write without a cause, with an unknown cause or with a founder cause and no reason is refused, a no-op writes nothing, and the history can't be changed",
    () =>
      withCleanup(async (defer) => {
        // Done-when "every change recorded with its cause" (D5–D7). Template
        // copies, no server. On main the first read fails 42P01.
        const db = await fixtureDb(defer, "sb7");
        expect(await rowText(db, "c1"), "setup: c1's subscription").toHaveLength(1);
        const admin = await adminRole(db);

        // Valid changes, each in its own transaction.
        const change = async (cause: string, sets: string, params: unknown[] = []) => {
          const after = await lastEventId(db);
          const rowBefore = await rowParts(db, "c1");
          const t0 = await dbClock(db);
          const err = await asAdmin(db, cause, `UPDATE subscriptions SET ${sets} WHERE clinic_id = 'c1'`, params);
          const t1 = await dbClock(db);
          expect(said(err), `${cause}: UPDATE subscriptions SET ${sets}`).toBe("ok");
          const rowAfter = await rowParts(db, "c1");
          expect(await eventsAfter(db, after, t0, t1), `${cause}: the events written`).toEqual([
            {
              clinic_id: "c1",
              cause,
              db_role: admin,
              old_rest: rowBefore.rest,
              old_start: rowBefore.start,
              old_end: rowBefore.end,
              new_rest: rowAfter.rest,
              new_start: rowAfter.start,
              new_end: rowAfter.end,
              in_window: true,
            },
          ]);
        };
        await change("founder", `seats = 7, reason = $1`, [FOUNDER_REASON]);
        await change("scheduled_job", `status = 'read_only'`);
        await change("owner", `seats = 8`);
        await change("payment", `seats = 9`);

        // No-op: no cause, no event.
        const eventsBeforeNoop = await eventCount(db);
        const stateBeforeNoop = await subscriptionState(db);
        expect(said(await asAdmin(db, undefined, `UPDATE subscriptions SET seats = seats WHERE clinic_id = 'c1'`)), "a no-op UPDATE with no cause").toBe("ok");
        expect({ events: await eventCount(db), state: await subscriptionState(db) }, "the no-op wrote nothing").toEqual({
          events: eventsBeforeNoop,
          state: stateBeforeNoop,
        });

        // Negatives: each leaves both tables unchanged.
        const before = await subscriptionState(db);
        const UPDATE_SEATS = `UPDATE subscriptions SET seats = 11 WHERE clinic_id = 'c1'`;
        const attempts = {
          "no cause": said(await asAdmin(db, undefined, UPDATE_SEATS)),
          "cause bogus": said(await asAdmin(db, "bogus", UPDATE_SEATS)),
          "cause '' (empty)": said(await asAdmin(db, "", UPDATE_SEATS)),
          "founder, reason NULL": said(await asAdmin(db, "founder", `UPDATE subscriptions SET seats = 11, reason = NULL WHERE clinic_id = 'c1'`)),
          "founder, reason blank": saidWith(
            await asAdmin(db, "founder", `UPDATE subscriptions SET seats = 11, reason = $1 WHERE clinic_id = 'c1'`, ["   "]),
          ),
        };
        expect(attempts, "refused writes").toEqual({
          "no cause": "22023",
          "cause bogus": "22023",
          "cause '' (empty)": "22023",
          "founder, reason NULL": "22023",
          "founder, reason blank": "23514 subscriptions_reason_check",
        });

        // A cause set and committed in one transaction doesn't carry into the
        // next write on the same connection.
        const conn = new pg.Client({ connectionString: db.ownerUrl });
        await conn.connect();
        let carried: { setting: unknown; code: string | undefined };
        try {
          await conn.query("BEGIN");
          await conn.query(`SELECT set_config('mada.subscription_cause', 'owner', true)`);
          await conn.query("COMMIT");
          const setting = (await conn.query(`SELECT current_setting('mada.subscription_cause', true) AS v`)).rows[0].v as unknown;
          await conn.query("BEGIN");
          const err = await pgError(() => conn.query(`UPDATE subscriptions SET seats = 13 WHERE clinic_id = 'c1'`));
          await conn.query("ROLLBACK");
          carried = { setting, code: err?.code };
        } finally {
          await conn.end();
        }
        expect(carried, "the second transaction on the same connection: the setting, then the write's SQLSTATE").toEqual({
          setting: "",
          code: "22023",
        });
        expect(await subscriptionState(db), "both tables unchanged by the refusals").toEqual(before);

        // Append-only, as admin.
        const eventsBefore = await tableText(db, "subscription_events");
        expect(
          {
            UPDATE: said(await asAdmin(db, undefined, `UPDATE subscription_events SET db_role = 'x'`)),
            DELETE: said(await asAdmin(db, undefined, `DELETE FROM subscription_events`)),
            TRUNCATE: said(await asAdmin(db, undefined, `TRUNCATE subscription_events`)),
            events: await tableText(db, "subscription_events"),
          },
          "UPDATE, DELETE and TRUNCATE on subscription_events as admin",
        ).toEqual({ UPDATE: "55000", DELETE: "55000", TRUNCATE: "55000", events: eventsBefore });

        // Control: with the trigger dropped, the admin's UPDATE is accepted.
        const control = await fixtureDb(defer, "sb7c");
        await control.query(`DROP TRIGGER subscription_events_no_change ON subscription_events`);
        expect(said(await asAdmin(control, undefined, `UPDATE subscription_events SET db_role = 'x'`)), "control: UPDATE").toBe("ok");
        expect(
          await control.query(`SELECT DISTINCT db_role FROM subscription_events ORDER BY 1`),
          "control: every event's db_role is now 'x'",
        ).toEqual([{ db_role: "x" }]);
      }),
    ONE_SERVER_MS,
  );

  it(
    "SB8: a subscription can only take an active plan version, keeps a retired one on renewal, needs an override on Enterprise and a plan when active or past_due, and a subscribed version can't be deleted",
    () =>
      withCleanup(async (defer) => {
        // Done-when "the #128 carry-forwards hold" (D2–D4). Template copies,
        // no server. On main the first read fails 42P01.
        const db = await fixtureDb(defer, "sb8");
        expect(await rowText(db, "c1"), "setup: c1's subscription").toHaveLength(1);
        await insertPlan(db, { ...CLINIC_PLAN, version: 1, active: false });
        await insertPlan(db, { ...CLINIC_PLAN, version: 2, active: true });
        await insertPlan(db, { code: "enterprise", version: 1, active: true });

        const founder = (clinic: string, sets: string, params: unknown[] = []) =>
          asAdmin(db, "founder", `UPDATE subscriptions SET ${sets}, reason = $1 WHERE clinic_id = '${clinic}'`, [FOUNDER_REASON, ...params]);
        const PAID = `status = 'active', current_period_end = current_period_start + interval '30 days'`;
        const stateBefore = await subscriptionState(db);

        // (a) A retired version.
        expect(saidWith(await founder("c1", `plan_code = 'clinic', plan_version = 1, ${PAID}`)), "(a) clinic v1 (retired)").toBe("55000");
        expect(await subscriptionState(db), "(a) unchanged").toEqual(stateBefore);

        // (b) An active version.
        const events0 = await eventCount(db, "c1");
        expect(saidWith(await founder("c1", `plan_code = 'clinic', plan_version = 2, ${PAID}`)), "(b) clinic v2").toBe("ok");
        expect(await eventCount(db, "c1"), "(b) one event").toBe(events0 + 1);

        // (c) Retire v2 and create v3; a renewal keeps v2.
        await db.query(`UPDATE plans SET active = false WHERE code = 'clinic' AND version = 2`);
        await insertPlan(db, { ...CLINIC_PLAN, version: 3, active: true });
        expect(saidWith(await founder("c1", `seats = 8`)), "(c) c1 seats = 8 on retired v2").toBe("ok");
        expect(
          await db.query(`SELECT plan_code, plan_version, seats FROM subscriptions WHERE clinic_id = 'c1'`),
          "(c) c1 stays on v2",
        ).toEqual([{ plan_code: "clinic", plan_version: 2, seats: 8 }]);

        // (d), (e) Moving to a retired or unknown version.
        const beforeDE = await subscriptionState(db);
        expect(saidWith(await founder("c1", `plan_version = 1`)), "(d) from v2 to retired v1").toBe("55000");
        expect(saidWith(await founder("c1", `plan_version = 99`)), "(e) clinic v99").toBe("55000");
        expect(await subscriptionState(db), "(d), (e) unchanged").toEqual(beforeDE);

        // (f) Enterprise needs an override.
        const beforeF = await subscriptionState(db);
        const ENTERPRISE = `plan_code = 'enterprise', plan_version = 1, ${PAID}`;
        expect(saidWith(await founder("c2", ENTERPRISE)), "(f) enterprise v1, no override").toBe(
          "23514 subscriptions_enterprise_price_check",
        );
        expect(await subscriptionState(db), "(f) unchanged after the refusal").toEqual(beforeF);
        expect(saidWith(await founder("c2", `${ENTERPRISE}, price_per_seat_override_halalas = $2`, [1500])), "(f) with an override").toBe("ok");

        // (g) A paid status needs a plan; the others don't.
        const NO_PLAN = `plan_code = NULL, plan_version = NULL`;
        const beforeG = await subscriptionState(db);
        expect(
          {
            active: saidWith(await founder("c2", `status = 'active', ${NO_PLAN}`)),
            past_due: saidWith(await founder("c2", `status = 'past_due', ${NO_PLAN}`)),
            "unchanged after the refusals": await subscriptionState(db),
          },
          "(g) no plan, paid status",
        ).toEqual({
          active: "23514 subscriptions_paid_plan_check",
          past_due: "23514 subscriptions_paid_plan_check",
          "unchanged after the refusals": beforeG,
        });
        expect(
          {
            trialing: saidWith(await founder("c2", `status = 'trialing', ${NO_PLAN}`)),
            read_only: saidWith(await founder("c2", `status = 'read_only', ${NO_PLAN}`)),
            cancelled: saidWith(await founder("c2", `status = 'cancelled', ${NO_PLAN}`)),
          },
          "(g) no plan, other statuses",
        ).toEqual({ trialing: "ok", read_only: "ok", cancelled: "ok" });

        // (i) A subscribed version can't be deleted.
        expect(
          saidWith(await pgError(() => db.query(`DELETE FROM plans WHERE code = 'clinic' AND version = 2`))),
          "(i) DELETE FROM plans on c1's version",
        ).toBe("23503 subscriptions_plan_fkey");

        // (h) The insert path, on a copy with the default trigger disabled.
        const copy = await fixtureDb(defer, "sb8h");
        await insertPlan(copy, { ...CLINIC_PLAN, version: 1, active: false });
        await insertPlan(copy, { ...CLINIC_PLAN, version: 2, active: false });
        await insertPlan(copy, { ...CLINIC_PLAN, version: 3, active: true });
        await copy.query(`ALTER TABLE clinics DISABLE TRIGGER clinics_subscription_created`);
        await copy.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('cP', 'عيادة ب', $1)`, [CREATED_AT]);
        const insertFor = (version: number) =>
          asAdmin(
            copy,
            "founder",
            `INSERT INTO subscriptions(clinic_id, status, plan_code, plan_version, seats, current_period_start, reason)
             VALUES ('cP', 'comped', 'clinic', $1, 3, now(), $2)`,
            [version, FOUNDER_REASON],
          );
        expect(saidWith(await insertFor(1)), "(h) INSERT on retired v1").toBe("55000");
        expect(await clinicsWithoutSubscription(copy), "(h) cP still has none").toEqual(["cP"]);
        expect(saidWith(await insertFor(3)), "(h) INSERT on active v3").toBe("ok");
        expect(await clinicsWithoutSubscription(copy), "(h) cP has one").toEqual([]);
      }),
    ONE_SERVER_MS,
  );

  it(
    "SB9: each constraint of subscriptions refuses the one write that breaks it, and a NULL status, seats or period start fails NOT NULL, leaving both tables unchanged",
    () =>
      withCleanup(async (defer) => {
        // Done-when "the constraints are exactly as specified". Every case
        // breaks exactly one rule and runs as admin with cause owner (a
        // comped c1, so no plan rule applies). CHECKs run after BEFORE
        // triggers and in name order. A template copy, no server. On main the
        // first read fails 42P01.
        const db = await fixtureDb(defer, "sb9");
        expect(await rowText(db, "c1"), "setup: c1's subscription").toHaveLength(1);
        const before = await subscriptionState(db);

        const write = (sets: string, params: unknown[] = []) =>
          asAdmin(db, "owner", `UPDATE subscriptions SET ${sets} WHERE clinic_id = 'c1'`, params);
        const results = {
          "status paused": saidWith(await write(`status = $1`, ["paused"])),
          "plan_code set, plan_version NULL": saidWith(await write(`plan_code = $1, plan_version = NULL`, ["clinic"])),
          "plan_version set, plan_code NULL": saidWith(await write(`plan_code = NULL, plan_version = $1`, [1])),
          "seats -1": saidWith(await write(`seats = $1`, [-1])),
          "override 0": saidWith(await write(`price_per_seat_override_halalas = $1`, [0])),
          "end equal to start": saidWith(await write(`current_period_end = current_period_start`)),
          "reason '' with cause owner": saidWith(await write(`reason = $1`, [""])),
        };
        expect(results, "one rule broken at a time").toEqual({
          "status paused": "23514 subscriptions_status_check",
          "plan_code set, plan_version NULL": "23514 subscriptions_plan_pair_check",
          "plan_version set, plan_code NULL": "23514 subscriptions_plan_pair_check",
          "seats -1": "23514 subscriptions_seats_check",
          "override 0": "23514 subscriptions_price_override_check",
          "end equal to start": "23514 subscriptions_period_check",
          "reason '' with cause owner": "23514 subscriptions_reason_check",
        });

        const nulls = async (column: string) => {
          const err = await write(`${column} = NULL`);
          return err === null ? "ok" : `${err.code} ${err.column ?? ""}`.trim();
        };
        expect(
          { seats: await nulls("seats"), status: await nulls("status"), current_period_start: await nulls("current_period_start") },
          "NULL in a NOT NULL column",
        ).toEqual({ seats: "23502 seats", status: "23502 status", current_period_start: "23502 current_period_start" });

        expect(await subscriptionState(db), "both tables unchanged").toEqual(before);
      }),
    ONE_SERVER_MS,
  );
});
