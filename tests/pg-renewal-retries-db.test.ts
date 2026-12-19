import { randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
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
// T1–T10 of #140 (Failed payments: retries, grace and recovery), part
// 140a-0: the database half of the retry schedule, written before the
// implementation, in a separate session, from the approved spec (v3.1). PR
// 140a-0 ships them with no migration, so every one is red on main by design,
// until 140a merges migrations/0025_renewal_retries.sql. The two edits E1 and
// E2 are in pg-migrations (T1, the ledger and the text "twenty-five") and
// pg-clinic-schema (S1, the ledger), each marked "#140 (PR 140a-0)".
//
// What each does on main, where migrations/0025_renewal_retries.sql doesn't
// exist, so neither billing_now() nor renewal_window() does, and renewal_due()
// and renewal_begin() are still 0024's (now(), no retry):
//  - T1: the 0001–0024 control passes, then reading 0025_renewal_retries.sql
//    gives ENOENT, not "applied" and not P0001.
//  - T2, T3: the catalog read of billing_now is empty, or the first call fails
//    42883 (no such function).
//  - T4, T5, T6, T7, T8: setClock creates a billing_now() that 0024's
//    functions never call (they read now()), so the first call at a fixed
//    clock finds nothing due (the clinics' ends are in the real past, so 0024
//    lists them, but a retry that is only due on a later day never comes: the
//    second pass answers already_failed where the spec wants a new charge).
//  - T9: each case first checks a control clinic that must be due for a retry
//    at day 1, and on main it isn't.
//  - T10: `SELECT billing_now()` fails 42883.
//
// "Admin" is the harness's admin URL (`db.query`, `db.ownerUrl`), a
// superuser. "As mada_app" is `db.url`. The tests import no app code (T4 also
// imports the subscription job script, the way pg-subscription-job.test.ts
// does): every other call goes through SQL. Every test runs in its own copy of
// one migrated template database, holding only the clinics that test names,
// the plan seed and the migration's comped c1 (never due). Plans are seeded as
// admin: individual v1, clinic v1 (retired) plus clinic v2 (active, public,
// 2–10 seats), enterprise v1 (active, not public). Subscription edits are made
// as admin with the cause `founder` and a reason. A test token is a token row
// inserted as admin. `renewal_*` run as mada_app with no clinic context, as
// the renewal pass would.
//
// The clock. `setClock(db, iso)` replaces public.billing_now() as admin in
// that test's own database copy with a function returning `iso`. It is never
// set after the real now (0022's finished_at >= started_at: renewal_paid and
// renewal_declined stamp finished_at with the real clock). The renewal date is
// E = 2026-02-28T21:00:00Z (Riyadh March 1); D(n, extra) is E + n x 24 h plus
// `extra`. Instants carry six fractional digits so a microsecond before a
// boundary can be written exactly.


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
        const server = await startServer({ dataDir, env: { DATABASE_URL: db.url, MADA_PAYMENTS: "" } });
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


/** A statement for `runTx`: SQL text, or SQL with its parameters. */
type Statement = string | { sql: string; params?: unknown[] };

type TxOptions = {
  /** app.clinic_id, transaction-local, when given. */
  clinic?: string;
};

/**
 * One transaction on its own connection: BEGIN, then app.clinic_id
 * (transaction-local) when given, then each statement in order, then COMMIT.
 * The last statement's rows are returned. At the first failure (COMMIT
 * included) it rolls back and throws that error. The connection is ended
 * either way.
 */
async function runTx(url: string, options: TxOptions, statements: Statement[]): Promise<Row[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("BEGIN");
    if (options.clinic !== undefined) await client.query(`SELECT set_config('app.clinic_id', $1, true)`, [options.clinic]);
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

/** What `asApp` gives: the last statement's rows, or the first failure's SQLSTATE. */
type AppOutcome = { rows: Row[] } | { code: string | undefined };

/** One transaction as mada_app, with a clinic context when given. */
async function asApp(db: Db, options: TxOptions, statements: Statement[]): Promise<AppOutcome> {
  try {
    return { rows: await runTx(db.url, options, statements) };
  } catch (e) {
    return { code: (e as PgErr).code };
  }
}

/** A connected client on `url`, ended by `defer`. */
async function clientOn(url: string, defer: Defer): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  defer(() => client.end().catch(() => {}));
  return client;
}

const backendPid = async (client: pg.Client) => Number((await client.query(`SELECT pg_backend_pid() AS p`)).rows[0].p);

/** Starts a statement on `client` without waiting: its outcome is the rows, or the error. */
const startOn = (client: pg.Client, sql: string, params: unknown[]) =>
  client.query(sql, params).then(
    (r) => ({ rows: r.rows as Row[] }),
    (err: PgErr) => ({ err }),
  );

/**
 * Polls pg_stat_activity (as admin, on another connection) for `pid` until it
 * waits on a lock, for up to 5 s. Gives the last wait it saw.
 */
async function lockWait(db: Db, pid: number): Promise<Row> {
  let last: Row = {};
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    last = (await db.query(`SELECT wait_event_type, wait_event FROM pg_stat_activity WHERE pid = $1`, [pid]))[0] ?? {};
    if (last.wait_event_type === "Lock") break;
    await sleep(50);
  }
  return last;
}

/* ─── Rows ─────────────────────────────────────────────────────────────── */

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** Every row of every table in public, as text, sorted, by table (one connection). */
type Snap = Record<string, string[]>;

async function snapshot(db: Db): Promise<Snap> {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    const tables = (await client.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`)).rows.map(
      (r) => r.tablename as string,
    );
    const out: Snap = {};
    for (const t of tables) {
      out[t] = (await client.query(`SELECT x::text AS r FROM ${quoteIdent(t)} x ORDER BY 1`)).rows.map((r) => r.r as string);
    }
    return out;
  } finally {
    await client.end();
  }
}

type Changes = Record<string, { added: string[]; removed: string[] }>;

/** The tables whose rows differ between two snapshots, with the rows that appeared and the rows that went. */
function changedTables(before: Snap, after: Snap): Changes {
  const out: Changes = {};
  for (const t of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const b = before[t] ?? [];
    const a = after[t] ?? [];
    const added = a.filter((r) => !b.includes(r));
    const removed = b.filter((r) => !a.includes(r));
    if (added.length > 0 || removed.length > 0) out[t] = { added, removed };
  }
  return out;
}

/** The names of the tables `changedTables` reports, sorted. */
const changedNames = (c: Changes) => Object.keys(c).sort();

/** Rows sorted by a key, in code-unit order (never by the database's collation). */
const sorted = <T>(rows: T[], key: (r: T) => string): T[] =>
  [...rows].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
/* ─── Fixtures ─────────────────────────────────────────────────────────── */

/** Inserts one plans row as admin, every value a bound parameter. */
async function insertPlan(
  db: Db,
  p: {
    code: string;
    version: number;
    nameAr: string;
    price: number;
    min: number;
    max: number;
    allowance: number | null;
    features: string[];
    active: boolean;
    isPublic: boolean;
  },
): Promise<void> {
  await db.query(
    `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats,
                       report_allowance_per_seat, features, active, public, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[], $10, $11, $12)`,
    [p.code, p.version, p.nameAr, `Plan ${p.code}`, p.price, p.min, p.max, p.allowance, p.features, p.active, p.isPublic, CREATED_AT],
  );
}

/** An account with a membership in `clinic`, as admin. */
async function addStaff(db: Db, id: string, clinic: string, role: "owner" | "therapist", deactivated = false): Promise<void> {
  await db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, $2, NULL, $3, $4)`, [
    id,
    "حساب اختبار",
    `${id}@checkout.test`,
    CREATED_AT,
  ]);
  await db.query(
    `INSERT INTO memberships(staff_id, clinic_id, role, "createdAt", deactivated_at) VALUES ($1, $2, $3, $4, ${deactivated ? "now()" : "NULL"})`,
    [id, clinic, role, CREATED_AT],
  );
}
/** The founder's hand edit, as admin, in one transaction, with a reason: `set` is the SET list after the reason. */
async function founder(db: Db, clinic: string, set: string): Promise<void> {
  await runTx(db.ownerUrl, {}, [
    `SELECT set_config('mada.subscription_cause', 'founder', true)`,
    { sql: `UPDATE subscriptions SET reason = $1, ${set} WHERE clinic_id = $2`, params: [REASON, clinic] },
  ]);
}

const newPayment = () => `pay_${randomBytes(6).toString("hex")}`;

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

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const JOB_URL = pathToFileURL(path.join(ROOT, "scripts", "subscription-job.mjs")).href;

/** One server on a template copy: the first test in a run also pays for the migrating server start. */
const ONE_SERVER_MS = 2 * SERVER_START_MS + 120_000;
/** A test with no server. */
const NO_SERVER_MS = 120_000;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const REASON = "تعديل المؤسس للاختبار";

const INDIVIDUAL_PRICE = 20000;
const CLINIC_V1_PRICE = 12000;
const CLINIC_V2_PRICE = 15000;
const ENTERPRISE_PRICE = 50000;
const CLINIC_NAME_AR = "العيادة";
const INDIVIDUAL_NAME_AR = "الفردي";
const ENTERPRISE_NAME_AR = "المؤسسات";

/** The instant `iso`, as a SQL literal. */
const at = (iso: string) => `'${iso}'::timestamptz`;
/** A timestamptz column as UTC text, `2026-01-31T21:00:00Z`. */
const ISO = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

/* ─── Fixtures: the world ──────────────────────────────────────────────── */

type Seed = {
  id: string;
  status: "active" | "past_due" | "trialing" | "read_only" | "cancelled" | "comped";
  plan?: "v1" | "v2" | "ent";
  seats?: number;
  override?: number;
  /** A SQL expression. Default: one month before the end. */
  start?: string;
  /** A SQL expression, or null for no end. Default: 2026-02-14T21:00:00Z (in the past). */
  end?: string | null;
  /** A saved card token for the clinic. Default true. */
  token?: boolean;
};

const PAST_END = at("2026-02-14T21:00:00Z");

/** The founder's SET list for one clinic. */
function seedSet(s: Seed): string {
  const end = s.end === undefined ? PAST_END : s.end;
  const start = s.start ?? (end === null ? at("2026-01-01T00:00:00Z") : `(${end}) - interval '1 month'`);
  const plan = { v1: ["clinic", 1], v2: ["clinic", 2], ent: ["enterprise", 1] } as const;
  const planSet = s.plan === undefined ? `plan_code = NULL, plan_version = NULL` : `plan_code = '${plan[s.plan][0]}', plan_version = ${plan[s.plan][1]}`;
  return [
    `status = '${s.status}'`,
    planSet,
    `seats = ${s.seats ?? 3}`,
    `price_per_seat_override_halalas = ${s.override ?? "NULL"}`,
    `current_period_start = ${start}`,
    `current_period_end = ${end === null ? "NULL" : end}`,
  ].join(", ");
}

/** An active clinic on clinic v2 with 2 seats, due (its end is in the past), with a token. */
const active = (id: string, extra: Partial<Seed> = {}): Seed => ({ id, status: "active", plan: "v2", seats: 2, ...extra });

/**
 * A template copy with the plan seed and exactly these clinics, each with the
 * subscription the seed gives, and a token row for each that wants one. Clinic
 * v1 is active while clinics that sit on it are seeded (the plan guard needs
 * an active version), then retired, and v2 is added.
 */
async function worldDb(defer: Defer, tag: string, seeds: Seed[]): Promise<Db> {
  const db = await templateCopy(defer, tag);
  await insertPlan(db, { code: "individual", version: 1, nameAr: INDIVIDUAL_NAME_AR, price: INDIVIDUAL_PRICE, min: 1, max: 1, allowance: 30, features: [], active: true, isPublic: true });
  await insertPlan(db, { code: "clinic", version: 1, nameAr: CLINIC_NAME_AR, price: CLINIC_V1_PRICE, min: 2, max: 10, allowance: null, features: ["impact_dashboard"], active: true, isPublic: true });
  await insertPlan(db, { code: "enterprise", version: 1, nameAr: ENTERPRISE_NAME_AR, price: ENTERPRISE_PRICE, min: 1, max: 9999, allowance: null, features: [], active: true, isPublic: false });
  for (const s of seeds) {
    await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [s.id, `عيادة ${s.id}`, CREATED_AT]);
  }
  for (const s of seeds.filter((x) => x.plan === "v1")) await founder(db, s.id, seedSet(s));
  await db.query(`UPDATE plans SET active = false WHERE code = 'clinic' AND version = 1`);
  await insertPlan(db, { code: "clinic", version: 2, nameAr: CLINIC_NAME_AR, price: CLINIC_V2_PRICE, min: 2, max: 10, allowance: null, features: ["impact_dashboard"], active: true, isPublic: true });
  for (const s of seeds.filter((x) => x.plan !== "v1")) await founder(db, s.id, seedSet(s));
  for (const s of seeds.filter((x) => x.token !== false)) {
    await db.query(`INSERT INTO subscription_card_tokens(clinic_id, token, saved_at) VALUES ($1, $2, now())`, [s.id, `tok_test_${s.id}`]);
  }
  return db;
}

/* ─── Calling the functions ────────────────────────────────────────────── */

/** One call as mada_app with no clinic context (as the pass and the webhook have none): the `r` column. */
async function callApp(db: Db, sql: string, params: unknown[] = []): Promise<unknown> {
  return (await runTx(db.url, {}, [{ sql, params }]))[0].r;
}

type Answer = Record<string, unknown> & { result: string };
type Charge = {
  result: "charge";
  attempt_id: number;
  idempotency_key: string;
  amount_halalas: number;
  description: string;
  token: string;
  invoice_number: number;
};

const dueR = (db: Db) => callApp(db, `SELECT public.renewal_due() AS r`) as Promise<string[]>;
const beginR = (db: Db, clinic: string | null) => callApp(db, `SELECT public.renewal_begin($1::text) AS r`, [clinic]) as Promise<Answer>;

/** `renewal_begin`, which must answer `charge`. */
async function charged(db: Db, clinic: string): Promise<Charge> {
  const r = await beginR(db, clinic);
  if (r.result !== "charge") throw new Error(`renewal_begin(${clinic}) answered ${JSON.stringify(r)}`);
  return r as unknown as Charge;
}

const PAID_SQL = `SELECT public.renewal_paid($1::bigint, $2::text, $3::integer) AS r`;
const DECLINED_SQL = `SELECT public.renewal_declined($1::bigint, $2::text, $3::text) AS r`;

const paidR = (db: Db, attempt: number | null, pay: string | null, amount: number | null) =>
  callApp(db, PAID_SQL, [attempt, pay, amount]) as Promise<string>;
const declinedR = (db: Db, attempt: number | null, pay: string | null, code: string | null) =>
  callApp(db, DECLINED_SQL, [attempt, pay, code]) as Promise<string>;


/** One clinic's subscription row, in the columns the tests compare. */
const subRow = async (db: Db, clinic: string) =>
  (
    await db.query(
      `SELECT status, plan_code, plan_version, seats, price_per_seat_override_halalas, reason,
              ${ISO("current_period_start")} AS current_period_start, ${ISO("current_period_end")} AS current_period_end
       FROM subscriptions WHERE clinic_id = $1`,
      [clinic],
    )
  )[0];


type Reported = { error: unknown };
type JobResult = { changed: { clinicId: string; from: string; to: string }[]; failed: { clinicId: string; code: string | null }[] };
type Job = {
  runSubscriptionJob: (options: {
    connectionString: string;
    now: Date;
    report: (error: unknown, context: { clinicId: string | null }) => void | Promise<void>;
  }) => Promise<JobResult>;
};

/* ─── The clock and the schedule ───────────────────────────────────────── */

const MIGRATION = "0025_renewal_retries.sql";
const BEFORE_0025 = [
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
  "0021_trial.sql",
  "0022_subscription_invoices.sql",
  "0023_checkout.sql",
  "0024_renewals.sql",
];
const NEW_FUNCTIONS = ["billing_now", "renewal_window"];

/** The renewal date, as the spec's E. */
const E_ISO = "2026-02-28T21:00:00Z";
const E_MS = Date.parse(E_ISO);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** `billing_period_end(E)`, the end of the period an invoice for E covers. */
const E_PERIOD_END = "2026-03-31T21:00:00Z";

/** An instant as text with six fractional digits: `ms` since the epoch plus `us` microseconds (may be negative). */
function instant(ms: number, us = 0): string {
  const total = ms * 1000 + us;
  const base = new Date(Math.floor(total / 1000)).toISOString();
  return base.replace("Z", `${String(total % 1000).padStart(3, "0")}Z`);
}

/** D(n, extra): E + n x 24 h, plus `extra` hours, minutes and microseconds. */
function D(n: number, extra: { h?: number; min?: number; us?: number } = {}): string {
  return instant(E_MS + n * DAY + (extra.h ?? 0) * HOUR + (extra.min ?? 0) * 60_000, extra.us ?? 0);
}

/** One microsecond before D(n). */
const before = (n: number) => D(n, { us: -1 });

/** Replaces public.billing_now() as admin in this test's own copy. */
async function setClock(db: Db, iso: string): Promise<void> {
  if (!/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(iso)) throw new Error(`setClock: not an instant: ${iso}`);
  if (Date.parse(iso) > Date.now()) throw new Error(`setClock: ${iso} is after the real now`);
  await db.query(
    `CREATE OR REPLACE FUNCTION public.billing_now() RETURNS timestamptz LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$ BEGIN RETURN '${iso}'::timestamptz; END $$`,
  );
}

/** An instant column as UTC text with six fractional digits. */
const ISO_US = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** One clinic's attempts, oldest first. */
const attemptsOf = (db: Db, clinic: string) =>
  db.query(
    `SELECT id::int AS id, invoice_number, method, reference, amount_halalas, status, failure_code, ${ISO_US("started_at")} AS started_at
     FROM subscription_invoice_attempts WHERE clinic_id = $1 ORDER BY id`,
    [clinic],
  );

const keyPrefixOf = async (db: Db, clinic: string) =>
  String((await db.query(`SELECT key_prefix FROM subscription_renewals WHERE clinic_id = $1`, [clinic]))[0].key_prefix);

/** The invoice rows of one clinic. */
const invoicesOf = (db: Db, clinic: string) =>
  db.query(
    `SELECT number, status, ${ISO("period_start")} AS period_start, ${ISO("period_end")} AS period_end, total_halalas
     FROM subscription_invoices WHERE clinic_id = $1 ORDER BY number`,
    [clinic],
  );

/** A clinic due at E: active, clinic v2, `seats` seats, period [E - 1 month, E], a token. */
const dueAtE = (id: string, extra: Partial<Seed> = {}): Seed => active(id, { seats: 3, end: at(E_ISO), ...extra });

const TOTAL = CLINIC_V2_PRICE * 3;

/** `renewal_begin`, declined at once: the Charge, and what renewal_declined answered. */
async function chargeAndDecline(db: Db, clinic: string): Promise<{ charge: Charge; outcome: string }> {
  const charge = await charged(db, clinic);
  const outcome = await declinedR(db, charge.attempt_id, newPayment(), "card_declined");
  return { charge, outcome };
}

/** At `clock`, nothing is due and renewal_begin answers already_failed and writes nothing. */
async function expectQuiet(db: Db, clinic: string, clock: string, label: string): Promise<void> {
  await setClock(db, clock);
  expect(await dueR(db), `${label}: renewal_due is empty`).toEqual([]);
  const snap = await snapshot(db);
  expect(await beginR(db, clinic), `${label}: renewal_begin`).toEqual({ result: "already_failed" });
  expect(changedTables(snap, await snapshot(db)), `${label}: nothing is written`).toEqual({});
}

/** The retry at `clock`: due, a new charge, and a decline that changes only that attempt. */
async function retryAndDecline(db: Db, clinic: string, clock: string, earlier: number[], label: string): Promise<Charge> {
  await setClock(db, clock);
  expect(await dueR(db), `${label}: renewal_due lists ${clinic}`).toEqual([clinic]);
  const charge = await charged(db, clinic);
  expect(earlier, `${label}: a new attempt`).not.toContain(charge.attempt_id);
  expect(charge.idempotency_key, `${label}: the key is key_prefix-<attempt id>`).toBe(`${await keyPrefixOf(db, clinic)}-${charge.attempt_id}`);
  expect(charge.amount_halalas, `${label}: the invoice total`).toBe(TOTAL);
  const snap = await snapshot(db);
  expect(await declinedR(db, charge.attempt_id, newPayment(), "card_declined"), `${label}: renewal_declined`).toBe("declined");
  const changes = changedTables(snap, await snapshot(db));
  expect(changedNames(changes), `${label}: only the attempts table changes`).toEqual(["subscription_invoice_attempts"]);
  expect(
    { added: changes.subscription_invoice_attempts.added.length, removed: changes.subscription_invoice_attempts.removed.length },
    `${label}: and only that attempt`,
  ).toEqual({ added: 1, removed: 1 });
  return charge;
}

/** The owner of a clinic in the fixture. */
const ownerOf = (clinic: string) => `own_${clinic}`;

/** A seeded hosted attempt on `clinic`'s renewal invoice, as admin: a checkout row plus a card attempt with the same reference. */
async function seedHosted(db: Db, clinic: string, pay: string, startedAt: string, status: "pending" | "failed" | "succeeded"): Promise<void> {
  const invoice = Number((await db.query(`SELECT invoice_number FROM subscription_renewals WHERE clinic_id = $1`, [clinic]))[0].invoice_number);
  await addStaff(db, ownerOf(clinic), clinic, "owner");
  await db.query(
    `INSERT INTO subscription_checkouts(payment_id, clinic_id, invoice_number, plan_code, plan_version, seats, started_by, redirect_url, created_at)
     VALUES ($1, $2, $3, 'clinic', 2, 3, $4, $5, $6::timestamptz)`,
    [pay, clinic, invoice, ownerOf(clinic), `https://pay.example.test/h/${pay}`, startedAt],
  );
  await db.query(
    `INSERT INTO subscription_invoice_attempts(invoice_number, clinic_id, method, reference, amount_halalas, status, failure_code, started_at, finished_at)
     VALUES ($1, $2, 'card', $3, $4, $5, $6, $7::timestamptz, $8::timestamptz)`,
    [invoice, clinic, pay, TOTAL, status, status === "failed" ? "hosted_declined" : null, startedAt, status === "pending" ? null : startedAt],
  );
}

/** A subscription's events, oldest first, with whether each differs only in status and period. */
const eventsOnlyStatusAndPeriod = (db: Db, clinic: string) =>
  db.query(
    `SELECT cause, old_values->>'status' AS old_status, new_values->>'status' AS new_status,
            ((old_values - 'status' - 'current_period_start' - 'current_period_end') = (new_values - 'status' - 'current_period_start' - 'current_period_end')) AS only_status_and_period,
            ((old_values->>'current_period_start') IS DISTINCT FROM (new_values->>'current_period_start')) AS start_moved,
            ((old_values->>'current_period_end') IS DISTINCT FROM (new_values->>'current_period_end')) AS end_moved
     FROM subscription_events WHERE clinic_id = $1 ORDER BY id`,
    [clinic],
  );

/** The subscription job at `now`, as admin. */
async function jobAt(db: Db, now: string) {
  const job = (await import(JOB_URL)) as Job;
  const reports: Reported[] = [];
  const result = await job.runSubscriptionJob({
    connectionString: db.ownerUrl,
    now: new Date(Date.parse(now)),
    report: (error) => {
      reports.push({ error });
    },
  });
  return { result, reports };
}

/* ─── The tests ────────────────────────────────────────────────────────── */

describe("renewal retries (#140, 140a)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "T1: 0025_renewal_retries.sql under a NOSUPERUSER BYPASSRLS owner applies; under an owner without BYPASSRLS it fails P0001 naming the role, leaves billing_now and renewal_window absent and renewal_due and renewal_begin as 0024 made them",
    () =>
      withCleanup(async (defer) => {
        // The guard. No server. On main (a) gives ENOENT, not "applied", and
        // (c) gives ENOENT, not P0001.
        const state = async (db: Db) => ({
          created: sorted(
            await db.query(`SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = ANY($1::text[])`, [NEW_FUNCTIONS]),
            (r) => String(r.proname),
          ).map((r) => r.proname),
          bodies: sorted(
            await db.query(`SELECT proname, prosrc FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('renewal_due', 'renewal_begin')`),
            (r) => String(r.proname),
          ),
        });

        // (a) A BYPASSRLS owner that isn't a superuser: 0001–0024, then 0025.
        const a = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(a.url, BEFORE_0025), `(a) control: 0001–0024 as ${a.role}`).toEqual(applied(BEFORE_0025));
        const control = await state(a.db);
        expect(control.created, "(a) control: neither function exists yet").toEqual([]);
        expect(control.bodies.map((r) => r.proname), "(a) control: 0024's two functions").toEqual(["renewal_begin", "renewal_due"]);
        expect(await applyEach(a.url, [MIGRATION]), `(a) ${MIGRATION} as ${a.role}`).toEqual(applied([MIGRATION]));
        const after = await state(a.db);
        expect(after.created, "(a) billing_now and renewal_window exist").toEqual([...NEW_FUNCTIONS]);
        expect(
          after.bodies.map((r) => r.prosrc === control.bodies.find((c) => c.proname === r.proname)?.prosrc),
          "(a) renewal_begin and renewal_due were replaced",
        ).toEqual([false, false]);

        // (b) The same files as an owner without BYPASSRLS.
        const b = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(b.url, BEFORE_0025), `(b) control: 0001–0024 as ${b.role}`).toEqual(applied(BEFORE_0025));
        const bBefore = await state(b.db);
        await runOn(testDatabaseUrl(), `ALTER ROLE ${b.role} NOBYPASSRLS`);
        const err = await pgError(() => applyAs(b.url, readMigration(MIGRATION)));
        expect(err, `(c) ${MIGRATION} as ${b.role} without BYPASSRLS`).toMatchObject({
          code: "P0001",
          message: expect.stringContaining(b.role),
        });
        expect(await state(b.db), "(c) nothing is left behind: no new function, and 0024's two bodies as they were").toEqual(bBefore);
      }),
    NO_SERVER_MS,
  );

  it(
    "T2: billing_now and renewal_window have the specified attributes and no grant, renewal_due and renewal_begin keep #139's attributes, all four bodies are clean, and mada_app can neither call nor replace billing_now",
    () =>
      withCleanup(async (defer) => {
        // A template copy, no server. On main the first catalog read finds no
        // billing_now, so the second assertion fails.
        const db = await templateCopy(defer, "t2");
        const names = [...NEW_FUNCTIONS, "renewal_due", "renewal_begin"];
        const fns = sorted(
          await db.query(
            `SELECT p.proname, p.prosecdef, l.lanname AS lang, p.provolatile::text AS volatility, p.proisstrict, p.proconfig, pg_get_function_result(p.oid) AS result,
                    has_function_privilege('mada_app', p.oid, 'EXECUTE') AS app_may,
                    (p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')) AS public_may,
                    (SELECT coalesce(json_agg(g.who ORDER BY g.who), '[]'::json) FROM (
                       SELECT coalesce(r.rolname, a.grantee::text) AS who FROM aclexplode(p.proacl) a
                         LEFT JOIN pg_roles r ON r.oid = a.grantee WHERE a.grantee <> p.proowner) g) AS non_owner_grantees,
                    p.prosrc
             FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
             WHERE p.pronamespace = 'public'::regnamespace AND p.proname = ANY($1::text[])`,
            [names],
          ),
          (f) => String(f.proname),
        );
        expect(
          fns.map((f) => f.proname),
          "exactly the four functions, one each",
        ).toEqual([...names].sort());
        const byName = Object.fromEntries(fns.map((f) => [f.proname as string, f]));
        const attrs = (f: Row) => ({
          prosecdef: f.prosecdef,
          lang: f.lang,
          volatility: f.volatility,
          result: f.result,
          app_may: f.app_may,
          public_may: f.public_may,
          grantees: f.non_owner_grantees,
        });
        expect(attrs(byName.billing_now), "billing_now: invoker, plpgsql, STABLE, owner-only").toEqual({
          prosecdef: false,
          lang: "plpgsql",
          volatility: "s",
          result: "timestamp with time zone",
          app_may: false,
          public_may: false,
          grantees: [],
        });
        expect(byName.billing_now.proconfig, "billing_now: search_path and nothing else").toEqual(["search_path=public, pg_temp"]);
        const normalised = String(byName.billing_now.prosrc).replace(/\s+/g, " ").trim().replace(/;$/, "");
        expect(normalised, "billing_now: the body is BEGIN RETURN now(); END").toBe("BEGIN RETURN now(); END");
        expect(attrs(byName.renewal_window), "renewal_window: invoker, sql, STABLE, owner-only").toEqual({
          prosecdef: false,
          lang: "sql",
          volatility: "s",
          result: "integer",
          app_may: false,
          public_may: false,
          grantees: [],
        });
        expect(byName.renewal_window.proisstrict, "renewal_window: STRICT").toBe(true);
        expect(byName.renewal_window.proconfig, "renewal_window: search_path and nothing else").toEqual(["search_path=public, pg_temp"]);
        const writer = (result: string) => ({
          prosecdef: true,
          lang: "plpgsql",
          volatility: "v",
          result,
          app_may: true,
          public_may: false,
          grantees: ["mada_app"],
        });
        expect(attrs(byName.renewal_due), "renewal_due: as #139's T2").toEqual(writer("text[]"));
        expect(attrs(byName.renewal_begin), "renewal_begin: as #139's T2").toEqual(writer("jsonb"));
        for (const w of ["renewal_due", "renewal_begin"]) expect(byName[w].proconfig, `${w}: search_path and nothing else`).toEqual(["search_path=public, pg_temp"]);

        // Bodies: #139's rules.
        const allTables = (await db.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`)).map((r) => r.tablename as string);
        const BARE_TABLE = new RegExp(`\\b(?:from|join|into|update)\\s+"?(?:${allTables.join("|")})\\b`, "i");
        const WRITES_FORBIDDEN = /(insert\s+into|update|delete\s+from|truncate)\s+(only\s+)?(public\.)?"?(clinics|seat_limit_events)\b/i;
        const bodyProblems = (src: string) => ({
          bareTable: BARE_TABLE.test(src),
          deleteOrTruncate: /\b(delete|truncate)\b/i.test(src),
          forbiddenName: /seat_limit|audit_events|staff_events/i.test(src),
          writesClinics: WRITES_FORBIDDEN.test(src),
          comment: /--/.test(src),
        });
        const clean = { bareTable: false, deleteOrTruncate: false, forbiddenName: false, writesClinics: false, comment: false };
        expect(
          Object.fromEntries(fns.map((f) => [f.proname as string, bodyProblems(String(f.prosrc))])),
          "function bodies",
        ).toEqual(Object.fromEntries([...names].sort().map((n) => [n, clean])));
        expect(
          {
            "bare table after FROM": bodyProblems("SELECT 1 FROM subscriptions s").bareTable,
            qualified: bodyProblems("SELECT 1 FROM public.subscriptions s").bareTable,
            DELETE: bodyProblems("DELETE FROM public.subscription_renewals").deleteOrTruncate,
            seat_limit: bodyProblems("SELECT seat_limit").forbiddenName,
            comment: bodyProblems("SELECT 1 -- note").comment,
          },
          "control: the body checks flag planted text",
        ).toEqual({ "bare table after FROM": true, qualified: false, DELETE: true, seat_limit: true, comment: true });

        // As mada_app the clock can be neither read nor replaced.
        expect(await asApp(db, {}, [`SELECT public.billing_now() AS r`]), "mada_app: SELECT billing_now()").toEqual({ code: "42501" });
        expect(
          await asApp(db, {}, [`CREATE OR REPLACE FUNCTION public.billing_now() RETURNS timestamptz LANGUAGE plpgsql STABLE AS $$ BEGIN RETURN '2000-01-01T00:00:00Z'::timestamptz; END $$`]),
          "mada_app: CREATE OR REPLACE FUNCTION public.billing_now()",
        ).toEqual({ code: "42501" });
      }),
    ONE_SERVER_MS,
  );

  it(
    "T3: renewal_window puts every boundary in the right window to the microsecond, under any session TimeZone, and gives NULL for NULL",
    () =>
      withCleanup(async (defer) => {
        // As admin, no server. On main the first call fails 42883.
        const db = await templateCopy(defer, "t3");
        const points: [string, string, number | null][] = [
          ["E - 1 µs", before(0), 0],
          ["E", D(0), 0],
          ["D(1) - 1 µs", before(1), 0],
          ["D(1)", D(1), 1],
          ["D(3) - 1 µs", before(3), 1],
          ["D(3)", D(3), 2],
          ["D(7) - 1 µs", before(7), 2],
          ["D(7)", D(7), 3],
          ["D(14) - 1 µs", before(14), 3],
          ["D(14)", D(14), 4],
        ];
        for (const zone of ["UTC", "Asia/Riyadh", "America/New_York"]) {
          const rows = await runTx(db.ownerUrl, {}, [
            `SET LOCAL TimeZone = '${zone}'`,
            {
              sql: `SELECT u.i::int AS i, public.renewal_window($1::timestamptz, u.t::timestamptz) AS w
                    FROM unnest($2::text[]) WITH ORDINALITY AS u(t, i) ORDER BY u.i`,
              params: [E_ISO, [...points.map((p) => p[1]), null]],
            },
          ]);
          expect(
            rows.map((r) => r.w),
            `${zone}: the window of each instant, and NULL for a NULL instant`,
          ).toEqual([...points.map((p) => p[2]), null]);
          const nullStart = await runTx(db.ownerUrl, {}, [
            `SET LOCAL TimeZone = '${zone}'`,
            { sql: `SELECT public.renewal_window(NULL::timestamptz, $1::timestamptz) AS w`, params: [D(1)] },
          ]);
          expect(nullStart[0].w, `${zone}: a NULL start gives NULL`).toBeNull();
        }
      }),
    ONE_SERVER_MS,
  );

  it(
    "T4: the schedule on a fixed clock: one charge on day 0, 1, 3 and 7, none a microsecond early or from day 14, each on a new attempt and key; the job then moves the clinic to read_only",
    () =>
      withCleanup(async (defer) => {
        // Clinic xa: active, clinic v2, 3 seats, period [E - 1 month, E], a
        // token. A template copy, no server. On main the day-1 pass finds
        // already_failed where a new charge is due.
        const db = await worldDb(defer, "t4", [dueAtE("xa")]);
        const ids: number[] = [];

        // Day 0, one hour in: due, charged, declined.
        await setClock(db, D(0, { h: 1 }));
        expect(await dueR(db), "D(0,+1h): renewal_due").toEqual(["xa"]);
        const first = await chargeAndDecline(db, "xa");
        expect(first.outcome, "D(0,+1h): renewal_declined").toBe("past_due");
        expect(first.charge.amount_halalas, "D(0,+1h): the invoice total").toBe(TOTAL);
        ids.push(first.charge.attempt_id);
        const keys = [first.charge.idempotency_key];

        await expectQuiet(db, "xa", D(0, { h: 1 }), "D(0,+1h)");
        await expectQuiet(db, "xa", before(1), "D(1) - 1 µs");
        const day1 = await retryAndDecline(db, "xa", D(1), ids, "D(1)");
        ids.push(day1.attempt_id);
        keys.push(day1.idempotency_key);
        await expectQuiet(db, "xa", D(1, { h: 1 }), "D(1,+1h) after the day-1 retry");
        await expectQuiet(db, "xa", before(3), "D(3) - 1 µs");
        const day3 = await retryAndDecline(db, "xa", D(3), ids, "D(3)");
        ids.push(day3.attempt_id);
        keys.push(day3.idempotency_key);
        await expectQuiet(db, "xa", before(7), "D(7) - 1 µs");
        const day7 = await retryAndDecline(db, "xa", D(7), ids, "D(7)");
        ids.push(day7.attempt_id);
        keys.push(day7.idempotency_key);
        await expectQuiet(db, "xa", before(14), "D(14) - 1 µs after the day-7 retry");
        await expectQuiet(db, "xa", D(14), "D(14)");
        expect(new Set(keys).size, "four different keys").toBe(4);

        // The end state.
        const attempts = await attemptsOf(db, "xa");
        expect(
          attempts.map((a) => ({ id: a.id, method: a.method, status: a.status, started_at: a.started_at })),
          "exactly four charge attempts, all failed, started at the four instants",
        ).toEqual(ids.map((id, i) => ({ id, method: "card", status: "failed", started_at: [D(0, { h: 1 }), D(1), D(3), D(7)][i] })));
        expect(
          (await invoicesOf(db, "xa")).map((i) => ({ status: i.status, total: i.total_halalas })),
          "one invoice, still open",
        ).toEqual([{ status: "open", total: TOTAL }]);
        expect((await db.query(`SELECT 1 FROM subscription_renewals WHERE clinic_id = 'xa'`)).length, "one renewal row").toBe(1);
        expect(
          (await eventsOnlyStatusAndPeriod(db, "xa"))
            .filter((e) => e.cause !== "clinic_created" && e.cause !== "founder")
            .map((e) => ({ cause: e.cause, old: e.old_status, new: e.new_status })),
          "one payment event, active to past_due (the seeding's own events set aside)",
        ).toEqual([{ cause: "payment", old: "active", new: "past_due" }]);

        // The job, at a fixed now: nothing a millisecond before 336 h.
        const snap = await snapshot(db);
        const early = await jobAt(db, D(14, { us: -1000 }));
        expect({ changed: early.result.changed, failed: early.result.failed, reports: early.reports }, "the job at D(14) - 1 ms").toEqual({ changed: [], failed: [], reports: [] });
        expect(changedTables(snap, await snapshot(db)), "the job at D(14) - 1 ms: nothing changes").toEqual({});
        const late = await jobAt(db, D(14));
        expect({ changed: late.result.changed, failed: late.result.failed, reports: late.reports }, "the job at D(14)").toEqual({
          changed: [{ clinicId: "xa", from: "past_due", to: "read_only" }],
          failed: [],
          reports: [],
        });
        expect(await subRow(db, "xa"), "read_only, the period end still E").toMatchObject({ status: "read_only", current_period_end: E_ISO });
        expect(
          (await eventsOnlyStatusAndPeriod(db, "xa")).map((e) => e.cause).filter((c) => c !== "clinic_created" && c !== "founder"),
          "the events: payment, then one scheduled_job",
        ).toEqual(["payment", "scheduled_job"]);
        await setClock(db, D(14, { h: 1 }));
        expect(await dueR(db), "D(14,+1h): not due").toEqual([]);
        expect(await beginR(db, "xa"), "D(14,+1h): renewal_begin").toEqual({ result: "not_due" });
      }),
    ONE_SERVER_MS,
  );

  it(
    "T5: a retry that succeeds renews the invoice's own period from E, with no free days, one payment event, and no renewal due until the new end",
    () =>
      withCleanup(async (defer) => {
        // A template copy per clinic (the clock is per database), no server.
        // On main the day-3 begin answers already_failed, not charge.
        const scenario = async (id: string, tag: string, declinesBefore: string[], paidAt: string) => {
          const db = await worldDb(defer, tag, [dueAtE(id)]);
          const ids: number[] = [];
          for (const [i, clock] of declinesBefore.entries()) {
            await setClock(db, clock);
            if (i === 0) {
              const d = await chargeAndDecline(db, id);
              expect(d.outcome, `${id}: the first decline`).toBe("past_due");
              ids.push(d.charge.attempt_id);
            } else {
              const c = await retryAndDecline(db, id, clock, ids, `${id}: the decline at ${clock}`);
              ids.push(c.attempt_id);
            }
          }
          await setClock(db, paidAt);
          const c = await charged(db, id);
          expect(ids, `${id}: the paying retry is a new attempt`).not.toContain(c.attempt_id);
          const eventsBefore = (await eventsOnlyStatusAndPeriod(db, id)).length;
          expect(await paidR(db, c.attempt_id, `pay_ok_${id}`, c.amount_halalas), `${id}: renewal_paid`).toBe("renewed");
          expect((await invoicesOf(db, id)).map((i) => ({ status: i.status, start: i.period_start, end: i.period_end })), `${id}: the invoice is paid`).toEqual([
            { status: "paid", start: E_ISO, end: E_PERIOD_END },
          ]);
          expect(await subRow(db, id), `${id}: active, the period [E, billing_period_end(E)], not starting at ${paidAt}`).toMatchObject({
            status: "active",
            current_period_start: E_ISO,
            current_period_end: E_PERIOD_END,
          });
          const events = (await eventsOnlyStatusAndPeriod(db, id)).slice(eventsBefore);
          expect(events, `${id}: one new event, payment, differing only in status and the period columns`).toEqual([
            { cause: "payment", old_status: "past_due", new_status: "active", only_status_and_period: true, start_moved: true, end_moved: true },
          ]);
          await setClock(db, D(7, { h: 1 }));
          expect(await dueR(db), `${id}: nothing is due until the new end`).toEqual([]);
        };
        await scenario("xb", "t5b", [D(0, { h: 1 }), D(1)], D(3));
        await scenario("xc", "t5c", [D(0, { h: 1 }), D(1), D(3)], D(7));
      }),
    ONE_SERVER_MS,
  );

  it(
    "T6: missed windows collapse into one retry: a late first pass is charged once in its own window, and the next retry waits for the next window",
    () =>
      withCleanup(async (defer) => {
        // A template copy per clinic, no server. On main the D(4) pass finds
        // already_failed.
        const d = await worldDb(defer, "t6d", [dueAtE("xd")]);
        await setClock(d, D(0, { h: 1 }));
        const initial = await chargeAndDecline(d, "xd");
        expect(initial.outcome, "xd: the initial decline").toBe("past_due");
        const ids = [initial.charge.attempt_id];
        const day4 = await retryAndDecline(d, "xd", D(4), ids, "xd at D(4)");
        ids.push(day4.attempt_id);
        expect((await attemptsOf(d, "xd")).at(-1)?.started_at, "xd: the retry started at D(4)").toBe(D(4));
        await expectQuiet(d, "xd", D(4), "xd at D(4) again");
        await expectQuiet(d, "xd", D(6), "xd at D(6)");
        const day7 = await retryAndDecline(d, "xd", D(7), ids, "xd at D(7)");
        ids.push(day7.attempt_id);
        expect(
          (await attemptsOf(d, "xd")).map((a) => a.started_at),
          "xd: three charge attempts, not one per missed day",
        ).toEqual([D(0, { h: 1 }), D(4), D(7)]);

        const e = await worldDb(defer, "t6e", [dueAtE("xe")]);
        await setClock(e, D(2));
        expect(await dueR(e), "xe: due at its first pass at D(2)").toEqual(["xe"]);
        const xe = await chargeAndDecline(e, "xe");
        expect(xe.outcome, "xe: the initial decline at D(2)").toBe("past_due");
        await expectQuiet(e, "xe", D(2), "xe at D(2) again");
        await expectQuiet(e, "xe", before(3), "xe at D(3) - 1 µs");
        const retry = await retryAndDecline(e, "xe", D(3), [xe.charge.attempt_id], "xe at D(3)");
        expect((await attemptsOf(e, "xe")).map((a) => a.started_at), "xe: attempts at D(2) and D(3)").toEqual([D(2), D(3)]);
        expect(retry.attempt_id, "xe: the retry is a new attempt").not.toBe(xe.charge.attempt_id);
      }),
    ONE_SERVER_MS,
  );

  it(
    "T7: a retry is made once per window even when two passes race: the second waits for the first and gets its attempt and key",
    () =>
      withCleanup(async (defer) => {
        // A template copy, no server. On main the first begin at D(1)
        // answers already_failed.
        const db = await worldDb(defer, "t7", [dueAtE("xf")]);
        await setClock(db, D(0, { h: 1 }));
        const initial = await chargeAndDecline(db, "xf");
        expect(initial.outcome, "setup: the day-0 decline").toBe("past_due");
        await setClock(db, D(1));

        const a = await clientOn(db.url, defer);
        const b = await clientOn(db.url, defer);
        await a.query("BEGIN");
        const answerA = (await a.query(`SELECT public.renewal_begin($1::text) AS r`, ["xf"])).rows[0].r as Charge;
        expect(answerA.result, "A: charge").toBe("charge");
        expect(answerA.attempt_id, "A: a new attempt").not.toBe(initial.charge.attempt_id);
        const pidB = await backendPid(b);
        const pendingB = startOn(b, `SELECT public.renewal_begin($1::text) AS r`, ["xf"]);
        expect(await lockWait(db, pidB), "B waits on A's lock").toMatchObject({ wait_event_type: "Lock" });
        await a.query("COMMIT");
        const answerB = await pendingB;
        expect("rows" in answerB ? answerB.rows[0].r : answerB, "B after A commits: A's attempt and key, as a charge").toEqual(answerA);
        expect((await attemptsOf(db, "xf")).map((x) => x.status), "two attempts in all: the decline and one new pending charge").toEqual(["failed", "pending"]);
      }),
    ONE_SERVER_MS,
  );

  it(
    "T8: a pending charge is re-asked with its own key and never retried; a pending hosted payment started under 15 minutes ago holds the retry; a failed hosted attempt is neither a window nor charged; a succeeded one settles",
    () =>
      withCleanup(async (defer) => {
        // One template copy per case, no server. On main (b) finds
        // already_failed at D(1,+10 min) where a retry is due.

        // (a) xg: the day-0 charge is left pending.
        const g = await worldDb(defer, "t8g", [dueAtE("xg")]);
        await setClock(g, D(0));
        const pending = await charged(g, "xg");
        for (const n of [1, 3, 7]) {
          await setClock(g, D(n));
          expect(await dueR(g), `(a) D(${n}): renewal_due lists xg`).toEqual(["xg"]);
          const snap = await snapshot(g);
          expect(await beginR(g, "xg"), `(a) D(${n}): the same attempt and key`).toEqual(pending);
          expect(changedTables(snap, await snapshot(g)), `(a) D(${n}): nothing is written`).toEqual({});
        }
        expect((await attemptsOf(g, "xg")).length, "(a) one attempt in all").toBe(1);

        // (b) xh: a hosted attempt started 5 minutes before D(1) is pending.
        const h = await worldDb(defer, "t8h", [dueAtE("xh")]);
        await setClock(h, D(0));
        const hd = await chargeAndDecline(h, "xh");
        expect(hd.outcome, "(b) setup: the day-0 decline").toBe("past_due");
        await seedHosted(h, "xh", "pay_hosted_xh", D(1, { min: -5 }), "pending");
        await setClock(h, D(1));
        expect(await dueR(h), "(b) D(1): renewal_due omits xh").toEqual([]);
        const snapH = await snapshot(h);
        expect(await beginR(h, "xh"), "(b) D(1): already_failed").toEqual({ result: "already_failed" });
        expect(changedTables(snapH, await snapshot(h)), "(b) D(1): nothing is written").toEqual({});
        await setClock(h, D(1, { min: 10 }));
        expect(await dueR(h), "(b) exactly 15 minutes after it started: renewal_due lists xh").toEqual(["xh"]);
        const retry = await charged(h, "xh");
        expect(retry.attempt_id, "(b) a retry on a new attempt").not.toBe(hd.charge.attempt_id);
        expect(
          (await attemptsOf(h, "xh")).map((a) => ({ reference: a.reference, status: a.status })),
          "(b) the hosted attempt is left alone and is not charged",
        ).toEqual([
          { reference: expect.any(String), status: "failed" },
          { reference: "pay_hosted_xh", status: "pending" },
          { reference: null, status: "pending" },
        ]);

        // (c) xi: a failed hosted attempt at D(1,+1h), in window 1, so counting it as a window would hold the retry.
        const i = await worldDb(defer, "t8i", [dueAtE("xi")]);
        await setClock(i, D(0, { h: 1 }));
        const xi = await chargeAndDecline(i, "xi");
        expect(xi.outcome, "(c) setup: the day-0 decline").toBe("past_due");
        await seedHosted(i, "xi", "pay_hosted_xi", D(1, { h: 1 }), "failed");
        await setClock(i, D(1, { h: 2 }));
        expect(await dueR(i), "(c) D(1,+2h): a retry is due").toEqual(["xi"]);
        const hostedBefore = (await attemptsOf(i, "xi")).find((a) => a.reference === "pay_hosted_xi");
        const retryI = await charged(i, "xi");
        expect(retryI.attempt_id, "(c) a new attempt").not.toBe(xi.charge.attempt_id);
        const attemptsI = await attemptsOf(i, "xi");
        expect(
          attemptsI.map((a) => ({ reference: a.reference === "pay_hosted_xi" ? "hosted" : a.reference === null ? null : "charge", status: a.status })),
          "(c) the decline, the failed hosted attempt, and the one new pending charge",
        ).toEqual([
          { reference: "charge", status: "failed" },
          { reference: "hosted", status: "failed" },
          { reference: null, status: "pending" },
        ]);
        expect(attemptsI.find((a) => a.reference === "pay_hosted_xi"), "(c) the hosted attempt is untouched").toEqual(hostedBefore);

        // (d) xj: a succeeded hosted attempt on the still-open invoice.
        const j = await worldDb(defer, "t8j", [dueAtE("xj")]);
        await setClock(j, D(0, { h: 1 }));
        const jd = await chargeAndDecline(j, "xj");
        expect(jd.outcome, "(d) setup: the day-0 decline").toBe("past_due");
        await seedHosted(j, "xj", "pay_hosted_xj", D(0, { h: 3 }), "succeeded");
        await setClock(j, D(1));
        expect(await dueR(j), "(d) D(1): renewal_due omits xj").toEqual([]);
        const snapJ = await snapshot(j);
        expect(await beginR(j, "xj"), "(d) D(1): settled").toEqual({ result: "settled" });
        expect(changedTables(snapJ, await snapshot(j)), "(d) nothing is written").toEqual({});
      }),
    ONE_SERVER_MS * 2,
  );

  it(
    "T9: no retry in read_only, cancelled, after day 14 or with no saved card, and nothing is written in any of those cases",
    () =>
      withCleanup(async (defer) => {
        // One template copy, no server. A control clinic (ctl) and the
        // past_due one (pdd) are due for a retry at D(1), so on main, which
        // lists neither, the first listing fails.
        const db = await worldDb(defer, "t9", [
          dueAtE("ctl"),
          dueAtE("pdd"),
          dueAtE("ro"),
          dueAtE("cx"),
          dueAtE("xk", { token: false }),
        ]);
        await setClock(db, D(0, { h: 1 }));
        for (const id of ["ctl", "pdd", "ro", "cx"]) {
          expect((await chargeAndDecline(db, id)).outcome, `setup: ${id} declines at day 0`).toBe("past_due");
        }
        expect(await beginR(db, "xk"), "setup: xk has no card").toMatchObject({ result: "no_card" });
        await founder(db, "ro", `status = 'read_only'`);
        await founder(db, "cx", `status = 'cancelled'`);

        const nothingWritten = async (label: string, clinic: string, want: Record<string, unknown>) => {
          const snap = await snapshot(db);
          expect(await beginR(db, clinic), label).toMatchObject(want);
          expect(changedTables(snap, await snapshot(db)), `${label}: the snapshot is unchanged`).toEqual({});
        };
        for (const n of [1, 3, 7]) {
          await setClock(db, D(n));
          expect(await dueR(db), `D(${n}): the retry is due for the control and the past_due clinic, and for neither read_only, cancelled nor no-card`).toEqual(["ctl", "pdd"]);
          await nothingWritten(`D(${n}): read_only`, "ro", { result: "not_due" });
          await nothingWritten(`D(${n}): cancelled`, "cx", { result: "not_due" });
          await nothingWritten(`D(${n}): no card`, "xk", { result: "no_card" });
        }
        await setClock(db, D(14, { h: 1 }));
        expect(await dueR(db), "D(14,+1h), the job not run: nothing is due").toEqual([]);
        await nothingWritten("D(14,+1h): past_due", "pdd", { result: "already_failed" });
        await nothingWritten("D(14,+1h): the control", "ctl", { result: "already_failed" });
        expect((await subRow(db, "pdd")).status, "pdd is still past_due").toBe("past_due");
      }),
    ONE_SERVER_MS,
  );

  it(
    "T10: with no clock set billing_now() is now(), and a due clinic is charged as before",
    () =>
      withCleanup(async (defer) => {
        // A template copy, no server. On main the first call fails 42883.
        const db = await worldDb(defer, "t10", [active("xl")]);
        const rows = await runTx(db.ownerUrl, {}, [`SELECT (public.billing_now() = now()) AS same`]);
        expect(rows[0].same, "billing_now() = now() in one transaction").toBe(true);
        expect(await dueR(db), "a clinic whose end is in the past is due").toEqual(["xl"]);
        const c = await charged(db, "xl");
        expect({ result: c.result, amount: c.amount_halalas }, "renewal_begin charges it").toEqual({ result: "charge", amount: CLINIC_V2_PRICE * 2 });
      }),
    ONE_SERVER_MS,
  );
});
