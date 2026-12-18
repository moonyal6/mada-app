import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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

// T1–T5 of #134 (new clinics start on a 30-day trial), written before the
// implementation, in a separate session, from the approved spec (v3). PR
// 134-0 ships them with no migration, so all five are red on main by design,
// until 134a merges. T6 is in trial.test.ts, T7 in pg-trial-client.test.ts,
// and the edits U1–U6 are in pg-subscriptions (SB4), pg-subscription-seats
// (SS7), pg-founder (F1), pg-migrations (T1), pg-clinic-schema (S1) and the
// files each marked "#134".
//
// What each does on main, where migrations/0021_trial.sql doesn't exist and a
// new clinic gets a comped subscription with seats = its limit and no end:
//  - T1: the first read finds status `comped`, seats 5 (7 for the explicit
//    limit), a NULL end, and one seat event, not two.
//  - T2: reading migrations/0021_trial.sql gives ENOENT, not "applied".
//  - T3: the 0001–0020 control passes, then reading the 0021 file gives
//    ENOENT, not "applied".
//  - T4: the first refusal lands: `UPDATE c1 SET status = 'trialing'` under
//    the cause `owner` succeeds (there is no guard block), not 55000.
//  - T5: cN is comped with a NULL end, so the first assertion (its status
//    reads `trialing`) fails.
//
// "Admin" is the harness's admin URL (`db.query`, `db.ownerUrl`), a
// superuser. A writer declares its cause with
// set_config('mada.subscription_cause', <cause>, true) in the transaction;
// every `founder` write carries a reason. The helpers are copied from
// pg-subscription-seats.test.ts, pg-subscriptions.test.ts and
// pg-subscription-job.test.ts. Nothing is shared. The job is imported by a
// computed file URL, as pg-subscription-job does. Every value is a bound
// parameter and the Arabic strings are literal.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FOUNDER = path.join(ROOT, "scripts", "founder.mjs");
const JOB_URL = pathToFileURL(path.join(ROOT, "scripts", "subscription-job.mjs")).href;

/** One server on a template copy: the first test in a run also pays for the migrating server start. */
const ONE_SERVER_MS = 2 * SERVER_START_MS + 120_000;
/** A test with no server of its own. */
const NO_SERVER_MS = SERVER_START_MS + 120_000;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const REASON = "اختبار";
const DAY = 86_400_000;
const RIYADH = 3 * 3_600_000;

const MIGRATION = "0021_trial.sql";
const BEFORE_0021 = [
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
  "0018_subscriptions.sql",
  "0019_seat_limit_follows_subscription.sql",
  "0020_audit_export.sql",
];
const ALL = [...BEFORE_0021, MIGRATION];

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
 * A fresh database migrated (and seeded with c1) by one server start and the
 * harness's `migrate`. Built once, by the first test that needs it; a failed
 * build fails every such test with the same error.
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

/** A statement for `runTx`: SQL text, or SQL with its parameters. */
type Statement = string | { sql: string; params?: unknown[] };

type TxOptions = {
  /** mada.subscription_cause, transaction-local, when given. */
  cause?: string;
};

/**
 * One transaction on its own connection: BEGIN, the cause when given, each
 * statement in order, then COMMIT. The last statement's rows are returned. At
 * the first failure it rolls back and throws that error.
 */
async function runTx(url: string, options: TxOptions, statements: Statement[]): Promise<Row[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("BEGIN");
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

/** One UPDATE of a clinic's subscription as admin under `cause`, with a reason for the founder; the Postgres error, or null. */
const tryUpdate = (db: Db, cause: string, clinic: string, set: string, params: unknown[] = []) =>
  pgError(() =>
    runTx(db.ownerUrl, { cause }, [
      {
        sql: `UPDATE subscriptions SET ${set}${cause === "founder" ? `, reason = $${params.length + 2}` : ""} WHERE clinic_id = $1`,
        params: cause === "founder" ? [clinic, ...params, REASON] : [clinic, ...params],
      },
    ]),
  );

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

/** The tables a subscription change may touch: "unchanged" compares these before and after. */
const STATE = ["subscriptions", "subscription_events", "clinics", "seat_limit_events"];

/** A clinic's subscription row as text, as admin. */
const rowText = async (db: Db, clinic: string) =>
  (await db.query(`SELECT s::text AS r FROM subscriptions s WHERE clinic_id = $1`, [clinic]))[0]?.r as string | undefined;

/** A clinic's status, as admin. */
const statusOf = async (db: Db, clinic: string) =>
  (await db.query(`SELECT status FROM subscriptions WHERE clinic_id = $1`, [clinic]))[0]?.status as string | undefined;

/** The causes of the subscription events with an id above `after`, in id order. */
const causesAfter = async (db: Db, after: number, clinic: string) =>
  (await db.query(`SELECT cause FROM subscription_events WHERE id > $1 AND clinic_id = $2 ORDER BY id`, [after, clinic])).map((r) => r.cause as string);

const lastEventId = async (db: Db) => Number((await db.query(`SELECT coalesce(max(id), 0) AS n FROM subscription_events`))[0].n);

/** The trial's end by the JS rule: 00:00 Riyadh, 30 Riyadh dates after the start's date. */
const trialEndMs = (startMs: number) => (Math.floor((startMs + RIYADH) / DAY) + 30) * DAY - RIYADH;

/** The Riyadh calendar date of an instant, as YYYY-MM-DD. */
const riyadhDate = (ms: number) => new Date(ms + RIYADH).toISOString().slice(0, 10);

/** The whole days between two YYYY-MM-DD dates. */
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY);

/** A subscription's start and end as epoch milliseconds, as admin. */
const periodOf = async (db: Db, clinic: string) => {
  const r = (
    await db.query(
      `SELECT floor(extract(epoch FROM current_period_start) * 1000)::float8 AS start_ms,
              floor(extract(epoch FROM current_period_end) * 1000)::float8 AS end_ms
       FROM subscriptions WHERE clinic_id = $1`,
      [clinic],
    )
  )[0];
  return { start: r.start_ms as number, end: r.end_ms as number | null };
};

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

/* ─── The founder command (pg-subscriptions.test.ts) ───────────────────── */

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
    const child = spawn(process.execPath, [FOUNDER, ...args], {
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

/* ─── What a new clinic looks like ─────────────────────────────────────── */

/**
 * A new clinic's subscription and its events, as the tests judge them: the
 * status, plan, seats, override and reason as stored, whether the start is
 * now() (only meaningful inside the inserting transaction), whether the end is
 * the trial rule's, the end's Riyadh local time and the Riyadh date difference
 * between the end and the start.
 */
const NEW_CLINIC = `SELECT status, plan_code, plan_version, seats, price_per_seat_override_halalas AS override, reason,
    (current_period_start = now()) AS starts_now,
    floor(extract(epoch FROM current_period_start) * 1000)::float8 AS start_ms,
    floor(extract(epoch FROM current_period_end) * 1000)::float8 AS end_ms,
    to_char(current_period_end AT TIME ZONE 'Asia/Riyadh', 'HH24:MI:SS.MS') AS end_riyadh_time,
    ((current_period_end AT TIME ZONE 'Asia/Riyadh')::date - (current_period_start AT TIME ZONE 'Asia/Riyadh')::date) AS date_diff
  FROM subscriptions WHERE clinic_id = $1`;

/** `NEW_CLINIC`'s row with the start and end judged by the trial rule. */
function judged(row: Row | undefined): Row {
  if (row === undefined) return { missing: "no subscription" };
  const { start_ms, end_ms, ...rest } = row as Row & { start_ms: number; end_ms: number | null };
  return { ...rest, end_is_trial_rule: end_ms === null ? null : end_ms === trialEndMs(start_ms) };
}

const TRIAL_ROW = {
  status: "trialing",
  plan_code: null,
  plan_version: null,
  seats: 3,
  override: null,
  reason: null,
  starts_now: true,
  end_riyadh_time: "00:00:00.000",
  date_diff: 30,
  end_is_trial_rule: true,
};

/**
 * Inserts one clinic as admin in one transaction under a session TimeZone,
 * with the cause `founder` set first when `cause` is given, and reads
 * everything about it inside that transaction before COMMIT.
 */
async function insertClinic(db: Db, zone: string, id: string, options: { seatLimit?: number; cause?: string }) {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('TimeZone', $1, true)`, [zone]);
    if (options.cause !== undefined) await client.query(`SELECT set_config('mada.subscription_cause', $1, true)`, [options.cause]);
    if (options.seatLimit === undefined) {
      await client.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, 'عيادة جديدة', $2)`, [id, CREATED_AT]);
    } else {
      await client.query(`INSERT INTO clinics(id, name, "createdAt", seat_limit) VALUES ($1, 'عيادة جديدة', $2, $3)`, [id, CREATED_AT, options.seatLimit]);
    }
    const subscription = judged((await client.query(NEW_CLINIC, [id])).rows[0]);
    const limit = (await client.query(`SELECT seat_limit FROM clinics WHERE id = $1`, [id])).rows[0]?.seat_limit;
    const seatEvents = (
      await client.query(`SELECT old_limit, new_limit, source FROM seat_limit_events WHERE clinic_id = $1 ORDER BY id`, [id])
    ).rows;
    const events = (
      await client.query(
        `SELECT cause, old_values IS NULL AS old_is_null, new_values->>'status' AS new_status FROM subscription_events WHERE clinic_id = $1 ORDER BY id`,
        [id],
      )
    ).rows;
    const cause = (await client.query(`SELECT current_setting('mada.subscription_cause', true) AS v`)).rows[0]?.v;
    await client.query("COMMIT");
    return { subscription, limit, seatEvents, events, cause };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/** Inserts the active plan `clinic` v1 as admin, if it isn't there. */
async function ensureClinicPlan(db: Db) {
  await db.query(
    `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats,
                       report_allowance_per_seat, features, active, public, created_at)
     VALUES ('clinic', 1, 'خطة', 'Plan', 2000, 2, 50, NULL, '{impact_dashboard}'::text[], true, true, $1)
     ON CONFLICT DO NOTHING`,
    [CREATED_AT],
  );
}

/** A paid plan's columns for a status update: `subscriptions_paid_plan_check` wants a plan and an end. */
const PAID = `plan_code = 'clinic', plan_version = 1, current_period_end = current_period_start + interval '30 days'`;

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("new clinics start on a 30-day trial (#134)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "T1: a clinic inserted by SQL gets a trialing subscription with no plan, 3 seats whatever its limit, a start of now() and an end at 00:00 Riyadh 30 dates later, whatever the session time zone; its limit moves 5 to 3 (or 7 to 3) with two `clinic_created` seat events, and the cause set beforehand is still there",
    () =>
      withCleanup(async (defer) => {
        // Done-when 1. A template copy, no server. cN uses the default limit
        // under the zone Etc/GMT+12, cM an explicit limit 7 under
        // Etc/GMT-14: at any instant one of the two zones is on another date
        // than Riyadh, so an end computed from now()::date fails whatever the
        // time. On main the first read finds `comped`, seats 5 (7), a NULL end
        // and one seat event, not two.
        const db = await templateCopy(defer, "t1");

        const n = await insertClinic(db, "Etc/GMT+12", "cN", { cause: "founder" });
        const m = await insertClinic(db, "Etc/GMT-14", "cM", { seatLimit: 7 });

        expect(
          {
            subscription: n.subscription,
            limit: n.limit,
            "seat events": n.seatEvents,
            events: n.events,
            "the cause after the insert": n.cause,
          },
          "cN (default limit, TimeZone Etc/GMT+12, cause founder set first)",
        ).toEqual({
          subscription: TRIAL_ROW,
          limit: 3,
          "seat events": [
            { old_limit: null, new_limit: 5, source: "clinic_created" },
            { old_limit: 5, new_limit: 3, source: "clinic_created" },
          ],
          events: [{ cause: "clinic_created", old_is_null: true, new_status: "trialing" }],
          "the cause after the insert": "founder",
        });

        expect(
          { subscription: m.subscription, limit: m.limit, "seat events": m.seatEvents, events: m.events },
          "cM (seat_limit 7, TimeZone Etc/GMT-14)",
        ).toEqual({
          subscription: TRIAL_ROW,
          limit: 3,
          "seat events": [
            { old_limit: null, new_limit: 7, source: "clinic_created" },
            { old_limit: 7, new_limit: 3, source: "clinic_created" },
          ],
          events: [{ cause: "clinic_created", old_is_null: true, new_status: "trialing" }],
        });
      }),
    ONE_SERVER_MS,
  );

  it(
    "T2: 0021_trial.sql applies as a LOGIN NOSUPERUSER BYPASSRLS owner, and founder.mjs --clinic-name then makes a clinic on the trial with its owner, while --clinic-id c1 leaves c1's subscription and the history alone",
    () =>
      withCleanup(async (defer) => {
        // Done-when 1, and "existing unaffected". No server. On main reading
        // migrations/0021_trial.sql gives ENOENT, not "applied".
        const o = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(o.url, ALL), `0001–0021 as ${o.role}`).toEqual(applied(ALL));

        const ran = await runFounder(
          ["--clinic-name", "عيادة المؤسس", "--owner-name", "مالك تجريبي", "--email", "owner@t2.test"],
          o.url,
        );
        expect({ code: ran.code }, `founder.mjs --clinic-name … exits 0; stderr: ${ran.stderr}`).toEqual({ code: 0 });
        const json = JSON.parse(ran.stdout) as { clinic: { id: string; name: string; created: boolean }; owner: { id: string }; role: string };
        expect(
          {
            clinic: { id: json.clinic.id.startsWith("c"), name: json.clinic.name, created: json.clinic.created },
            owner: Object.keys(json.owner).sort(),
            role: json.role,
          },
          "the JSON on stdout keeps its shape",
        ).toEqual({
          clinic: { id: true, name: "عيادة المؤسس", created: true },
          owner: ["email", "id", "name", "phone"],
          role: "owner",
        });

        // The clinic's row is as in T1 (starts_now isn't meaningful outside the inserting transaction).
        const made = json.clinic.id;
        const withoutStartsNow = (row: object) => Object.fromEntries(Object.entries(row).filter(([k]) => k !== "starts_now"));
        const expectedRow = withoutStartsNow(TRIAL_ROW);
        const gotRow = withoutStartsNow(judged((await o.db.query(NEW_CLINIC, [made]))[0]));
        expect(
          {
            subscription: gotRow,
            limit: (await o.db.query(`SELECT seat_limit FROM clinics WHERE id = $1`, [made]))[0]?.seat_limit,
            memberships: await o.db.query(`SELECT staff_id, role FROM memberships WHERE clinic_id = $1`, [made]),
          },
          "the new clinic's subscription, limit and owner membership",
        ).toEqual({
          subscription: expectedRow,
          limit: 3,
          memberships: [{ staff_id: json.owner.id, role: "owner" }],
        });

        // --clinic-id c1: an owner for an existing clinic, and no subscription change.
        const c1Before = await rowText(o.db, "c1");
        const eventsBefore = await tableText(o.db, "subscription_events");
        const second = await runFounder(["--clinic-id", "c1", "--owner-name", "مالك ثان", "--email", "owner2@t2.test"], o.url);
        expect({ code: second.code }, `founder.mjs --clinic-id c1 … exits 0; stderr: ${second.stderr}`).toEqual({ code: 0 });
        expect(
          { "c1's subscription": await rowText(o.db, "c1"), "subscription events": await tableText(o.db, "subscription_events") },
          "after --clinic-id c1",
        ).toEqual({ "c1's subscription": c1Before, "subscription events": eventsBefore });
      }),
    NO_SERVER_MS,
  );

  it(
    "T3: 0021 applied to a database with comped, read_only, active and trialing clinics changes no row of subscriptions, subscription_events, clinics or seat_limit_events, and a clinic inserted afterwards is trialing",
    () =>
      withCleanup(async (defer) => {
        // The upgrade path (D6). No server. On main the 0001–0020 control
        // passes, then reading migrations/0021_trial.sql gives ENOENT, not
        // "applied".
        const o = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(o.url, BEFORE_0021), `control: 0001–0020 as ${o.role}`).toEqual(applied(BEFORE_0021));

        // As admin: c1 is the backfill's comped row; c2 is inserted comped
        // with 5 seats; c3 comped with an end, c4 read_only, c5 active on an
        // inserted `clinic` v1 plan, c6 trialing with an end. Each change is a
        // founder write with a reason.
        for (const id of ["c2", "c3", "c4", "c5", "c6"]) {
          await o.db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [id, `عيادة ${id}`, CREATED_AT]);
        }
        await ensureClinicPlan(o.db);
        const founder = (clinic: string, set: string) =>
          runTx(o.db.ownerUrl, { cause: "founder" }, [
            { sql: `UPDATE subscriptions SET ${set}, reason = $2 WHERE clinic_id = $1`, params: [clinic, REASON] },
          ]);
        await founder("c3", `current_period_end = current_period_start + interval '10 days'`);
        await founder("c4", `status = 'read_only'`);
        await founder("c5", `status = 'active', ${PAID}`);
        await founder("c6", `status = 'trialing', current_period_end = current_period_start + interval '20 days'`);
        expect(
          (await o.db.query(`SELECT clinic_id, status, seats FROM subscriptions ORDER BY clinic_id`)).map((r) => `${r.clinic_id} ${r.status} ${r.seats}`),
          "setup: the six clinics",
        ).toEqual(["c1 comped 5", "c2 comped 5", "c3 comped 5", "c4 read_only 5", "c5 active 5", "c6 trialing 5"]);

        const before = await tablesText(o.db, STATE);

        expect(await applyEach(o.url, [MIGRATION]), `${MIGRATION} as ${o.role}`).toEqual(applied([MIGRATION]));

        expect(await tablesText(o.db, STATE), "subscriptions, subscription_events, clinics and seat_limit_events after 0021").toEqual(before);

        // Control: a clinic inserted afterwards is trialing.
        await o.db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('c7', 'عيادة جديدة', $1)`, [CREATED_AT]);
        expect(
          (await o.db.query(`SELECT status, seats FROM subscriptions WHERE clinic_id = 'c7'`)),
          "control: a clinic inserted after 0021",
        ).toEqual([{ status: "trialing", seats: 3 }]);
      }),
    NO_SERVER_MS,
  );

  it(
    "T4: only a founder write puts a subscription back into trialing: every other cause is refused (55000), a trialing row may change seats and end and move to read_only, and the founder may put a comped clinic into trialing but a paid one can't be moved there by a payment",
    () =>
      withCleanup(async (defer) => {
        // Done-when 2. A template copy, no server, as one fixed sequence of
        // steps (1)–(6). On main step (1)'s first refusal doesn't land: the
        // update under `owner` succeeds, not 55000.
        const db = await templateCopy(defer, "t4");
        await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('cN', 'عيادة جديدة', $1)`, [CREATED_AT]);
        const NON_FOUNDER = ["owner", "payment", "scheduled_job", "migration", "clinic_created"];

        // The refusals read as one object, so a failure shows every one.
        const refused = async (clinic: string, from: string) => {
          const out: Record<string, unknown> = {};
          for (const cause of NON_FOUNDER) {
            const rowBefore = await rowText(db, clinic);
            const mark = await lastEventId(db);
            const code = said(await tryUpdate(db, cause, clinic, `status = 'trialing'`));
            out[cause] = { code, "row unchanged": (await rowText(db, clinic)) === rowBefore, "new events": await causesAfter(db, mark, clinic) };
          }
          expect(out, `from ${from}: UPDATE ${clinic} SET status = 'trialing' under each non-founder cause`).toEqual(
            Object.fromEntries(NON_FOUNDER.map((c) => [c, { code: "55000", "row unchanged": true, "new events": [] }])),
          );
        };

        // (1) c1 is comped: every non-founder cause is refused.
        expect(await statusOf(db, "c1"), "setup: c1 is comped").toBe("comped");
        await refused("c1", "comped");

        // (2) cN is trialing: a change that keeps it trialing is not refused.
        // Seats under `owner`, then the end plus a day under `payment`.
        expect(await statusOf(db, "cN"), "(2) cN is trialing before it leaves trialing").toBe("trialing");
        for (const [cause, set, label] of [
          ["owner", `seats = 4`, "seats = 4"],
          ["payment", `current_period_end = current_period_end + interval '1 day'`, "the end plus a day"],
        ] as const) {
          const rowBefore = await rowText(db, "cN");
          const mark = await lastEventId(db);
          const err = await tryUpdate(db, cause, "cN", set);
          expect(
            {
              error: said(err),
              status: await statusOf(db, "cN"),
              "row changed": (await rowText(db, "cN")) !== rowBefore,
              "new events": await causesAfter(db, mark, "cN"),
            },
            `(2) cN trialing -> trialing: ${label} under ${cause}`,
          ).toEqual({ error: "ok", status: "trialing", "row changed": true, "new events": [cause] });
        }

        // (3) The founder: still trialing, seats 5 and a new end.
        {
          const rowBefore = await rowText(db, "cN");
          const mark = await lastEventId(db);
          const err = await tryUpdate(db, "founder", "cN", `seats = 5, current_period_end = current_period_end + interval '2 days'`);
          expect(
            {
              error: said(err),
              status: await statusOf(db, "cN"),
              "row changed": (await rowText(db, "cN")) !== rowBefore,
              "new events": await causesAfter(db, mark, "cN"),
            },
            "(3) cN trialing -> trialing under founder: seats 5 and a new end",
          ).toEqual({ error: "ok", status: "trialing", "row changed": true, "new events": ["founder"] });
        }

        // (4) The job's step, then the way back is closed to every non-founder cause.
        {
          const mark = await lastEventId(db);
          const err = await tryUpdate(db, "scheduled_job", "cN", `status = 'read_only'`);
          expect(
            { error: said(err), status: await statusOf(db, "cN"), "new events": await causesAfter(db, mark, "cN") },
            "(4) cN trialing -> read_only under scheduled_job",
          ).toEqual({ error: "ok", status: "read_only", "new events": ["scheduled_job"] });
        }
        await refused("cN", "read_only");

        // (5) Q1 = A: the founder may put comped c1 into trialing, with a reason.
        {
          const mark = await lastEventId(db);
          const err = await tryUpdate(db, "founder", "c1", `status = 'trialing'`);
          expect(
            { error: said(err), status: await statusOf(db, "c1"), "new events": await causesAfter(db, mark, "c1") },
            "(5) c1 comped -> trialing under founder",
          ).toEqual({ error: "ok", status: "trialing", "new events": ["founder"] });
        }

        // (6) c1 goes active on a plan (founder); a payment can't put it back into trialing.
        await ensureClinicPlan(db);
        {
          const err = await tryUpdate(db, "founder", "c1", `status = 'active', ${PAID}`);
          expect(
            { error: said(err), status: await statusOf(db, "c1") },
            "(6) c1 trialing -> active on the `clinic` v1 plan under founder",
          ).toEqual({ error: "ok", status: "active" });
        }
        {
          const rowBefore = await rowText(db, "c1");
          const mark = await lastEventId(db);
          const err = await tryUpdate(db, "payment", "c1", `status = 'trialing'`);
          expect(
            {
              error: said(err),
              status: await statusOf(db, "c1"),
              "row unchanged": (await rowText(db, "c1")) === rowBefore,
              "new events": await causesAfter(db, mark, "c1"),
            },
            "(6) c1 active -> trialing under payment",
          ).toEqual({ error: "55000", status: "active", "row unchanged": true, "new events": [] });
        }
      }),
    ONE_SERVER_MS,
  );

  it(
    "T5: the job leaves a new clinic's trial alone one millisecond before its end and makes it read_only, with the cause scheduled_job, at the end, which is 00:00 Riyadh on the 31st day",
    () =>
      withCleanup(async (defer) => {
        // Done-when 4. A template copy, no server. On main cN is comped with a
        // NULL end, so the first assertion (its status reads `trialing`)
        // fails.
        const db = await templateCopy(defer, "t5");
        await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('cN', 'عيادة جديدة', $1)`, [CREATED_AT]);
        expect(await statusOf(db, "cN"), "setup: cN's status after its insert").toBe("trialing");
        const { start, end } = await periodOf(db, "cN");
        expect(end, "setup: cN has an end").not.toBeNull();
        const e = end as number;

        type Step = { clinicId: string; from: string; to: string };
        type JobResult = { changed: Step[]; failed: unknown[] };
        type Job = {
          runSubscriptionJob: (options: {
            connectionString: string;
            now: Date;
            report: (error: unknown, context: unknown) => void;
          }) => Promise<JobResult>;
        };
        const job = (await import(JOB_URL)) as Job;
        const run = async (now: number) => {
          const reports: unknown[] = [];
          const result = await job.runSubscriptionJob({
            connectionString: db.ownerUrl,
            now: new Date(now),
            report: (error, context) => {
              reports.push({ error, context });
            },
          });
          return { changed: result.changed, failed: result.failed, reports };
        };

        // E - 1 ms is 23:59:59.999 Riyadh on creation date + 29: not yet.
        const creation = riyadhDate(start);
        expect(
          { "E - 1 ms's Riyadh date minus the creation date": daysBetween(creation, riyadhDate(e - 1)), "E's": daysBetween(creation, riyadhDate(e)) },
          "the end's Riyadh dates",
        ).toEqual({ "E - 1 ms's Riyadh date minus the creation date": 29, "E's": 30 });

        const early = await run(e - 1);
        expect(
          {
            "cN in changed": early.changed.filter((s) => s.clinicId === "cN"),
            status: await statusOf(db, "cN"),
            failed: early.failed,
            reports: early.reports,
            "c1": await statusOf(db, "c1"),
          },
          "the run at E - 1 ms",
        ).toEqual({ "cN in changed": [], status: "trialing", failed: [], reports: [], c1: "comped" });

        const mark = await lastEventId(db);
        const due = await run(e);
        expect(
          {
            changed: due.changed.filter((s) => s.clinicId === "cN"),
            status: await statusOf(db, "cN"),
            "event causes": await causesAfter(db, mark, "cN"),
            failed: due.failed,
            reports: due.reports,
            "c1": await statusOf(db, "c1"),
          },
          "the run at E",
        ).toEqual({
          changed: [{ clinicId: "cN", from: "trialing", to: "read_only" }],
          status: "read_only",
          "event causes": ["scheduled_job"],
          failed: [],
          reports: [],
          c1: "comped",
        });
      }),
    ONE_SERVER_MS,
  );
});
