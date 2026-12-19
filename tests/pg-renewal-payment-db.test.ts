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
// T13–T19 of #140 (Failed payments: retries, grace and recovery), part
// 140b-0: the database half of paying a renewal invoice on the hosted page,
// written before the implementation, in a separate session, from the approved
// spec (v3.1). PR 140b-0 ships them with no migration, so every one is red on
// main by design, until 140b merges migrations/0026_renewal_payment.sql. The
// four edits E3 to E6 are in pg-staff (M6), pg-subscription-invoices (both SI10
// appWriters lists), pg-migrations (T1, the ledger and the text "twenty-six")
// and pg-clinic-schema (S1, the ledger), each marked "#140 (PR 140b-0)".
//
// What each does on main, where migrations/0026_renewal_payment.sql doesn't
// exist, so neither renewal_pay_begin nor renewal_pay_record does, and
// checkout_begin, checkout_record and checkout_paid are still 0023's:
//  - T13: the 0001–0025 control passes, then reading 0026_renewal_payment.sql
//    gives ENOENT, not "applied" and not P0001.
//  - T14, T15: the first call fails 42883 (no such function).
//  - T16, T17: startPay's first call fails 42883.
//  - T18: checkout_begin answers ready for a read_only clinic whose renewal
//    invoice can be paid, where the spec wants not_allowed (and the comped
//    case, with a pending charge, the same).
//  - T19: renewal_pay_begin fails 42883.
//
// "Admin" is the harness's admin URL (`db.query`, `db.ownerUrl`), a superuser.
// "As mada_app" is `db.url`. The tests import no app code: every call goes
// through SQL. Every test runs in its own copies of one migrated template
// database, holding only the clinics that test names, the plan seed and the
// migration's comped c1. Plans are seeded as admin: individual v1, clinic v1
// (retired) plus clinic v2 (active, public, 2–10 seats), enterprise v1 (active,
// not public). Subscription edits are made as admin with the cause `founder` and
// a reason. Each payable clinic has an active owner, a therapist, a deactivated
// owner, a saved token and a saved card (whose checkout is an earlier, paid
// invoice), 3 seats at an override of 14000 halalas (an invoice of 42000).
// `renewal_*` run as mada_app with no clinic context, as the pass would;
// `renewal_pay_*` and `checkout_begin`/`checkout_record` run in the clinic's
// context, as the owner's request would; `checkout_paid` and
// `checkout_declined` run with none, as the return route would.
//
// The clock. `setClock(db, iso)` replaces public.billing_now() as admin in
// that test's own database copy with a function returning `iso`. It is never
// set after the real now (0022's finished_at >= started_at: renewal_paid and
// renewal_declined stamp finished_at with the real clock). The renewal date is
// E = 2026-02-28T21:00:00Z (Riyadh March 1); D(n, extra) is E + n x 24 h plus
// `extra`; D(31) is billing_period_end(E), the end of the renewal invoice's
// month. Instants carry six fractional digits so a microsecond before a
// boundary can be written exactly. Where the migration reads the real now()
// (checkout_begin's `existing` window, checkout_record's period, the checkout
// row's created_at), the tests seed or check against the real clock.
//
// Fixtures: rp is past_due after a D(0,+1h) decline and a D(1) decline (clock
// D(2)); rr is read_only after the D(7) decline (the founder's flip, clock D(20)).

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

/** One server on a template copy: the first test in a run also pays for the migrating server start. */
const ONE_SERVER_MS = 2 * SERVER_START_MS + 120_000;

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


/* ─── The clock ────────────────────────────────────────────────────────── */

const MIGRATION = "0026_renewal_payment.sql";
const BEFORE_0026 = [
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
  "0025_renewal_retries.sql",
];
const NEW_FUNCTIONS = ["renewal_pay_begin", "renewal_pay_record"];
const REPLACED_FUNCTIONS = ["checkout_begin", "checkout_paid", "checkout_record"];

/** The renewal date, as the spec's E. */
const E_ISO = "2026-02-28T21:00:00Z";
const E_MS = Date.parse(E_ISO);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** `billing_period_end(E)`, the end of the period an invoice for E covers (also D(31)). */
const E_PERIOD_END = "2026-03-31T21:00:00Z";

/** An instant as text with six fractional digits: `ms` since the epoch plus `us` microseconds (may be negative). */
function instant(ms: number, us = 0): string {
  const total = ms * 1000 + us;
  const base = new Date(Math.floor(total / 1000)).toISOString();
  return base.replace("Z", `${String(((total % 1000) + 1000) % 1000).padStart(3, "0")}Z`);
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

/* ─── The fixtures ─────────────────────────────────────────────────────── */

/** Every payable clinic has 3 seats at an override of 14000: an invoice of 42000. */
const SEATS = 3;
const UNIT = 14000;
const TOTAL = UNIT * SEATS;

const ownerOf = (clinic: string) => `own_${clinic}`;
const therapistOf = (clinic: string) => `thr_${clinic}`;
const deadOwnerOf = (clinic: string) => `ded_${clinic}`;
const payUrl = (pay: string) => `https://pay.example.test/h/${pay}`;

/** A clinic due at E: active, clinic v2, 3 seats, an override price, a token. */
const dueAtE = (id: string, extra: Partial<Seed> = {}): Seed => active(id, { seats: SEATS, override: UNIT, end: at(E_ISO), ...extra });

/**
 * A clinic's people and its saved card, as admin: an active owner, a therapist
 * and a deactivated owner, and a card whose checkout is an earlier, paid
 * invoice (the card needs a checkout row to name). The earlier invoice isn't a
 * renewal invoice.
 */
async function peopleAndCard(db: Db, clinic: string): Promise<void> {
  await addStaff(db, ownerOf(clinic), clinic, "owner");
  await addStaff(db, therapistOf(clinic), clinic, "therapist");
  await addStaff(db, deadOwnerOf(clinic), clinic, "owner", true);
  const old = `pay_old_${clinic}`;
  await db.query(`
    DO $$
    DECLARE n integer;
    BEGIN
      INSERT INTO subscription_invoices(clinic_id, period_start, period_end, subtotal_halalas, vat_rate_basis_points, vat_halalas, total_halalas, status)
      VALUES ('${clinic}', '2026-01-28T21:00:00Z', '2026-02-28T21:00:00Z', ${TOTAL}, 0, 0, ${TOTAL}, 'open')
      RETURNING number INTO n;
      INSERT INTO subscription_invoice_lines(invoice_number, clinic_id, line_no, kind, description, quantity, unit_price_halalas, amount_halalas)
      VALUES (n, '${clinic}', 1, 'seats', 'اشتراك مدى الشهري: العيادة', ${SEATS}, ${UNIT}, ${TOTAL});
      INSERT INTO subscription_invoice_attempts(invoice_number, clinic_id, method, reference, amount_halalas, status, started_at, finished_at)
      VALUES (n, '${clinic}', 'card', '${old}', ${TOTAL}, 'succeeded', '2026-01-28T21:00:00Z', '2026-01-28T21:00:01Z');
      UPDATE subscription_invoices SET status = 'paid', paid_at = '2026-01-28T21:00:01Z' WHERE number = n;
      INSERT INTO subscription_checkouts(payment_id, clinic_id, invoice_number, plan_code, plan_version, seats, started_by, redirect_url, created_at)
      VALUES ('${old}', '${clinic}', n, 'clinic', 2, ${SEATS}, '${ownerOf(clinic)}', 'https://pay.example.test/h/${old}', '2026-01-28T21:00:00Z');
      INSERT INTO subscription_cards(clinic_id, payment_id, brand, last4, exp_month, exp_year, saved_at)
      VALUES ('${clinic}', '${old}', 'visa', '1111', 12, 2030, '2026-01-28T21:00:01Z');
    END
    $$`);
}

/** A template copy with the plan seed and these clinics, each with people and a card. */
async function payWorld(defer: Defer, tag: string, seeds: Seed[]): Promise<Db> {
  const db = await worldDb(defer, tag, seeds);
  for (const s of seeds) await peopleAndCard(db, s.id);
  return db;
}

/** `renewal_begin` at the current clock, declined at once: its attempt and what renewal_declined answered. */
async function chargeAndDecline(db: Db, clinic: string): Promise<{ charge: Charge; outcome: string }> {
  const charge = await charged(db, clinic);
  expect(charge.amount_halalas, `${clinic}: the charge is for the invoice total`).toBe(TOTAL);
  const outcome = await declinedR(db, charge.attempt_id, newPayment(), "card_declined");
  return { charge, outcome };
}

/** A decline at `clock`: the first one takes the clinic to past_due. */
async function declineAt(db: Db, clinic: string, clock: string, first: boolean): Promise<void> {
  await setClock(db, clock);
  const r = await chargeAndDecline(db, clinic);
  expect(r.outcome, `${clinic}: the decline at ${clock}`).toBe(first ? "past_due" : "declined");
}

/** rp: past_due after a D(0,+1h) decline and a D(1) decline, the clock at D(2). */
async function makePastDue(db: Db, clinic: string): Promise<void> {
  await declineAt(db, clinic, D(0, { h: 1 }), true);
  await declineAt(db, clinic, D(1), false);
  await setClock(db, D(2));
}

/** rr: read_only (the founder's flip) after declines at D(0,+1h), D(1), D(3) and D(7), the clock at D(20). */
async function makeReadOnly(db: Db, clinic: string): Promise<void> {
  await declineAt(db, clinic, D(0, { h: 1 }), true);
  await declineAt(db, clinic, D(1), false);
  await declineAt(db, clinic, D(3), false);
  await declineAt(db, clinic, D(7), false);
  await founder(db, clinic, `status = 'read_only'`);
  await setClock(db, D(20));
}

/** The renewal row and invoice of a clinic. */
async function renewalOf(db: Db, clinic: string) {
  const r = (
    await db.query(
      `SELECT i.number::int AS number, i.status, i.total_halalas, ${ISO("i.period_start")} AS period_start, ${ISO("i.period_end")} AS period_end,
              (SELECT l.description FROM subscription_invoice_lines l WHERE l.invoice_number = i.number AND l.line_no = 1) AS description,
              (SELECT l.quantity::int FROM subscription_invoice_lines l WHERE l.invoice_number = i.number AND l.line_no = 1) AS quantity
       FROM subscription_renewals r JOIN subscription_invoices i ON i.number = r.invoice_number
       WHERE r.clinic_id = $1`,
      [clinic],
    )
  )[0];
  return r as { number: number; status: string; total_halalas: number; period_start: string; period_end: string; description: string; quantity: number };
}

/** One clinic's attempts on its renewal invoice, oldest first. */
const attemptsOf = (db: Db, clinic: string) =>
  db.query(
    `SELECT a.id::int AS id, a.method, a.reference, a.amount_halalas, a.status, a.failure_code, ${ISO_US("a.started_at")} AS started_at
     FROM subscription_invoice_attempts a JOIN subscription_renewals r ON r.invoice_number = a.invoice_number AND r.clinic_id = a.clinic_id
     WHERE a.clinic_id = $1 ORDER BY a.id`,
    [clinic],
  );

/** A subscription's events, oldest first, with whether each differs only in status and period. */
const eventsOf = (db: Db, clinic: string) =>
  db.query(
    `SELECT cause, old_values->>'status' AS old_status, new_values->>'status' AS new_status,
            ((old_values - 'status' - 'current_period_start' - 'current_period_end') = (new_values - 'status' - 'current_period_start' - 'current_period_end')) AS only_status_and_period,
            ((old_values->>'current_period_start') IS DISTINCT FROM (new_values->>'current_period_start')) AS start_moved,
            ((old_values->>'current_period_end') IS DISTINCT FROM (new_values->>'current_period_end')) AS end_moved
     FROM subscription_events WHERE clinic_id = $1 ORDER BY id`,
    [clinic],
  );

const cardOf = async (db: Db, clinic: string) =>
  (await db.query(`SELECT payment_id, brand, last4, exp_month, exp_year, saved_at::text AS saved_at FROM subscription_cards WHERE clinic_id = $1`, [clinic]))[0];
const tokenOf = async (db: Db, clinic: string) =>
  (await db.query(`SELECT token, saved_at::text AS saved_at FROM subscription_card_tokens WHERE clinic_id = $1`, [clinic]))[0];
const seatEventCount = async (db: Db, clinic: string) =>
  Number((await db.query(`SELECT count(*)::int AS n FROM seat_limit_events WHERE clinic_id = $1`, [clinic]))[0].n);

/**
 * A seeded hosted attempt on `clinic`'s renewal invoice, as admin: a checkout
 * row plus a card attempt with the same reference. `created` is a SQL
 * expression for the checkout's created_at.
 */
async function seedHosted(
  db: Db,
  clinic: string,
  pay: string,
  startedAt: string,
  status: "pending" | "failed" | "succeeded",
  created: string = `'${startedAt}'::timestamptz`,
): Promise<void> {
  const invoice = (await renewalOf(db, clinic)).number;
  await db.query(
    `INSERT INTO subscription_checkouts(payment_id, clinic_id, invoice_number, plan_code, plan_version, seats, started_by, redirect_url, created_at)
     VALUES ($1, $2, $3, 'clinic', 2, ${SEATS}, $4, $5, ${created})`,
    [pay, clinic, invoice, ownerOf(clinic), payUrl(pay)],
  );
  await db.query(
    `INSERT INTO subscription_invoice_attempts(invoice_number, clinic_id, method, reference, amount_halalas, status, failure_code, started_at, finished_at)
     VALUES ($1, $2, 'card', $3, $4, $5, $6, $7::timestamptz, $8::timestamptz)`,
    [invoice, clinic, pay, TOTAL, status, status === "failed" ? "hosted_declined" : null, startedAt, status === "pending" ? null : startedAt],
  );
}

/* ─── Calling the functions ────────────────────────────────────────────── */

/** `renewal_pay_begin` as mada_app in the clinic's context. */
async function payBegin(db: Db, clinic: string, actor: string | null, as: string | null = clinic): Promise<Answer> {
  const rows = await runTx(db.url, { clinic }, [{ sql: `SELECT public.renewal_pay_begin($1, $2) AS r`, params: [as, actor] }]);
  return rows[0].r as Answer;
}

/** `renewal_pay_record` as mada_app in the clinic's context. */
async function payRecord(db: Db, clinic: string, actor: string, invoice: number | null, pay: string | null, url: string | null): Promise<Answer> {
  const rows = await runTx(db.url, { clinic }, [
    { sql: `SELECT public.renewal_pay_record($1, $2, $3, $4, $5) AS r`, params: [clinic, actor, invoice, pay, url] },
  ]);
  return rows[0].r as Answer;
}

/** A call that must change nothing: its answer, with the snapshot checked before and after. */
async function noWrite<T>(db: Db, label: string, run: () => Promise<T>): Promise<T> {
  const snap = await snapshot(db);
  const answer = await run();
  expect(changedTables(snap, await snapshot(db)), `${label}: nothing is written`).toEqual({});
  return answer;
}

type Started = { pay: string; invoice: number; amount: number };

/** The owner's start as the request does it: begin, then record, in one transaction. */
async function startPay(db: Db, clinic: string, pay: string): Promise<Started> {
  const client = new pg.Client({ connectionString: db.url });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.clinic_id', $1, true)`, [clinic]);
    const b = (await client.query(`SELECT public.renewal_pay_begin($1, $2) AS r`, [clinic, ownerOf(clinic)])).rows[0].r as Answer;
    if (b.result !== "ready") throw new Error(`startPay: renewal_pay_begin answered ${JSON.stringify(b)}`);
    const r = (
      await client.query(`SELECT public.renewal_pay_record($1, $2, $3, $4, $5) AS r`, [clinic, ownerOf(clinic), b.invoice_number, pay, payUrl(pay)])
    ).rows[0].r as Answer;
    if (r.result !== "recorded") throw new Error(`startPay: renewal_pay_record answered ${JSON.stringify(r)}`);
    await client.query("COMMIT");
    return { pay, invoice: Number(b.invoice_number), amount: Number(b.amount_halalas) };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

type CardFields = { token?: string; brand?: string; last4?: string; month?: number; year?: number };
const NEW_CARD: Required<CardFields> = { token: "tok_new_card", brand: "mastercard", last4: "4444", month: 6, year: 2031 };

/** `checkout_paid` as mada_app with no clinic context (as the return route has none): its text answer. */
async function paid(db: Db, pay: string, amount: number, c: CardFields = {}): Promise<string> {
  const card = { ...NEW_CARD, ...c };
  return (
    await runTx(db.url, {}, [
      {
        sql: `SELECT public.checkout_paid($1, $2, $3, $4, $5, $6, $7) AS r`,
        params: [pay, amount, card.token, card.brand, card.last4, card.month, card.year],
      },
    ])
  )[0].r as string;
}

/** `checkout_declined` as mada_app with no clinic context. */
async function declined(db: Db, pay: string): Promise<string> {
  return (await runTx(db.url, {}, [{ sql: `SELECT public.checkout_declined($1, $2) AS r`, params: [pay, "card_declined"] }]))[0].r as string;
}

/** `checkout_begin` as mada_app in the clinic's context. */
async function coBegin(db: Db, clinic: string, actor: string, plan = "clinic", seats = SEATS): Promise<Answer> {
  const rows = await runTx(db.url, { clinic }, [
    { sql: `SELECT public.checkout_begin($1, $2, $3, $4) AS r`, params: [clinic, actor, plan, seats] },
  ]);
  return rows[0].r as Answer;
}

/** `checkout_record` as mada_app in the clinic's context. */
async function coRecord(db: Db, clinic: string, actor: string, version: number, pay: string): Promise<Answer> {
  const rows = await runTx(db.url, { clinic }, [
    {
      sql: `SELECT public.checkout_record($1, $2, $3, $4, $5, $6, $7) AS r`,
      params: [clinic, actor, "clinic", version, SEATS, pay, payUrl(pay)],
    },
  ]);
  return rows[0].r as Answer;
}

/** The tables a clinic's renewal payment may change when it is applied. */
const APPLIED_TABLES = [
  "subscription_card_tokens",
  "subscription_cards",
  "subscription_events",
  "subscription_invoice_attempts",
  "subscription_invoices",
  "subscriptions",
];

/** The one attempt, by reference, as a row. */
const attemptByPay = async (db: Db, pay: string) =>
  (await db.query(`SELECT status, failure_code, finished_at IS NOT NULL AS finished FROM subscription_invoice_attempts WHERE method = 'card' AND reference = $1`, [pay]))[0];

/** After a payment that was not applied: only that attempt changed, and it is succeeded. */
async function expectOnlyAttempt(db: Db, snap: Snap, pay: string, label: string): Promise<void> {
  const changes = changedTables(snap, await snapshot(db));
  expect(changedNames(changes), `${label}: only the attempts table changes`).toEqual(["subscription_invoice_attempts"]);
  expect(
    { added: changes.subscription_invoice_attempts.added.length, removed: changes.subscription_invoice_attempts.removed.length },
    `${label}: and only that attempt`,
  ).toEqual({ added: 1, removed: 1 });
  expect((await attemptByPay(db, pay)).status, `${label}: the attempt is succeeded`).toBe("succeeded");
}

/** The founder's SET lists for the statuses a checkout starts from or is refused from. */
const STATUS_SET: Record<string, string> = {
  trialing: `status = 'trialing'`,
  comped: `status = 'comped'`,
  read_only: `status = 'read_only'`,
  cancelled: `status = 'cancelled'`,
  active: `status = 'active', plan_code = 'clinic', plan_version = 2, seats = 3, price_per_seat_override_halalas = NULL,
           current_period_end = current_period_start + interval '1 month'`,
  past_due: `status = 'past_due', plan_code = 'clinic', plan_version = 2, seats = 3, price_per_seat_override_halalas = NULL,
             current_period_end = current_period_start + interval '1 month'`,
};

/* ─── The tests ────────────────────────────────────────────────────────── */

describe("renewal payment (#140, 140b)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "T13: 0026_renewal_payment.sql under a NOSUPERUSER BYPASSRLS owner applies; under an owner without BYPASSRLS it fails P0001 naming the role and leaves 0023's three checkout functions as they were; the two new functions and the three replaced ones have the specified attributes, grants and clean bodies",
    () =>
      withCleanup(async (defer) => {
        // The guard, then the catalog. No server. On main (a) gives ENOENT,
        // not "applied", (c) gives ENOENT, not P0001, and the catalog read
        // finds neither new function.
        const state = async (db: Db) => ({
          created: sorted(
            await db.query(`SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = ANY($1::text[])`, [NEW_FUNCTIONS]),
            (r) => String(r.proname),
          ).map((r) => r.proname),
          bodies: sorted(
            await db.query(`SELECT proname, prosrc FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = ANY($1::text[])`, [REPLACED_FUNCTIONS]),
            (r) => String(r.proname),
          ),
        });

        // (a) A BYPASSRLS owner that isn't a superuser: 0001–0025, then 0026.
        const a = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(a.url, BEFORE_0026), `(a) control: 0001–0025 as ${a.role}`).toEqual(applied(BEFORE_0026));
        const control = await state(a.db);
        expect(control.created, "(a) control: neither new function exists yet").toEqual([]);
        expect(control.bodies.map((r) => r.proname), "(a) control: 0023's three checkout functions").toEqual([...REPLACED_FUNCTIONS]);
        expect(await applyEach(a.url, [MIGRATION]), `(a) ${MIGRATION} as ${a.role}`).toEqual(applied([MIGRATION]));
        const after = await state(a.db);
        expect(after.created, "(a) renewal_pay_begin and renewal_pay_record exist").toEqual([...NEW_FUNCTIONS]);
        expect(
          after.bodies.map((r) => r.prosrc === control.bodies.find((c) => c.proname === r.proname)?.prosrc),
          "(a) the three checkout functions were replaced",
        ).toEqual([false, false, false]);

        // (b) The same files as an owner without BYPASSRLS.
        const b = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(b.url, BEFORE_0026), `(b) control: 0001–0025 as ${b.role}`).toEqual(applied(BEFORE_0026));
        const bBefore = await state(b.db);
        await runOn(testDatabaseUrl(), `ALTER ROLE ${b.role} NOBYPASSRLS`);
        const err = await pgError(() => applyAs(b.url, readMigration(MIGRATION)));
        expect(err, `(c) ${MIGRATION} as ${b.role} without BYPASSRLS`).toMatchObject({
          code: "P0001",
          message: expect.stringContaining(b.role),
        });
        expect(await state(b.db), "(c) nothing is left behind: no new function, and 0023's three bodies as they were").toEqual(bBefore);

        // The catalog, on a template copy (0026 applied by the migrating server start).
        const db = await templateCopy(defer, "t13");
        const names = [...NEW_FUNCTIONS, ...REPLACED_FUNCTIONS];
        const fns = sorted(
          await db.query(
            `SELECT p.proname, p.oid::regprocedure::text AS signature, p.prosecdef, l.lanname AS lang, p.provolatile::text AS volatility, p.proconfig,
                    pg_get_function_result(p.oid) AS result,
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
          "exactly the five functions, one each",
        ).toEqual([...names].sort());
        const byName = Object.fromEntries(fns.map((f) => [f.proname as string, f]));
        expect(
          Object.fromEntries(fns.map((f) => [f.proname as string, f.signature])),
          "the signatures",
        ).toEqual({
          checkout_begin: "checkout_begin(text,text,text,integer)",
          checkout_paid: "checkout_paid(text,integer,text,text,text,integer,integer)",
          checkout_record: "checkout_record(text,text,text,integer,integer,text,text)",
          renewal_pay_begin: "renewal_pay_begin(text,text)",
          renewal_pay_record: "renewal_pay_record(text,text,integer,text,text)",
        });
        const writer = (result: string) => ({
          prosecdef: true,
          lang: "plpgsql",
          volatility: "v",
          result,
          app_may: true,
          public_may: false,
          grantees: ["mada_app"],
          config: ["search_path=public, pg_temp"],
        });
        const attrs = (f: Row) => ({
          prosecdef: f.prosecdef,
          lang: f.lang,
          volatility: f.volatility,
          result: f.result,
          app_may: f.app_may,
          public_may: f.public_may,
          grantees: f.non_owner_grantees,
          config: f.proconfig,
        });
        expect(attrs(byName.renewal_pay_begin), "renewal_pay_begin: definer, plpgsql, VOLATILE, search_path only, mada_app only").toEqual(writer("jsonb"));
        expect(attrs(byName.renewal_pay_record), "renewal_pay_record: the same").toEqual(writer("jsonb"));
        expect(attrs(byName.checkout_begin), "checkout_begin: as 0023 made it").toEqual(writer("jsonb"));
        expect(attrs(byName.checkout_record), "checkout_record: as 0023 made it").toEqual(writer("jsonb"));
        expect(attrs(byName.checkout_paid), "checkout_paid: as 0023 made it").toEqual(writer("text"));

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
      }),
    ONE_SERVER_MS * 2,
  );

  it(
    "T14: renewal_pay_begin refuses a NULL or blank argument and answers forbidden, nothing_due, in_progress, existing and ready as specified, and writes nothing",
    () =>
      withCleanup(async (defer) => {
        // One template copy, no server. On main every call fails 42883.
        const seeds = [
          dueAtE("rp"),
          dueAtE("rr"),
          dueAtE("ac"),
          dueAtE("tr", { status: "trialing" }),
          dueAtE("nr", { status: "past_due" }),
          dueAtE("pd"),
          dueAtE("su"),
          dueAtE("pc"),
          dueAtE("ex"),
          dueAtE("lw"),
        ];
        const db = await payWorld(defer, "t14", seeds);
        await addStaff(db, "own_c1", "c1", "owner");
        await makePastDue(db, "rp");
        await makeReadOnly(db, "rr");
        // ac: still active, with a charge pending (renewal_begin, never answered).
        await setClock(db, D(0, { h: 1 }));
        await charged(db, "ac");
        // pd: the renewal invoice is paid, and the founder sets the clinic back to past_due on the old period.
        await makePastDue(db, "pd");
        await setClock(db, D(3));
        const retry = await charged(db, "pd");
        expect(await paidR(db, retry.attempt_id, "pay_ok_pd", retry.amount_halalas), "setup: pd's retry is paid").toBe("renewed");
        await founder(db, "pd", `status = 'past_due', current_period_start = ${at(E_ISO)} - interval '1 month', current_period_end = ${at(E_ISO)}`);
        // su: past_due with a succeeded hosted attempt on the still-open invoice.
        await makePastDue(db, "su");
        await seedHosted(db, "su", "pay_hosted_su", D(1, { h: 5 }), "succeeded");
        // pc: past_due with a charge pending since D(1).
        await declineAt(db, "pc", D(0, { h: 1 }), true);
        await setClock(db, D(1));
        const pending = await charged(db, "pc");
        // ex and lw: past_due.
        await makePastDue(db, "ex");
        await makePastDue(db, "lw");

        const answer = (clinic: string, actor: string | null, as: string | null = clinic) =>
          noWrite(db, `renewal_pay_begin(${as}, ${actor})`, () => payBegin(db, clinic, actor, as));

        // 22023 for a NULL or blank argument, with nothing written.
        const snap0 = await snapshot(db);
        const errs = {
          "NULL clinic": await pgError(() => payBegin(db, "rp", ownerOf("rp"), null)),
          "blank clinic": await pgError(() => payBegin(db, "rp", ownerOf("rp"), "  ")),
          "NULL actor": await pgError(() => payBegin(db, "rp", null)),
          "blank actor": await pgError(() => payBegin(db, "rp", "")),
        };
        expect(
          Object.fromEntries(Object.entries(errs).map(([k, e]) => [k, e?.code])),
          "NULL and blank arguments",
        ).toEqual({ "NULL clinic": "22023", "blank clinic": "22023", "NULL actor": "22023", "blank actor": "22023" });
        expect(changedTables(snap0, await snapshot(db)), "22023: nothing is written").toEqual({});

        // forbidden: a therapist, a deactivated owner, another clinic's owner, nobody.
        const forbidden = { result: "forbidden" };
        expect(await answer("rp", therapistOf("rp")), "the therapist").toEqual(forbidden);
        expect(await answer("rp", deadOwnerOf("rp")), "a deactivated owner").toEqual(forbidden);
        expect(await answer("rp", "own_c1"), "c1's owner on rp").toEqual(forbidden);
        expect(await answer("rp", "nobody"), "an account that doesn't exist").toEqual(forbidden);

        // nothing_due.
        const nothing = { result: "nothing_due" };
        await setClock(db, D(0, { h: 1 }));
        expect(await answer("ac", ownerOf("ac")), "active, with a pending charge on its renewal invoice").toEqual(nothing);
        expect(await answer("tr", ownerOf("tr")), "trialing").toEqual(nothing);
        await setClock(db, D(2));
        expect(await answer("nr", ownerOf("nr")), "past_due with no renewal").toEqual(nothing);
        expect(await answer("pd", ownerOf("pd")), "past_due, the renewal invoice already paid").toEqual(nothing);
        expect(await answer("su", ownerOf("su")), "past_due, a succeeded attempt on the open invoice").toEqual(nothing);
        await setClock(db, D(31));
        expect(await answer("rp", ownerOf("rp")), "rp at D(31): the invoice's month has ended").toEqual(nothing);

        // ready: the invoice number, the total and the first line's description.
        const rp = await renewalOf(db, "rp");
        const rr = await renewalOf(db, "rr");
        expect(rp.status, "setup: rp's renewal invoice is open").toBe("open");
        expect(rp.period_end, "setup: the invoice's month ends at billing_period_end(E)").toBe(E_PERIOD_END);
        await setClock(db, D(2));
        expect(await answer("rp", ownerOf("rp")), "rp: ready").toEqual({
          result: "ready",
          invoice_number: rp.number,
          amount_halalas: TOTAL,
          description: rp.description,
        });
        expect(rp.total_halalas, "rp's invoice total").toBe(TOTAL);
        await setClock(db, D(20));
        expect(await answer("rr", ownerOf("rr")), "rr (read_only): ready").toEqual({
          result: "ready",
          invoice_number: rr.number,
          amount_halalas: TOTAL,
          description: rr.description,
        });
        await setClock(db, before(31));
        expect(await answer("rp", ownerOf("rp")), "rp at D(31) - 1 µs: still ready").toMatchObject({ result: "ready", invoice_number: rp.number });

        // in_progress: a pending charge, even once the month has ended.
        await setClock(db, D(2));
        expect(await answer("pc", ownerOf("pc")), "a pending charge").toEqual({ result: "in_progress", invoice_number: (await renewalOf(db, "pc")).number });
        expect(pending.result, "setup: pc's charge is pending").toBe("charge");
        await setClock(db, D(31));
        expect(await answer("pc", ownerOf("pc")), "the same pending charge at D(31)").toEqual({ result: "in_progress", invoice_number: (await renewalOf(db, "pc")).number });

        // existing, then ready again 15 minutes after the hosted attempt started.
        const T0 = D(2);
        await setClock(db, T0);
        const ex = await startPay(db, "ex", "pay_h_ex");
        const exInvoice = (await renewalOf(db, "ex")).number;
        const existing = { result: "existing", invoice_number: exInvoice, amount_halalas: TOTAL, payment_id: "pay_h_ex", redirect_url: payUrl("pay_h_ex") };
        expect(ex.invoice, "setup: ex's hosted payment is on its renewal invoice").toBe(exInvoice);
        await setClock(db, D(2, { min: 14 }));
        expect(await answer("ex", ownerOf("ex")), "T0 + 14 min: existing").toEqual(existing);
        await setClock(db, D(2, { min: 15, us: -1 }));
        expect(await answer("ex", ownerOf("ex")), "T0 + 15 min - 1 µs: existing").toEqual(existing);
        await setClock(db, D(2, { min: 15 }));
        expect(await answer("ex", ownerOf("ex")), "T0 + 15 min: ready").toMatchObject({ result: "ready", invoice_number: exInvoice });

        // The latest pending hosted attempt wins: started_at DESC, then payment_id DESC.
        const lw = (await renewalOf(db, "lw")).number;
        await seedHosted(db, "lw", "pay_h_0", D(2, { min: -3 }), "pending");
        await seedHosted(db, "lw", "pay_h_a", D(2, { min: -1 }), "pending");
        await seedHosted(db, "lw", "pay_h_b", D(2, { min: -1 }), "pending");
        await setClock(db, D(2));
        expect(await answer("lw", ownerOf("lw")), "the latest, ties by payment id").toEqual({
          result: "existing",
          invoice_number: lw,
          amount_halalas: TOTAL,
          payment_id: "pay_h_b",
          redirect_url: payUrl("pay_h_b"),
        });
      }),
    ONE_SERVER_MS * 3,
  );

  it(
    "T15: renewal_pay_record writes exactly one pending card attempt and one checkout row for the renewal invoice, and answers changed, in_progress, forbidden and 22023 without writing",
    () =>
      withCleanup(async (defer) => {
        // One template copy, no server. On main every call fails 42883.
        // ra sits on the retired clinic v1 and its seats are edited after the
        // invoice, so the plan pair and the seats can't come from the latest
        // plan or the subscription.
        const db = await payWorld(defer, "t15", [dueAtE("ra", { plan: "v1" }), dueAtE("rb"), dueAtE("pc")]);
        await makePastDue(db, "ra");
        await makePastDue(db, "rb");
        await declineAt(db, "pc", D(0, { h: 1 }), true);
        await setClock(db, D(1));
        await charged(db, "pc");
        await setClock(db, D(2));
        await founder(db, "ra", `seats = 4`);
        const ra = await renewalOf(db, "ra");
        expect((await subRow(db, "ra")).seats, "setup: the subscription now has 4 seats").toBe(4);
        expect(ra.quantity, "setup: the invoice's line 1 quantity").toBe(SEATS);

        // The write: begin and record in one transaction.
        const snap = await snapshot(db);
        const started = await startPay(db, "ra", "pay_h1");
        expect(started, "begin said ready with the invoice").toEqual({ pay: "pay_h1", invoice: ra.number, amount: TOTAL });
        const changes = changedTables(snap, await snapshot(db));
        expect(changedNames(changes), "exactly the attempts and the checkouts change").toEqual(["subscription_checkouts", "subscription_invoice_attempts"]);
        expect(
          Object.fromEntries(Object.entries(changes).map(([t, c]) => [t, { added: c.added.length, removed: c.removed.length }])),
          "one row added to each, none removed",
        ).toEqual({ subscription_checkouts: { added: 1, removed: 0 }, subscription_invoice_attempts: { added: 1, removed: 0 } });
        expect(
          (await db.query(`SELECT invoice_number::int AS invoice_number, clinic_id, method, reference, amount_halalas, status, failure_code, finished_at IS NULL AS open, ${ISO_US("started_at")} AS started_at
                           FROM subscription_invoice_attempts WHERE reference = 'pay_h1'`)),
          "the attempt: card, pay_h1, the invoice total, pending, started at the clock",
        ).toEqual([
          { invoice_number: ra.number, clinic_id: "ra", method: "card", reference: "pay_h1", amount_halalas: TOTAL, status: "pending", failure_code: null, open: true, started_at: D(2) },
        ]);
        expect(
          await db.query(`SELECT payment_id, clinic_id, invoice_number::int AS invoice_number, plan_code, plan_version, seats, started_by, redirect_url,
                                 (created_at > now() - interval '1 minute' AND created_at <= now()) AS created_at_real_now
                          FROM subscription_checkouts WHERE payment_id = 'pay_h1'`),
          "the checkout row: the renewal invoice, the subscription's plan pair, line 1's seats, the owner, the redirect, created at the real now",
        ).toEqual([
          {
            payment_id: "pay_h1",
            clinic_id: "ra",
            invoice_number: ra.number,
            plan_code: "clinic",
            plan_version: 1,
            seats: SEATS,
            started_by: ownerOf("ra"),
            redirect_url: payUrl("pay_h1"),
            created_at_real_now: true,
          },
        ]);

        // changed: another invoice number.
        const rb = await renewalOf(db, "rb");
        expect(
          await noWrite(db, "a wrong invoice number", () => payRecord(db, "rb", ownerOf("rb"), rb.number + 1, "pay_h2", payUrl("pay_h2"))),
          "a different invoice number",
        ).toEqual({ result: "changed" });

        // Whatever begin answers other than ready is returned as it is.
        const pc = await renewalOf(db, "pc");
        expect(
          await noWrite(db, "record alone with a pending charge", () => payRecord(db, "pc", ownerOf("pc"), pc.number, "pay_h3", payUrl("pay_h3"))),
          "a pending charge",
        ).toEqual({ result: "in_progress", invoice_number: pc.number });
        expect(
          await noWrite(db, "record by a therapist", () => payRecord(db, "rb", therapistOf("rb"), rb.number, "pay_h4", payUrl("pay_h4"))),
          "a therapist",
        ).toEqual({ result: "forbidden" });

        // 22023: an ftp redirect, and a NULL or blank argument.
        const snap2 = await snapshot(db);
        const codes: Record<string, string | undefined> = {
          "an ftp:// redirect": (await pgError(() => payRecord(db, "rb", ownerOf("rb"), rb.number, "pay_h5", "ftp://pay.example.test/h/pay_h5")))?.code,
          "a redirect with no scheme": (await pgError(() => payRecord(db, "rb", ownerOf("rb"), rb.number, "pay_h5", "pay.example.test/h/pay_h5")))?.code,
          "NULL redirect": (await pgError(() => payRecord(db, "rb", ownerOf("rb"), rb.number, "pay_h5", null)))?.code,
          "NULL invoice number": (await pgError(() => payRecord(db, "rb", ownerOf("rb"), null, "pay_h5", payUrl("pay_h5"))))?.code,
          "NULL payment id": (await pgError(() => payRecord(db, "rb", ownerOf("rb"), rb.number, null, payUrl("pay_h5"))))?.code,
          "blank payment id": (await pgError(() => payRecord(db, "rb", ownerOf("rb"), rb.number, "  ", payUrl("pay_h5"))))?.code,
        };
        expect(codes, "the refused arguments").toEqual({
          "an ftp:// redirect": "22023",
          "a redirect with no scheme": "22023",
          "NULL redirect": "22023",
          "NULL invoice number": "22023",
          "NULL payment id": "22023",
          "blank payment id": "22023",
        });
        expect(changedTables(snap2, await snapshot(db)), "22023: nothing is written").toEqual({});
        // Control: an http:// redirect is accepted.
        expect(await payRecord(db, "rb", ownerOf("rb"), rb.number, "pay_h6", "http://pay.example.test/h/pay_h6"), "control: http").toEqual({
          result: "recorded",
          invoice_number: rb.number,
        });
      }),
    ONE_SERVER_MS * 2,
  );

  it(
    "T16: paying a renewal invoice on the hosted page applies it from past_due, read_only and a retired plan version: the period is the invoice's own, from E, the card and token are replaced, and nothing else about the plan changes; a repeat changes nothing; a declined payment changes only its attempt and the schedule goes on",
    () =>
      withCleanup(async (defer) => {
        // One template copy per case, no server. On main checkout_paid answers
        // not_applied for a renewal invoice, and renewal_pay_* fail 42883.
        const applies = async (tag: string, clinic: string, plan: "v1" | "v2", prepare: (db: Db) => Promise<void>, fromStatus: string, clock: string) => {
          const db = await payWorld(defer, tag, [dueAtE(clinic, { plan })]);
          await prepare(db);
          expect((await subRow(db, clinic)).status, `${clinic}: the status before paying`).toBe(fromStatus);
          const pay = `pay_h_${clinic}`;
          const s = await startPay(db, clinic, pay);
          const sub0 = await subRow(db, clinic);
          const card0 = await cardOf(db, clinic);
          const token0 = await tokenOf(db, clinic);
          const events0 = (await eventsOf(db, clinic)).length;
          const seatEvents0 = await seatEventCount(db, clinic);
          await setClock(db, clock);
          const snap = await snapshot(db);
          expect(await paid(db, pay, s.amount), `${clinic}: checkout_paid`).toBe("activated");

          const changes = changedTables(snap, await snapshot(db));
          expect(changedNames(changes), `${clinic}: only the tables a renewal touches change`).toEqual(APPLIED_TABLES);
          const attempt = await attemptByPay(db, pay);
          expect({ status: attempt.status, finished: attempt.finished }, `${clinic}: the attempt succeeded`).toEqual({ status: "succeeded", finished: true });
          expect((await renewalOf(db, clinic)).status, `${clinic}: the invoice is paid`).toBe("paid");
          expect(await subRow(db, clinic), `${clinic}: active, the period [E, billing_period_end(E)] (not the clock), the plan, version, seats, override and reason as they were`).toEqual({
            ...sub0,
            status: "active",
            current_period_start: E_ISO,
            current_period_end: E_PERIOD_END,
          });
          const card = await cardOf(db, clinic);
          expect(
            { payment_id: card.payment_id, brand: card.brand, last4: card.last4, exp_month: card.exp_month, exp_year: card.exp_year, newer: card.saved_at !== card0.saved_at },
            `${clinic}: the card row is the hosted payment's`,
          ).toEqual({ payment_id: pay, brand: NEW_CARD.brand, last4: NEW_CARD.last4, exp_month: NEW_CARD.month, exp_year: NEW_CARD.year, newer: true });
          expect(await tokenOf(db, clinic), `${clinic}: the token row has the new token`).toMatchObject({ token: NEW_CARD.token });
          expect(token0.token, `${clinic}: and it replaced another`).not.toBe(NEW_CARD.token);
          const events = (await eventsOf(db, clinic)).slice(events0);
          expect(events, `${clinic}: one new event, payment, differing only in status and the period columns`).toEqual([
            { cause: "payment", old_status: fromStatus, new_status: "active", only_status_and_period: true, start_moved: true, end_moved: true },
          ]);
          expect(await seatEventCount(db, clinic), `${clinic}: no seat_limit_events row`).toBe(seatEvents0);

          // A repeat changes nothing.
          const snap2 = await snapshot(db);
          expect(await paid(db, pay, s.amount), `${clinic}: a repeat`).toBe("already_activated");
          expect(changedTables(snap2, await snapshot(db)), `${clinic}: a repeat changes nothing`).toEqual({});
        };
        await applies("t16p", "rp", "v2", (db) => makePastDue(db, "rp"), "past_due", D(2));
        await applies("t16r", "rr", "v2", (db) => makeReadOnly(db, "rr"), "read_only", D(20));
        await applies("t16v", "rv", "v1", (db) => makePastDue(db, "rv"), "past_due", D(2));

        // A declined payment changes only its attempt, keeps the card and token, and the retry schedule goes on.
        const db = await payWorld(defer, "t16d", [dueAtE("rp")]);
        await makePastDue(db, "rp");
        const s = await startPay(db, "rp", "pay_h_dec");
        const card0 = await cardOf(db, "rp");
        const token0 = await tokenOf(db, "rp");
        const snap = await snapshot(db);
        expect(await declined(db, s.pay), "checkout_declined").toBe("declined");
        const changes = changedTables(snap, await snapshot(db));
        expect(changedNames(changes), "only the attempts table changes").toEqual(["subscription_invoice_attempts"]);
        expect({ added: changes.subscription_invoice_attempts.added.length, removed: changes.subscription_invoice_attempts.removed.length }, "and only that attempt").toEqual({ added: 1, removed: 1 });
        expect((await attemptByPay(db, s.pay)).status, "the attempt failed").toBe("failed");
        expect(await cardOf(db, "rp"), "the card is unchanged").toEqual(card0);
        expect(await tokenOf(db, "rp"), "the token is unchanged").toEqual(token0);
        await setClock(db, D(3));
        expect(await dueR(db), "D(3): the retry schedule goes on, renewal_due lists rp").toEqual(["rp"]);
      }),
    ONE_SERVER_MS * 4,
  );

  it(
    "T17: a payment that can't be applied (invoice paid first, the month over, the clinic cancelled, the period moved, the invoice paid and the period put back) changes only its attempt and keeps the card and token; the boundary is exact; a repeat and a wrong amount change nothing",
    () =>
      withCleanup(async (defer) => {
        // One template copy per case, no server. On main startPay's first call
        // fails 42883. Cases (a) to (e): the invoice paid first, the month's
        // edge, a cancelled clinic, (d) the founder moved the period under an
        // open invoice, (e) the invoice paid and the founder put the clinic
        // back on E.
        const fixture = async (tag: string) => {
          const db = await payWorld(defer, tag, [dueAtE("rp")]);
          await makePastDue(db, "rp");
          const s = await startPay(db, "rp", "pay_h_rp");
          return { db, s };
        };

        // (a) The invoice paid by a retry first, then a wrong amount, a repeat.
        {
          const { db, s } = await fixture("t17a");
          const mismatch = await noWrite(db, "a wrong amount", () => paid(db, s.pay, s.amount + 1));
          expect(mismatch, "(a) amount + 1").toBe("amount_mismatch");
          await setClock(db, D(3));
          const retry = await charged(db, "rp");
          expect(await paidR(db, retry.attempt_id, "pay_ok_retry", retry.amount_halalas), "(a) setup: the retry pays the invoice").toBe("renewed");
          const snap = await snapshot(db);
          expect(await paid(db, s.pay, s.amount), "(a) the hosted payment after the retry").toBe("not_applied");
          await expectOnlyAttempt(db, snap, s.pay, "(a) invoice paid first");
          const sub = await subRow(db, "rp");
          expect({ status: sub.status, start: sub.current_period_start, end: sub.current_period_end }, "(a) the retry's period stands").toEqual({
            status: "active",
            start: E_ISO,
            end: E_PERIOD_END,
          });
          const snap2 = await snapshot(db);
          expect(await paid(db, s.pay, s.amount), "(a) a repeat after not_applied").toBe("already_activated");
          expect(changedTables(snap2, await snapshot(db)), "(a) the repeat changes nothing").toEqual({});
        }

        // (b) The month's edge: a microsecond before it, the payment applies; at it, it doesn't.
        {
          const { db, s } = await fixture("t17b1");
          await setClock(db, before(31));
          expect(await paid(db, s.pay, s.amount), "(b) D(31) - 1 µs: the control applies").toBe("activated");
          expect(await subRow(db, "rp"), "(b) D(31) - 1 µs: the period is E to billing_period_end(E)").toMatchObject({
            status: "active",
            current_period_start: E_ISO,
            current_period_end: E_PERIOD_END,
          });
        }
        {
          const { db, s } = await fixture("t17b2");
          await setClock(db, D(31));
          const snap = await snapshot(db);
          expect(await paid(db, s.pay, s.amount), "(b) D(31): not applied").toBe("not_applied");
          await expectOnlyAttempt(db, snap, s.pay, "(b) D(31)");
        }
        {
          const { db, s } = await fixture("t17b3");
          await setClock(db, D(32));
          const snap = await snapshot(db);
          expect(await paid(db, s.pay, s.amount), "(b) D(32): not applied").toBe("not_applied");
          await expectOnlyAttempt(db, snap, s.pay, "(b) D(32)");
        }

        // (c) A cancelled clinic.
        {
          const { db, s } = await fixture("t17c");
          await founder(db, "rp", `status = 'cancelled'`);
          await setClock(db, D(3));
          const snap = await snapshot(db);
          expect(await paid(db, s.pay, s.amount), "(c) cancelled").toBe("not_applied");
          await expectOnlyAttempt(db, snap, s.pay, "(c) cancelled");
          expect((await subRow(db, "rp")).status, "(c) the clinic stays cancelled").toBe("cancelled");
        }

        // (d) The invoice is open, but the founder moved the period: the payment doesn't apply.
        {
          const { db, s } = await fixture("t17d");
          await setClock(db, D(3));
          await founder(db, "rp", `current_period_start = ${at("2026-03-14T21:00:00Z")}, current_period_end = ${at("2026-04-14T21:00:00Z")}`);
          const snap = await snapshot(db);
          expect(await paid(db, s.pay, s.amount), "(d) period moved").toBe("not_applied");
          await expectOnlyAttempt(db, snap, s.pay, "(d) period moved");
          expect(await subRow(db, "rp"), "(d) the founder's period stands").toMatchObject({
            status: "past_due",
            current_period_start: "2026-03-14T21:00:00Z",
            current_period_end: "2026-04-14T21:00:00Z",
          });
        }

        // (e) The invoice is paid and the founder put the clinic back on E: the hosted payment doesn't apply.
        {
          const { db, s } = await fixture("t17e");
          await setClock(db, D(3));
          const retry = await charged(db, "rp");
          expect(await paidR(db, retry.attempt_id, "pay_ok_retry", retry.amount_halalas), "(e) setup").toBe("renewed");
          await founder(db, "rp", `status = 'past_due', current_period_start = ${at(E_ISO)} - interval '1 month', current_period_end = ${at(E_ISO)}`);
          const snap = await snapshot(db);
          expect(await paid(db, s.pay, s.amount), "(e) invoice already paid").toBe("not_applied");
          await expectOnlyAttempt(db, snap, s.pay, "(e) invoice already paid");
        }
      }),
    ONE_SERVER_MS * 4,
  );

  it(
    "T18: a read_only clinic with a payable renewal invoice, or any open renewal invoice with a pending charge, can't start a checkout; once the invoice's month has ended, or for a comped or trialing clinic with no pending charge, it can, and the checkout voids the old invoice and never reuses a hosted payment on it",
    () =>
      withCleanup(async (defer) => {
        // One template copy per case, no server. On main checkout_begin
        // answers ready with a payable renewal invoice.
        const noWriteBegin = (db: Db, label: string, clinic: string) => noWrite(db, label, () => coBegin(db, clinic, ownerOf(clinic)));

        // (1) rr: read_only with a payable invoice.
        const a = await payWorld(defer, "t18a", [dueAtE("rr")]);
        await makeReadOnly(a, "rr");
        expect(await noWriteBegin(a, "rr: checkout_begin", "rr"), "(1) rr, payable").toEqual({ result: "not_allowed" });

        // (2) rq: a charge left pending at D(3), then read_only.
        const q = await payWorld(defer, "t18q", [dueAtE("rq")]);
        await makePastDue(q, "rq");
        await setClock(q, D(3));
        const pending = await charged(q, "rq");
        expect(pending.result, "setup: the pending charge").toBe("charge");
        await founder(q, "rq", `status = 'read_only'`);
        expect(await noWriteBegin(q, "rq at D(3)", "rq"), "(2) rq at D(3)").toEqual({ result: "not_allowed" });
        await setClock(q, D(31));
        expect(await noWriteBegin(q, "rq at D(31)", "rq"), "(2) rq at D(31): the month is over, the pending charge still refuses").toEqual({ result: "not_allowed" });
        expect(await noWrite(q, "rq: renewal_pay_begin at D(31)", () => payBegin(q, "rq", ownerOf("rq"))), "(2) rq at D(31): pay says in progress").toEqual({
          result: "in_progress",
          invoice_number: (await renewalOf(q, "rq")).number,
        });
        await founder(q, "rq", `status = 'comped'`);
        expect(await noWriteBegin(q, "comped rq at D(31)", "rq"), "(2) a comped clinic with the same pending charge").toEqual({ result: "not_allowed" });

        // (2b) rq answered: the charge succeeded after read_only and is not applied.
        const q2 = await payWorld(defer, "t18q2", [dueAtE("rq")]);
        await makePastDue(q2, "rq");
        await setClock(q2, D(3));
        const pending2 = await charged(q2, "rq");
        await founder(q2, "rq", `status = 'read_only'`);
        expect(await paidR(q2, pending2.attempt_id, "pay_ok", pending2.amount_halalas), "(2b) setup: the late charge").toBe("not_applied");
        expect(
          { invoice: (await renewalOf(q2, "rq")).status, attempt: (await attemptsOf(q2, "rq")).at(-1)?.status, sub: (await subRow(q2, "rq")).status },
          "(2b) setup: invoice open, attempt succeeded, clinic read_only",
        ).toEqual({ invoice: "open", attempt: "succeeded", sub: "read_only" });
        expect(await noWriteBegin(q2, "rq answered, D(3)", "rq"), "(2b) checkout_begin: clause (a) ignores a succeeded attempt").toEqual({ result: "not_allowed" });
        expect(await noWrite(q2, "rq answered: renewal_pay_begin", () => payBegin(q2, "rq", ownerOf("rq"))), "(2b) renewal_pay_begin").toEqual({ result: "nothing_due" });

        // (3) A comped clinic with a payable renewal invoice may check out, and that voids the renewal invoice.
        const c = await payWorld(defer, "t18c", [dueAtE("rp")]);
        await makePastDue(c, "rp");
        await founder(c, "rp", `status = 'comped'`);
        const rpInvoice = (await renewalOf(c, "rp")).number;
        expect(await noWriteBegin(c, "comped rp", "rp"), "(3) comped, payable: ready").toMatchObject({
          result: "ready",
          plan_version: 2,
          amount_halalas: CLINIC_V2_PRICE * SEATS,
        });
        expect(await coRecord(c, "rp", ownerOf("rp"), 2, "pay_new_c"), "(3) checkout_record").toMatchObject({ result: "recorded" });
        expect(
          (await c.query(`SELECT status, void_reason FROM subscription_invoices WHERE number = $1`, [rpInvoice]))[0],
          "(3) the renewal invoice is void, superseded",
        ).toEqual({ status: "void", void_reason: "superseded by a new checkout" });

        // (4) rs: read_only once the month is over: ready, and the checkout voids the stale invoice and starts its own period.
        const s = await payWorld(defer, "t18s", [dueAtE("rs")]);
        await makeReadOnly(s, "rs");
        await setClock(s, D(31));
        const rsInvoice = (await renewalOf(s, "rs")).number;
        expect(await noWriteBegin(s, "rs at D(31)", "rs"), "(4) rs at D(31): ready").toMatchObject({
          result: "ready",
          plan_version: 2,
          amount_halalas: CLINIC_V2_PRICE * SEATS,
        });
        const rec = await coRecord(s, "rs", ownerOf("rs"), 2, "pay_new_s");
        expect(rec, "(4) checkout_record").toMatchObject({ result: "recorded" });
        expect(
          (await s.query(`SELECT status, void_reason FROM subscription_invoices WHERE number = $1`, [rsInvoice]))[0],
          "(4) the stale renewal invoice is void, superseded",
        ).toEqual({ status: "void", void_reason: "superseded by a new checkout" });
        expect((await s.query(`SELECT status FROM subscription_invoices WHERE number = $1`, [Number(rec.invoice_number)]))[0], "(4) the new invoice is open").toEqual({
          status: "open",
        });
        expect(await paid(s, "pay_new_s", CLINIC_V2_PRICE * SEATS), "(4) checkout_paid").toBe("activated");
        expect(
          (
            await s.query(
              `SELECT status, (current_period_end = public.billing_period_end(current_period_start)) AS end_ok,
                      (current_period_start > now() - interval '5 minutes' AND current_period_start <= now()) AS starts_now
               FROM subscriptions WHERE clinic_id = 'rs'`,
            )
          )[0],
          "(4) active, the period [now, billing_period_end(now)]",
        ).toEqual({ status: "active", end_ok: true, starts_now: true });

        // (5) A seeded hosted checkout on rs's stale invoice, created a minute ago by the real clock, is not offered as existing.
        const x = await payWorld(defer, "t18x", [dueAtE("rs")]);
        await makeReadOnly(x, "rs");
        await setClock(x, D(31));
        await seedHosted(x, "rs", "pay_seed_rs", D(31, { min: -1 }), "pending", `now() - interval '1 minute'`);
        expect(await noWriteBegin(x, "rs with a seeded hosted checkout", "rs"), "(5) a hosted checkout on a renewal invoice is never existing").toMatchObject({
          result: "ready",
          plan_version: 2,
          amount_halalas: CLINIC_V2_PRICE * SEATS,
        });

        // (6) Control, as #138's T4: with no renewal invoice, trialing, comped and read_only are ready, active and past_due are not.
        const ctl = await worldDb(defer, "t18ctl", []);
        await addStaff(ctl, "own_c1", "c1", "owner");
        const ready = { result: "ready", plan_version: 2, amount_halalas: CLINIC_V2_PRICE * SEATS, description: `اشتراك مدى الشهري: ${CLINIC_NAME_AR}` };
        const got: Record<string, unknown> = {};
        for (const status of ["trialing", "comped", "read_only", "active", "past_due"]) {
          await founder(ctl, "c1", STATUS_SET[status]);
          got[status] = await noWrite(ctl, `c1 ${status}`, () => coBegin(ctl, "c1", "own_c1"));
        }
        expect(got, "(6) with no renewal invoice").toEqual({
          trialing: ready,
          comped: ready,
          read_only: ready,
          active: { result: "not_allowed" },
          past_due: { result: "not_allowed" },
        });
      }),
    ONE_SERVER_MS * 8,
  );

  it(
    "T19: a pay start holds the subscription lock, so a retry that races it waits and then finds the hosted payment; two pay starts make one checkout row and the second gets existing",
    () =>
      withCleanup(async (defer) => {
        // One template copy per case, no server. On main renewal_pay_begin fails 42883.

        // (1) A holds a pay start; B's renewal_begin (D(3), a retry is due) waits, then answers already_failed.
        const db = await payWorld(defer, "t19a", [dueAtE("la")]);
        await makePastDue(db, "la");
        await setClock(db, D(3));
        const invoice = (await renewalOf(db, "la")).number;
        const a = await clientOn(db.url, defer);
        const b = await clientOn(db.url, defer);
        await a.query("BEGIN");
        await a.query(`SELECT set_config('app.clinic_id', 'la', true)`);
        const beginA = (await a.query(`SELECT public.renewal_pay_begin($1, $2) AS r`, ["la", ownerOf("la")])).rows[0].r as Answer;
        expect(beginA.result, "A: ready").toBe("ready");
        const recordA = (await a.query(`SELECT public.renewal_pay_record($1, $2, $3, $4, $5) AS r`, ["la", ownerOf("la"), invoice, "pay_la_1", payUrl("pay_la_1")])).rows[0].r as Answer;
        expect(recordA.result, "A: recorded").toBe("recorded");
        const pidB = await backendPid(b);
        const pendingB = startOn(b, `SELECT public.renewal_begin($1::text) AS r`, ["la"]);
        expect(await lockWait(db, pidB), "B waits on A's lock").toMatchObject({ wait_event_type: "Lock" });
        await a.query("COMMIT");
        const answerB = await pendingB;
        expect("rows" in answerB ? answerB.rows[0].r : answerB, "B after A commits: already_failed").toEqual({ result: "already_failed" });
        expect(
          (await attemptsOf(db, "la")).map((x) => ({ reference: x.reference === null ? null : x.reference === "pay_la_1" ? "pay_la_1" : "charge", status: x.status })),
          "no new charge attempt: the two declines and A's hosted attempt",
        ).toEqual([
          { reference: "charge", status: "failed" },
          { reference: "charge", status: "failed" },
          { reference: "pay_la_1", status: "pending" },
        ]);

        // (2) Two pay starts: the second waits, then gets A's hosted payment.
        const two = await payWorld(defer, "t19b", [dueAtE("lb")]);
        await makePastDue(two, "lb");
        const invoiceB = (await renewalOf(two, "lb")).number;
        const c = await clientOn(two.url, defer);
        const d = await clientOn(two.url, defer);
        await c.query("BEGIN");
        await c.query(`SELECT set_config('app.clinic_id', 'lb', true)`);
        const recordC = (await c.query(`SELECT public.renewal_pay_record($1, $2, $3, $4, $5) AS r`, ["lb", ownerOf("lb"), invoiceB, "pay_lb_1", payUrl("pay_lb_1")])).rows[0].r as Answer;
        expect(recordC.result, "C: recorded").toBe("recorded");
        const pidD = await backendPid(d);
        const pendingD = startOn(d, `SELECT public.renewal_pay_record($1, $2, $3, $4, $5) AS r`, ["lb", ownerOf("lb"), invoiceB, "pay_lb_2", payUrl("pay_lb_2")]);
        expect(await lockWait(two, pidD), "D waits on C's lock").toMatchObject({ wait_event_type: "Lock" });
        await c.query("COMMIT");
        const answerD = await pendingD;
        expect("rows" in answerD ? answerD.rows[0].r : answerD, "D after C commits: existing, C's payment").toEqual({
          result: "existing",
          invoice_number: invoiceB,
          amount_halalas: TOTAL,
          payment_id: "pay_lb_1",
          redirect_url: payUrl("pay_lb_1"),
        });
        expect(
          (await two.query(`SELECT payment_id FROM subscription_checkouts WHERE invoice_number = $1`, [invoiceB])).map((r) => r.payment_id),
          "one checkout row on the renewal invoice",
        ).toEqual(["pay_lb_1"]);
      }),
    ONE_SERVER_MS * 3,
  );
});
