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
// T1–T11 of #139 (Renewals and webhooks), part 139a-0: the database half,
// written before the implementation, in a separate session, from the approved
// spec (v3). PR 139a-0 ships them with no migration, so every one is red on
// main by design, until 139a merges 0024_renewals.sql. The five edits E1–E5
// are in pg-staff (M6), pg-subscriptions (SB6), pg-subscription-invoices
// (SI10, both appWriters lists), pg-migrations (T1) and pg-clinic-schema (S1),
// each marked "#139 (PR 139a-0)". R4 (pg-rls), SL4 (pg-seats), SB3
// (pg-subscriptions) and AE3 (pg-audit-events) are not edited and must stay
// green.
//
// What each does on main, where migrations/0024_renewals.sql doesn't exist,
// and so neither table and none of the eight functions does:
//  - T1: the 0001–0023 control passes, then reading
//    migrations/0024_renewals.sql gives ENOENT, not "applied" and not P0001.
//  - T2, T3, T4, T5, T6, T7, T8, T9, T10, T11: the first catalog read is
//    empty, or the first call fails 42883 (no such function) or 42P01 (no such
//    table).
//
// "Admin" is the harness's admin URL (`db.query`, `db.ownerUrl`), a
// superuser. "As mada_app" is `db.url`. The tests import no app code (T8 also
// imports the subscription job script, the way pg-subscription-job.test.ts
// does): every other call goes through SQL. Every test runs in its own copy of
// one migrated template database, holding only the clinics that test names,
// the plan seed and the migration's comped c1 (never due), so an "exactly"
// list is true for those clinics alone. Plans are seeded as admin: individual
// v1, clinic v1 (retired) plus clinic v2 (active, public, 2–10 seats,
// impact dashboard), enterprise v1 (active, not public). Subscription edits
// are made as admin with the cause `founder` and a reason. A test token is a
// token row inserted as admin. `renewal_*` and `webhook_*` run as mada_app
// with no clinic context, as the renewal pass and the webhook would. "Unchanged"
// means the `row::text` of every table in public is the same before and after.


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

/** "ok", or the SQLSTATE. */
const said = (err: PgErr | null) => (err === null ? "ok" : (err.code ?? err.message));
/** "ok", or the SQLSTATE and the constraint's name. */
const saidWith = (err: PgErr | null) => (err === null ? "ok" : `${err.code} ${err.constraint ?? ""}`.trim());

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
const urlOf = (pay: string) => `https://pay.example.test/h/${pay}`;

type Begin = Record<string, unknown> & { result: string };

/** The owner of a clinic in the fixture. */
const ownerOf = (clinic: string) => `own_${clinic}`;

type Started = { pay: string; url: string; invoice: number; now: string; seats: number; amount: number };

/**
 * One start as the owner's request does it: in one transaction as mada_app in
 * the clinic's context, `checkout_begin` and then `checkout_record`. `now` is
 * the transaction's now(). Throws unless begin says ready and record says
 * recorded.
 */
async function start(db: Db, clinic: string, seats: number, plan = "clinic"): Promise<Started> {
  const pay = newPayment();
  const client = new pg.Client({ connectionString: db.url });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.clinic_id', $1, true)`, [clinic]);
    const now = String((await client.query(`SELECT now()::text AS t`)).rows[0].t);
    const b = (await client.query(`SELECT public.checkout_begin($1, $2, $3, $4) AS r`, [clinic, ownerOf(clinic), plan, seats])).rows[0].r as Begin;
    if (b.result !== "ready") throw new Error(`start: checkout_begin answered ${JSON.stringify(b)}`);
    const r = (
      await client.query(`SELECT public.checkout_record($1, $2, $3, $4, $5, $6, $7) AS r`, [
        clinic,
        ownerOf(clinic),
        plan,
        b.plan_version,
        seats,
        pay,
        urlOf(pay),
      ])
    ).rows[0].r as Begin;
    if (r.result !== "recorded") throw new Error(`start: checkout_record answered ${JSON.stringify(r)}`);
    await client.query("COMMIT");
    return { pay, url: urlOf(pay), invoice: Number(r.invoice_number), now, seats, amount: Number(b.amount_halalas) };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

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

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const JOB_URL = pathToFileURL(path.join(ROOT, "scripts", "subscription-job.mjs")).href;

/** One server on a template copy: the first test in a run also pays for the migrating server start. */
const ONE_SERVER_MS = 2 * SERVER_START_MS + 120_000;
/** A test with no server. */
const NO_SERVER_MS = 120_000;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const MIGRATION = "0024_renewals.sql";
const REASON = "تعديل المؤسس للاختبار";

/** The migrations before 0024, in the runner's order. */
const BEFORE_0024 = [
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
];

const RENEWALS = "subscription_renewals";
const EVENTS = "payment_webhook_events";
const NEW_TABLES = [RENEWALS, EVENTS];
const WRITERS = ["renewal_begin", "renewal_declined", "renewal_due", "renewal_paid", "webhook_processed", "webhook_receive"];
const EIGHT_FUNCTIONS = [...WRITERS, "payments_refuse", "webhook_event_guard"].sort();

/** The plan versions every fixture database has. */
const INDIVIDUAL_PRICE = 20000;
const CLINIC_V1_PRICE = 12000;
const CLINIC_V2_PRICE = 15000;
const ENTERPRISE_PRICE = 50000;
const ENTERPRISE_OVERRIDE = 40000;
const DESC_PREFIX = "اشتراك مدى الشهري: ";
const CLINIC_NAME_AR = "العيادة";
const INDIVIDUAL_NAME_AR = "الفردي";
const ENTERPRISE_NAME_AR = "المؤسسات";

/** The instant `iso`, as a SQL literal. */
const at = (iso: string) => `'${iso}'::timestamptz`;
/** Today's midnight in Riyadh, computed in SQL. */
const RIYADH_MIDNIGHT = `((now() AT TIME ZONE 'Asia/Riyadh')::date::timestamp AT TIME ZONE 'Asia/Riyadh')`;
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
const RECEIVE_SQL = `SELECT public.webhook_receive($1::text, $2::text, $3::text, $4::integer, $5::timestamptz) AS r`;

const paidR = (db: Db, attempt: number | null, pay: string | null, amount: number | null) =>
  callApp(db, PAID_SQL, [attempt, pay, amount]) as Promise<string>;
const declinedR = (db: Db, attempt: number | null, pay: string | null, code: string | null) =>
  callApp(db, DECLINED_SQL, [attempt, pay, code]) as Promise<string>;
const OCCURRED = "2026-02-01T10:00:00.000Z";
const receive = (db: Db, id: string | null, type: string | null, pay: string | null, amount: number | null, occurred: string | null = OCCURRED) =>
  callApp(db, RECEIVE_SQL, [id, type, pay, amount, occurred]) as Promise<Record<string, unknown>>;
const processedW = (db: Db, id: string | null, outcome: string | null) =>
  callApp(db, `SELECT public.webhook_processed($1::text, $2::text) AS r`, [id, outcome]) as Promise<string>;

const newKeyPrefix = () => `rnw_${randomBytes(16).toString("hex")}`;

/** What the database holds for one clinic's renewals. */
async function facts(db: Db, clinic: string) {
  return {
    invoices: await db.query(
      `SELECT number, status, ${ISO("period_start")} AS period_start, ${ISO("period_end")} AS period_end, subtotal_halalas, total_halalas,
              (subtotal_halalas = total_halalas) AS subtotal_is_total, vat_rate_basis_points, vat_halalas, (paid_at IS NULL) AS unpaid
       FROM subscription_invoices WHERE clinic_id = $1 ORDER BY number`,
      [clinic],
    ),
    lines: await db.query(
      `SELECT invoice_number, line_no, kind, description, quantity, unit_price_halalas, amount_halalas
       FROM subscription_invoice_lines WHERE clinic_id = $1 ORDER BY invoice_number, line_no`,
      [clinic],
    ),
    renewals: await db.query(
      `SELECT ${ISO("period_start")} AS period_start, invoice_number, key_prefix, (created_at IS NOT NULL) AS has_created_at
       FROM subscription_renewals WHERE clinic_id = $1 ORDER BY subscription_renewals.period_start`,
      [clinic],
    ),
    attempts: await db.query(
      `SELECT id::int AS id, invoice_number, method, reference, amount_halalas, status, failure_code, (finished_at IS NULL) AS open_ended
       FROM subscription_invoice_attempts WHERE clinic_id = $1 ORDER BY id`,
      [clinic],
    ),
  };
}

/** One attempt, by id. */
const attemptById = async (db: Db, id: number) =>
  (
    await db.query(
      `SELECT status, reference, failure_code, (finished_at IS NOT NULL) AS finished, amount_halalas
       FROM subscription_invoice_attempts WHERE id = $1`,
      [id],
    )
  )[0];

/** One invoice, by number. */
const invoiceByNumber = async (db: Db, number: number) =>
  (await db.query(`SELECT status, (paid_at IS NOT NULL) AS has_paid_at, (voided_at IS NOT NULL) AS has_voided_at FROM subscription_invoices WHERE number = $1`, [number]))[0];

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

/** One clinic's subscription events, oldest first, with how each differs from its old row. */
const eventsOf = (db: Db, clinic: string) =>
  db.query(
    `SELECT id::int AS id, cause, old_values->>'status' AS old_status, new_values->>'status' AS new_status,
            ((old_values - 'current_period_start' - 'current_period_end') = (new_values - 'current_period_start' - 'current_period_end')) AS same_but_period,
            ((old_values - 'status') = (new_values - 'status')) AS same_but_status,
            ((old_values->>'current_period_start') IS DISTINCT FROM (new_values->>'current_period_start')) AS start_moved,
            ((old_values->>'current_period_end') IS DISTINCT FROM (new_values->>'current_period_end')) AS end_moved
     FROM subscription_events WHERE clinic_id = $1 ORDER BY id`,
    [clinic],
  );

/** An invoice for `clinic` with one line, as admin, in one statement; its number. */
async function extraInvoice(db: Db, clinic: string): Promise<number> {
  const rows = await db.query(
    `WITH i AS (
       INSERT INTO subscription_invoices(clinic_id, period_start, period_end, subtotal_halalas, vat_rate_basis_points, vat_halalas, total_halalas, status)
       VALUES ($1, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z', 100, 0, 0, 100, 'open') RETURNING number, clinic_id)
     INSERT INTO subscription_invoice_lines(invoice_number, clinic_id, line_no, kind, description, quantity, unit_price_halalas, amount_halalas)
     SELECT number, clinic_id, 1, 'seats', 'x', 1, 100, 100 FROM i RETURNING invoice_number`,
    [clinic],
  );
  return Number(rows[0].invoice_number);
}

/** The webhook row for one event id. */
const eventRow = async (db: Db, id: string) =>
  (
    await db.query(
      `SELECT event_id, type, payment_id, amount_halalas, ${ISO("occurred_at")} AS occurred_at, clinic_id, deliveries, outcome,
              (processed_at IS NOT NULL) AS processed, (last_received_at >= received_at) AS in_order, (received_at = last_received_at) AS same_time
       FROM payment_webhook_events WHERE event_id = $1`,
      [id],
    )
  )[0];

/** The attempt id of the checkout payment `pay`. */
const attemptIdOf = async (db: Db, pay: string) =>
  Number((await db.query(`SELECT id FROM subscription_invoice_attempts WHERE method = 'card' AND reference = $1`, [pay]))[0].id);

/** A trialing clinic's owner account, for `start`. */
const withOwner = (db: Db, clinic: string) => addStaff(db, ownerOf(clinic), clinic, "owner");

/* ─── The module of the job ────────────────────────────────────────────── */

type Reported = { error: unknown };
type JobResult = { changed: { clinicId: string; from: string; to: string }[]; failed: { clinicId: string; code: string | null }[] };
type Job = {
  runSubscriptionJob: (options: {
    connectionString: string;
    now: Date;
    report: (error: unknown, context: { clinicId: string | null }) => void | Promise<void>;
  }) => Promise<JobResult>;
};

/** One run of the job as admin, with now = the process clock: its result and every report. */
async function runJob(db: Db): Promise<{ result: JobResult; reports: Reported[] }> {
  const job = (await import(JOB_URL)) as Job;
  const reports: Reported[] = [];
  const result = await job.runSubscriptionJob({
    connectionString: db.ownerUrl,
    now: new Date(),
    report: (error) => {
      reports.push({ error });
    },
  });
  return { result, reports };
}

/* ─── The tests ────────────────────────────────────────────────────────── */

describe("renewals and webhooks (#139, 139a)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "T1: 0024_renewals.sql under a NOSUPERUSER BYPASSRLS owner applies; under an owner without BYPASSRLS it fails P0001 naming the role and leaves no table or function behind",
    () =>
      withCleanup(async (defer) => {
        // The guard. No server. On main (a) gives ENOENT, not "applied", and
        // (c) gives ENOENT, not P0001.
        const tablesAndFunctions = async (db: Db) => ({
          tables: await Promise.all(NEW_TABLES.map(async (t) => (await db.query(`SELECT to_regclass($1)::text AS t`, [`public.${t}`]))[0].t)),
          functions: sorted(
            await db.query(`SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = ANY($1::text[])`, [EIGHT_FUNCTIONS]),
            (r) => String(r.proname),
          ).map((r) => r.proname),
        });

        // (a) A BYPASSRLS owner that isn't a superuser: 0001–0023, then 0024.
        const a = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(a.url, BEFORE_0024), `(a) control: 0001–0023 as ${a.role}`).toEqual(applied(BEFORE_0024));
        expect(await tablesAndFunctions(a.db), "(a) control: nothing of 0024 exists yet").toEqual({ tables: [null, null], functions: [] });
        expect(await applyEach(a.url, [MIGRATION]), `(a) ${MIGRATION} as ${a.role}`).toEqual(applied([MIGRATION]));
        expect(await tablesAndFunctions(a.db), "(a) the two tables and eight functions exist").toEqual({
          tables: NEW_TABLES.map((t) => `${t}`),
          functions: [...EIGHT_FUNCTIONS],
        });

        // (b) The same files as an owner without BYPASSRLS.
        const b = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(b.url, BEFORE_0024), `(b) control: 0001–0023 as ${b.role}`).toEqual(applied(BEFORE_0024));
        await runOn(testDatabaseUrl(), `ALTER ROLE ${b.role} NOBYPASSRLS`);
        const err = await pgError(() => applyAs(b.url, readMigration(MIGRATION)));
        expect(err, `(c) ${MIGRATION} as ${b.role} without BYPASSRLS`).toMatchObject({
          code: "P0001",
          message: expect.stringContaining(b.role),
        });
        expect(await tablesAndFunctions(b.db), "(c) nothing is left behind").toEqual({ tables: [null, null], functions: [] });
      }),
    NO_SERVER_MS,
  );

  it(
    "T2: the catalog is exactly as specified: columns, named constraints, composite keys, policies, five triggers, eight functions with their attributes and grants, schema-qualified bodies, and no grant on either table",
    () =>
      withCleanup(async (defer) => {
        // A template copy with two due clinics for the control, no server. On
        // main the catalog reads are empty, so the first assertion, the column
        // list, fails.
        const db = await worldDb(defer, "t2", [active("x1"), active("x2")]);
        const tables = NEW_TABLES;

        // Columns: names, types, NOT NULL or nullable, no default, no identity.
        const columns = await db.query(
          `SELECT c.relname AS tbl, a.attname AS col, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null,
                  pg_get_expr(d.adbin, d.adrelid) AS dflt, a.attidentity::text AS identity
           FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
             LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
           WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[]) AND a.attnum > 0 AND NOT a.attisdropped`,
          [tables],
        );
        const tz = "timestamp with time zone";
        const col = (tbl: string, name: string, type: string, notNull = true) => ({ tbl, col: name, type, not_null: notNull, dflt: null, identity: "" });
        const byTblCol = (r: Row) => `${String(r.tbl)} ${String(r.col)}`;
        expect(sorted(columns, byTblCol), "columns, in both tables").toEqual(
          sorted(
            [
              col(RENEWALS, "clinic_id", "text"),
              col(RENEWALS, "period_start", tz),
              col(RENEWALS, "invoice_number", "integer"),
              col(RENEWALS, "key_prefix", "text"),
              col(RENEWALS, "created_at", tz),
              col(EVENTS, "event_id", "text"),
              col(EVENTS, "type", "text"),
              col(EVENTS, "payment_id", "text"),
              col(EVENTS, "amount_halalas", "integer"),
              col(EVENTS, "occurred_at", tz, false),
              col(EVENTS, "clinic_id", "text", false),
              col(EVENTS, "received_at", tz),
              col(EVENTS, "last_received_at", tz),
              col(EVENTS, "deliveries", "integer"),
              col(EVENTS, "outcome", "text", false),
              col(EVENTS, "processed_at", tz, false),
            ],
            byTblCol,
          ),
        );

        // Constraints by kind, with the names the spec gives.
        const constraints = await db.query(
          `SELECT c.relname AS tbl, k.conname, k.contype::text AS contype FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
           WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[]) AND k.contype IN ('p', 'f', 'u', 'c')`,
          [tables],
        );
        const names = (tbl: string, contype: string) =>
          constraints
            .filter((c) => c.tbl === tbl && c.contype === contype)
            .map((c) => c.conname as string)
            .sort();
        expect(
          {
            "renewals p": names(RENEWALS, "p"),
            "renewals f": names(RENEWALS, "f"),
            "renewals u": names(RENEWALS, "u"),
            "renewals c": names(RENEWALS, "c"),
            "events p": names(EVENTS, "p"),
            "events f": names(EVENTS, "f"),
            "events u": names(EVENTS, "u"),
            "events c": names(EVENTS, "c"),
          },
          "constraint names",
        ).toEqual({
          "renewals p": ["subscription_renewals_pkey"],
          "renewals f": ["subscription_renewals_clinic_id_fkey", "subscription_renewals_invoice_fkey"].sort(),
          "renewals u": ["subscription_renewals_invoice_number_key", "subscription_renewals_key_prefix_key"].sort(),
          "renewals c": ["subscription_renewals_key_prefix_check"],
          "events p": ["payment_webhook_events_pkey"],
          "events f": ["payment_webhook_events_clinic_id_fkey"],
          "events u": [],
          "events c": [
            "payment_webhook_events_amount_check",
            "payment_webhook_events_deliveries_check",
            "payment_webhook_events_event_id_check",
            "payment_webhook_events_outcome_check",
            "payment_webhook_events_payment_id_check",
            "payment_webhook_events_processed_check",
            "payment_webhook_events_received_check",
            "payment_webhook_events_type_check",
          ].sort(),
        });

        const fkColumns = (colKey: "conkey" | "confkey", rel: "conrelid" | "confrelid") =>
          `(SELECT array_agg(a.attname::text ORDER BY n.i) FROM unnest(k.${colKey}) WITH ORDINALITY AS n(attnum, i)
            JOIN pg_attribute a ON a.attrelid = k.${rel} AND a.attnum = n.attnum)`;
        const foreignKeys = await db.query(
          `SELECT c.relname AS tbl, ${fkColumns("conkey", "conrelid")} AS cols, r.relname AS ref, ${fkColumns("confkey", "confrelid")} AS ref_cols,
                  k.confupdtype::text AS on_update, k.confdeltype::text AS on_delete
           FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_class r ON r.oid = k.confrelid
           WHERE k.contype = 'f' AND c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[])`,
          [tables],
        );
        const fk = (tbl: string, cols: string[], ref: string, ref_cols: string[]) => ({ tbl, cols, ref, ref_cols, on_update: "a", on_delete: "a" });
        const fkKey = (r: Row) => `${String(r.tbl)} ${JSON.stringify(r.cols)}`;
        expect(sorted(foreignKeys, fkKey), "foreign keys, all NO ACTION, the invoice's composite").toEqual(
          sorted(
            [
              fk(RENEWALS, ["clinic_id"], "clinics", ["id"]),
              fk(RENEWALS, ["invoice_number", "clinic_id"], "subscription_invoices", ["number", "clinic_id"]),
              fk(EVENTS, ["clinic_id"], "clinics", ["id"]),
            ],
            fkKey,
          ),
        );
        expect(
          await db.query(`SELECT conname FROM pg_constraint WHERE conrelid = 'public.subscription_renewals'::regclass AND contype = 'f' AND array_length(conkey, 1) = 2`),
          "the composite invoice key is subscription_renewals_invoice_fkey",
        ).toEqual([{ conname: "subscription_renewals_invoice_fkey" }]);
        const keyColumns = await db.query(
          `SELECT c.relname AS tbl, k.conname, k.contype::text AS contype, (SELECT array_agg(a.attname::text ORDER BY n.i) FROM unnest(k.conkey) WITH ORDINALITY AS n(attnum, i)
              JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = n.attnum) AS cols
           FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
           WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[]) AND k.contype IN ('p', 'u')`,
          [tables],
        );
        const keyOf = (r: Row) => String(r.conname);
        expect(sorted(keyColumns, keyOf), "primary and unique keys' columns").toEqual(
          sorted(
            [
              { tbl: RENEWALS, conname: "subscription_renewals_pkey", contype: "p", cols: ["clinic_id", "period_start"] },
              { tbl: RENEWALS, conname: "subscription_renewals_invoice_number_key", contype: "u", cols: ["invoice_number"] },
              { tbl: RENEWALS, conname: "subscription_renewals_key_prefix_key", contype: "u", cols: ["key_prefix"] },
              { tbl: EVENTS, conname: "payment_webhook_events_pkey", contype: "p", cols: ["event_id"] },
            ],
            keyOf,
          ),
        );

        // Row security: ENABLE + FORCE and one FOR ALL clinic policy each.
        expect(
          sorted(
            await db.query(
              `SELECT c.relname AS tbl, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c
               WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[])`,
              [tables],
            ),
            (r) => String(r.tbl),
          ),
          "row security on both",
        ).toEqual(sorted(tables.map((tbl) => ({ tbl, relrowsecurity: true, relforcerowsecurity: true })), (r) => r.tbl));
        expect(
          sorted(
            await db.query(
              `SELECT tablename, policyname, cmd, qual ~ 'app\\.clinic_id' AS using_names_clinic, with_check ~ 'app\\.clinic_id' AS check_names_clinic
               FROM pg_policies WHERE schemaname = 'public' AND tablename = ANY($1::text[])`,
              [tables],
            ),
            (r) => String(r.tablename),
          ),
          "one FOR ALL clinic_isolation policy each",
        ).toEqual(
          sorted(
            tables.map((tablename) => ({ tablename, policyname: "clinic_isolation", cmd: "ALL", using_names_clinic: true, check_names_clinic: true })),
            (r) => r.tablename,
          ),
        );

        // Triggers: exactly the five.
        const triggers = await db.query(
          `SELECT c.relname AS tbl, t.tgname, t.tgenabled, p.proname,
                  concat_ws(' OR ', CASE WHEN t.tgtype & 4 > 0 THEN 'INSERT' END, CASE WHEN t.tgtype & 16 > 0 THEN 'UPDATE' END,
                            CASE WHEN t.tgtype & 8 > 0 THEN 'DELETE' END, CASE WHEN t.tgtype & 32 > 0 THEN 'TRUNCATE' END) AS events,
                  CASE WHEN t.tgtype & 2 > 0 THEN 'BEFORE' WHEN t.tgtype & 64 > 0 THEN 'INSTEAD OF' ELSE 'AFTER' END AS timing,
                  CASE WHEN t.tgtype & 1 > 0 THEN 'ROW' ELSE 'STATEMENT' END AS level
           FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid JOIN pg_class c ON c.oid = t.tgrelid
           WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[])`,
          [tables],
        );
        const trig = (tbl: string, tgname: string, proname: string, events: string, level: string) => ({
          tbl,
          tgname,
          tgenabled: "O",
          proname,
          events,
          timing: "BEFORE",
          level,
        });
        expect(sorted(triggers, (r) => String(r.tgname)), "the five triggers, and no other trigger on the two tables").toEqual(
          sorted(
            [
              trig(RENEWALS, "subscription_renewals_no_change", "payments_refuse", "UPDATE OR DELETE", "ROW"),
              trig(RENEWALS, "subscription_renewals_no_truncate", "payments_refuse", "TRUNCATE", "STATEMENT"),
              trig(EVENTS, "payment_webhook_events_guard", "webhook_event_guard", "UPDATE", "ROW"),
              trig(EVENTS, "payment_webhook_events_no_delete", "payments_refuse", "DELETE", "ROW"),
              trig(EVENTS, "payment_webhook_events_no_truncate", "payments_refuse", "TRUNCATE", "STATEMENT"),
            ],
            (r) => r.tgname,
          ),
        );

        // Functions.
        const fns = sorted(
          await db.query(
            `SELECT p.proname, p.prosecdef, l.lanname AS lang, p.provolatile::text AS volatility, p.proconfig, pg_get_function_result(p.oid) AS result,
                    has_function_privilege('mada_app', p.oid, 'EXECUTE') AS app_may,
                    (p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')) AS public_may,
                    (SELECT coalesce(json_agg(g.who ORDER BY g.who), '[]'::json) FROM (
                       SELECT coalesce(r.rolname, a.grantee::text) AS who FROM aclexplode(p.proacl) a
                         LEFT JOIN pg_roles r ON r.oid = a.grantee WHERE a.grantee <> p.proowner) g) AS non_owner_grantees,
                    p.prosrc
             FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
             WHERE p.pronamespace = 'public'::regnamespace AND p.proname = ANY($1::text[])`,
            [EIGHT_FUNCTIONS],
          ),
          (f) => String(f.proname),
        );
        expect(
          fns.map((f) => f.proname),
          "exactly the eight functions, one each",
        ).toEqual(EIGHT_FUNCTIONS);
        const attrs = (f: Row) => ({
          prosecdef: f.prosecdef,
          lang: f.lang,
          volatility: f.volatility,
          result: f.result,
          app_may: f.app_may,
          public_may: f.public_may,
          grantees: f.non_owner_grantees,
        });
        const byName = Object.fromEntries(fns.map((f) => [f.proname as string, f]));
        const writer = (result: string) => ({
          prosecdef: true,
          lang: "plpgsql",
          volatility: "v",
          result,
          app_may: true,
          public_may: false,
          grantees: ["mada_app"],
        });
        expect(attrs(byName.renewal_due), "renewal_due").toEqual(writer("text[]"));
        expect(attrs(byName.renewal_begin), "renewal_begin").toEqual(writer("jsonb"));
        expect(attrs(byName.renewal_paid), "renewal_paid").toEqual(writer("text"));
        expect(attrs(byName.renewal_declined), "renewal_declined").toEqual(writer("text"));
        expect(attrs(byName.webhook_receive), "webhook_receive").toEqual(writer("jsonb"));
        expect(attrs(byName.webhook_processed), "webhook_processed").toEqual(writer("text"));
        for (const w of WRITERS) expect(byName[w].proconfig, `${w}: proconfig is search_path and nothing else`).toEqual(["search_path=public, pg_temp"]);
        const invoker = {
          prosecdef: false,
          lang: "plpgsql",
          volatility: "v",
          result: "trigger",
          app_may: false,
          public_may: false,
          grantees: [],
        };
        expect(attrs(byName.payments_refuse), "payments_refuse: invoker, nobody may execute it").toEqual(invoker);
        expect(attrs(byName.webhook_event_guard), "webhook_event_guard: invoker, nobody may execute it").toEqual(invoker);

        // Bodies: no bare table name after FROM, JOIN, INTO or UPDATE, no
        // DELETE or TRUNCATE, no seat_limit, audit_events or staff_events, no
        // write to clinics or seat_limit_events, and no `--` comment.
        const allTables = (await db.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`)).map((r) => r.tablename as string);
        expect(allTables, "setup: the table list includes the new tables and clinics").toEqual(expect.arrayContaining([...NEW_TABLES, "clinics", "seat_limit_events"]));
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
        ).toEqual(Object.fromEntries(EIGHT_FUNCTIONS.map((n) => [n, clean])));
        expect(
          {
            "bare table after FROM": bodyProblems("SELECT 1 FROM subscriptions s").bareTable,
            "bare table after UPDATE": bodyProblems("UPDATE subscription_renewals SET key_prefix = 'x'").bareTable,
            "bare table after INTO": bodyProblems("INSERT INTO payment_webhook_events VALUES (1)").bareTable,
            "bare table after JOIN": bodyProblems("SELECT 1 FROM public.plans p JOIN staff s ON true").bareTable,
            qualified: bodyProblems("SELECT 1 FROM public.subscriptions s JOIN public.plans p ON true").bareTable,
            DELETE: bodyProblems("DELETE FROM public.subscription_renewals").deleteOrTruncate,
            seat_limit: bodyProblems("SELECT seat_limit").forbiddenName,
            audit_events: bodyProblems("SELECT 1 FROM public.audit_events").forbiddenName,
            staff_events: bodyProblems("SELECT 1 FROM public.staff_events").forbiddenName,
            "write to clinics": bodyProblems("UPDATE public.clinics SET name = 'x'").writesClinics,
            "write to seat_limit_events": bodyProblems("INSERT INTO public.seat_limit_events VALUES (1)").writesClinics,
            comment: bodyProblems("SELECT 1 -- note").comment,
          },
          "control: the body checks flag planted text",
        ).toEqual({
          "bare table after FROM": true,
          "bare table after UPDATE": true,
          "bare table after INTO": true,
          "bare table after JOIN": true,
          qualified: false,
          DELETE: true,
          seat_limit: true,
          audit_events: true,
          staff_events: true,
          "write to clinics": true,
          "write to seat_limit_events": true,
          comment: true,
        });

        // No grant to mada_app on either table, and no column grants.
        const privileges = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
        const matrix = Object.fromEntries(
          await Promise.all(
            tables.map(async (t) => [
              t,
              (
                await db.query(
                  `SELECT p AS priv FROM unnest($2::text[]) AS p WHERE has_table_privilege('mada_app', ('public.' || $1)::regclass, p) ORDER BY 1`,
                  [t, privileges],
                )
              ).map((r) => r.priv),
            ]),
          ),
        );
        expect(matrix, "has_table_privilege for mada_app").toEqual({ [RENEWALS]: [], [EVENTS]: [] });
        expect(
          await db.query(
            `SELECT c.relname, a.attname FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
             WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[]) AND a.attacl IS NOT NULL`,
            [tables],
          ),
          "no column grants on the two tables",
        ).toEqual([]);
        expect(
          await db.query(
            `SELECT c.relname, coalesce(r.rolname, a.grantee::text) AS grantee, a.privilege_type FROM pg_class c
               CROSS JOIN LATERAL aclexplode(c.relacl) a LEFT JOIN pg_roles r ON r.oid = a.grantee
             WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[]) AND a.grantee <> c.relowner ORDER BY 1, 2, 3`,
            [tables],
          ),
          "table ACLs: nothing to anyone but the owner",
        ).toEqual([]);

        // Control: a renewal row whose (invoice_number, clinic_id) names
        // another clinic's invoice fails 23503 on the composite key; the same
        // row in the invoice's own clinic is stored. The renewal that
        // renewal_begin wrote for x1 is deleted first (the immutability
        // trigger is disabled inside the transaction, which a failure rolls
        // back whole).
        const x1 = await charged(db, "x1");
        const period = "2026-02-14T21:00:00.000Z";
        const replaceWith = (clinic: string) => [
          `ALTER TABLE subscription_renewals DISABLE TRIGGER subscription_renewals_no_change`,
          `DELETE FROM subscription_renewals WHERE clinic_id = 'x1'`,
          {
            sql: `INSERT INTO subscription_renewals(clinic_id, period_start, invoice_number, key_prefix, created_at) VALUES ($1, $2, $3, $4, now())`,
            params: [clinic, period, x1.invoice_number, newKeyPrefix()],
          },
          `ALTER TABLE subscription_renewals ENABLE TRIGGER subscription_renewals_no_change`,
        ];
        expect(
          saidWith(await pgError(() => runTx(db.ownerUrl, {}, replaceWith("x2")))),
          "control: a renewal in x2 naming x1's invoice",
        ).toBe("23503 subscription_renewals_invoice_fkey");
        expect(saidWith(await pgError(() => runTx(db.ownerUrl, {}, replaceWith("x1")))), "control: the same renewal in x1").toBe("ok");
      }),
    ONE_SERVER_MS,
  );

  it(
    "T3: renewal_due lists exactly the due clinics; renewal_begin issues the invoice, its line, the renewal and one pending attempt at the right price and period, and changes no subscription",
    () =>
      withCleanup(async (defer) => {
        // Due and issuing, as mada_app with no context. A template copy, no
        // server. On main the first call fails 42883.
        const db = await templateCopy(defer, "t3");
        expect(await dueR(db), "on the template copy, before any clinic is seeded: an empty array, not NULL").toEqual([]);
        const seeds: Seed[] = [
          { id: "ra", status: "active", plan: "v2", seats: 3, start: at("2025-12-31T21:00:00Z"), end: at("2026-01-31T21:00:00Z") },
          { id: "rb", status: "active", plan: "v2", seats: 3, start: at("2099-01-01T00:00:00Z"), end: at("2099-02-01T00:00:00Z"), token: false },
          { id: "rc", status: "past_due", plan: "v2", seats: 3 },
          { id: "rd", status: "trialing" },
          { id: "re", status: "read_only" },
          { id: "rf", status: "cancelled" },
          { id: "rg", status: "comped", end: null },
          { id: "rh", status: "active", plan: "ent", seats: 2, override: ENTERPRISE_OVERRIDE },
          { id: "rk", status: "active", plan: "v2", seats: 2, override: ENTERPRISE_OVERRIDE }, // #143 (PR 143b-0): the override × seats check moves here from rh.
          { id: "ri", status: "active", plan: "v1", seats: 4 },
          active("rj"),
          { id: "rq", status: "active", plan: "v2", seats: 2, start: at("2025-12-30T21:00:00Z"), end: at("2026-01-30T21:00:00Z") },
        ];
        const world = await worldDb(defer, "t3w", seeds);

        expect(await dueR(world), "renewal_due: one text[] in COLLATE C order").toEqual(["ra", "rc", "ri", "rj", "rk", "rq"]); // #143 (PR 143b-0): rh is enterprise, so 0032 no longer lists it; red on main until 143b merges, by design.

        // ra: the charge answer and what the database then holds.
        const subBefore = await subRow(world, "ra");
        const eventsBefore = (await eventsOf(world, "ra")).length;
        const a = await charged(world, "ra");
        const f = await facts(world, "ra");
        expect(f.renewals, "ra: one renewal row, for the ended period").toEqual([
          { period_start: "2026-01-31T21:00:00Z", invoice_number: a.invoice_number, key_prefix: expect.stringMatching(/^rnw_[0-9a-f]{32}$/), has_created_at: true },
        ]);
        expect(a, "ra: the charge answer").toEqual({
          result: "charge",
          attempt_id: expect.any(Number),
          idempotency_key: `${String(f.renewals[0].key_prefix)}-${a.attempt_id}`,
          amount_halalas: CLINIC_V2_PRICE * 3,
          description: DESC_PREFIX + CLINIC_NAME_AR,
          token: "tok_test_ra",
          invoice_number: a.invoice_number,
        });
        expect(f.invoices, "ra: one open invoice for the next month").toEqual([
          {
            number: a.invoice_number,
            status: "open",
            period_start: "2026-01-31T21:00:00Z",
            period_end: "2026-02-28T21:00:00Z",
            subtotal_halalas: CLINIC_V2_PRICE * 3,
            total_halalas: CLINIC_V2_PRICE * 3,
            subtotal_is_total: true,
            vat_rate_basis_points: 0,
            vat_halalas: 0,
            unpaid: true,
          },
        ]);
        expect(f.lines, "ra: one seats line").toEqual([
          {
            invoice_number: a.invoice_number,
            line_no: 1,
            kind: "seats",
            description: DESC_PREFIX + CLINIC_NAME_AR,
            quantity: 3,
            unit_price_halalas: CLINIC_V2_PRICE,
            amount_halalas: CLINIC_V2_PRICE * 3,
          },
        ]);
        expect(f.attempts, "ra: one pending card attempt, no reference yet").toEqual([
          {
            id: a.attempt_id,
            invoice_number: a.invoice_number,
            method: "card",
            reference: null,
            amount_halalas: CLINIC_V2_PRICE * 3,
            status: "pending",
            failure_code: null,
            open_ended: true,
          },
        ]);
        expect(await subRow(world, "ra"), "ra: the subscription row is unchanged").toEqual(subBefore);
        expect((await eventsOf(world, "ra")).length, "ra: no new subscription event").toBe(eventsBefore);

        // rk (a clinic v2 clinic with an override, not enterprise; #143 (PR 143b-0): moved here
        // from rh) uses its override, ri the retired v1 price.
        const h = await charged(world, "rk");
        expect({ amount: h.amount_halalas, description: h.description, token: h.token }, "rk: override × seats").toEqual({
          amount: ENTERPRISE_OVERRIDE * 2,
          description: DESC_PREFIX + CLINIC_NAME_AR,
          token: "tok_test_rk",
        });
        const i = await charged(world, "ri");
        expect({ amount: i.amount_halalas, description: i.description }, "ri: the retired v1 price × seats").toEqual({
          amount: CLINIC_V1_PRICE * 4,
          description: DESC_PREFIX + CLINIC_NAME_AR,
        });

        // Not due: nothing is written. #143 (PR 143b-0): rh, an enterprise clinic, is one of them.
        for (const id of ["rb", "rd", "re", "rf", "rg", "rh"]) {
          const before = await snapshot(world);
          expect(await beginR(world, id), `${id}: not due`).toEqual({ result: "not_due" });
          expect(changedTables(before, await snapshot(world)), `${id}: nothing changes`).toEqual({});
        }

        // rq: Riyadh Jan 31, so the clamped period end is read through the invoice.
        await charged(world, "rq");
        expect((await facts(world, "rq")).invoices, "rq: the invoice period").toMatchObject([
          { period_start: "2026-01-30T21:00:00Z", period_end: "2026-02-27T21:00:00Z" },
        ]);
      }),
    ONE_SERVER_MS,
  );

  it(
    "T4: two renewal_begin calls give one invoice, one renewal, one attempt and one key; a second renewal for the period fails 23505; after payment the next call renews the next period",
    () =>
      withCleanup(async (defer) => {
        // Once per period. A template copy, no server. On main the first call
        // fails 42883.
        const db = await worldDb(defer, "t4", [
          { id: "ra", status: "active", plan: "v2", seats: 3, start: at("2025-12-31T21:00:00Z"), end: at("2026-01-31T21:00:00Z") },
          active("rj"),
        ]);

        // (a) Sequential.
        const first = await charged(db, "ra");
        const second = await charged(db, "ra");
        expect(second, "(a) the same answer, the same attempt, the same key").toEqual(first);
        const f = await facts(db, "ra");
        expect({ invoices: f.invoices.length, lines: f.lines.length, renewals: f.renewals.length, attempts: f.attempts.length }, "(a) one of each").toEqual({
          invoices: 1,
          lines: 1,
          renewals: 1,
          attempts: 1,
        });

        // (b) Concurrent: A holds rj's subscription row inside its
        // transaction; B waits, then gets the same attempt and key. The
        // number A takes follows ra's: the second call for ra used none.
        const a = await clientOn(db.url, defer);
        const b = await clientOn(db.url, defer);
        await a.query("BEGIN");
        const answerA = (await a.query(`SELECT public.renewal_begin($1::text) AS r`, ["rj"])).rows[0].r as Charge;
        expect(answerA.result, "(b) A: charge").toBe("charge");
        expect(answerA.invoice_number, "(b) A's invoice number follows ra's").toBe(first.invoice_number + 1);
        const pidB = await backendPid(b);
        const pendingB = startOn(b, `SELECT public.renewal_begin($1::text) AS r`, ["rj"]);
        expect(await lockWait(db, pidB), "(b) B waits on A's lock").toMatchObject({ wait_event_type: "Lock" });
        await a.query("COMMIT");
        const answerB = await pendingB;
        expect("rows" in answerB ? answerB.rows[0].r : answerB, "(b) B after A commits: the same answer").toEqual(answerA);
        const rj = await facts(db, "rj");
        expect({ invoices: rj.invoices.length, renewals: rj.renewals.length, attempts: rj.attempts.length }, "(b) one invoice, one renewal, one attempt").toEqual({
          invoices: 1,
          renewals: 1,
          attempts: 1,
        });

        // (c) A second renewal row for the same period fails 23505 on the
        // primary key, with a fresh invoice and key so nothing else collides.
        const other = await extraInvoice(db, "ra");
        expect(
          saidWith(
            await pgError(() =>
              db.query(`INSERT INTO subscription_renewals(clinic_id, period_start, invoice_number, key_prefix, created_at) VALUES ('ra', $1, $2, $3, now())`, [
                "2026-01-31T21:00:00.000Z",
                other,
                newKeyPrefix(),
              ]),
            ),
          ),
          "(c) a second renewal for (ra, the ended period)",
        ).toBe("23505 subscription_renewals_pkey");

        // (d) Per period, not per clinic: after payment the next call issues a new renewal.
        expect(await paidR(db, first.attempt_id, "pay_t4", first.amount_halalas), "(d) setup: ra pays").toBe("renewed");
        const next = await charged(db, "ra");
        expect(next.attempt_id, "(d) a new attempt").not.toBe(first.attempt_id);
        expect(next.invoice_number, "(d) a new invoice").not.toBe(first.invoice_number);
        const g = await facts(db, "ra");
        expect(
          g.invoices.filter((i) => i.number === next.invoice_number).map((i) => ({ start: i.period_start, end: i.period_end })),
          "(d) the new invoice covers the next period",
        ).toEqual([{ start: "2026-02-28T21:00:00Z", end: "2026-03-31T21:00:00Z" }]);
        expect(g.renewals.map((r) => r.period_start), "(d) two renewal rows, one per period").toEqual(["2026-01-31T21:00:00Z", "2026-02-28T21:00:00Z"]);
      }),
    ONE_SERVER_MS,
  );

  it(
    "T5: renewal_paid renews once, from active and from past_due, in one event; every other answer changes nothing; a not-applied payment records the attempt only; a failure inside rolls everything back",
    () =>
      withCleanup(async (defer) => {
        // A template copy, no server. On main the first call fails 42883.
        const db = await worldDb(defer, "t5", [
          { id: "ra", status: "active", plan: "v2", seats: 3, start: at("2025-12-31T21:00:00Z"), end: at("2026-01-31T21:00:00Z") },
          { id: "rc", status: "past_due", plan: "v2", seats: 3 },
          active("rp"),
          active("rr"),
          active("rs1"),
          active("rs2"),
          active("rs3"),
          active("rz"),
          { id: "rt", status: "trialing" },
        ]);
        await withOwner(db, "rt");

        // (1) From ra, active: renewed, in one event, and nothing else moves.
        const a = await charged(db, "ra");
        let before = await snapshot(db);
        const subBefore = await subRow(db, "ra");
        const eventsBefore = (await eventsOf(db, "ra")).length;
        expect(await paidR(db, a.attempt_id, "pay_x", a.amount_halalas), "(1) renewal_paid").toBe("renewed");
        expect(
          changedNames(changedTables(before, await snapshot(db))),
          "(1) only the attempt, the invoice, the subscription and its event changed (not the seat limit, the card or the token)",
        ).toEqual(["subscription_events", "subscription_invoice_attempts", "subscription_invoices", "subscriptions"]);
        expect(await attemptById(db, a.attempt_id), "(1) the attempt").toEqual({ status: "succeeded", reference: "pay_x", failure_code: null, finished: true, amount_halalas: a.amount_halalas });
        expect(await invoiceByNumber(db, a.invoice_number), "(1) the invoice is paid").toEqual({ status: "paid", has_paid_at: true, has_voided_at: false });
        expect(await subRow(db, "ra"), "(1) active, the period is the invoice's, the rest is as it was").toEqual({
          ...subBefore,
          status: "active",
          current_period_start: "2026-01-31T21:00:00Z",
          current_period_end: "2026-02-28T21:00:00Z",
        });
        const events = await eventsOf(db, "ra");
        expect(events.length - eventsBefore, "(1) one event").toBe(1);
        expect(events[events.length - 1], "(1) cause payment; old and new rows differ only in the two period columns").toMatchObject({
          cause: "payment",
          same_but_period: true,
          start_moved: true,
          end_moved: true,
        });

        // (2) From rc, past_due: status active and the period moved, in one event.
        const c = await charged(db, "rc");
        const rcEvents = (await eventsOf(db, "rc")).length;
        expect(await paidR(db, c.attempt_id, "pay_c", c.amount_halalas), "(2) renewal_paid").toBe("renewed");
        expect((await subRow(db, "rc")).status, "(2) active again").toBe("active");
        const rcAfter = await eventsOf(db, "rc");
        expect(rcAfter.length - rcEvents, "(2) one event").toBe(1);
        expect(rcAfter[rcAfter.length - 1], "(2) past_due to active, cause payment").toMatchObject({ cause: "payment", old_status: "past_due", new_status: "active", start_moved: true, end_moved: true });

        // (3) Answers that change nothing.
        const p = await charged(db, "rp");
        const checkout = await start(db, "rt", 3);
        const checkoutAttempt = await attemptIdOf(db, checkout.pay);
        const nothing = async (label: string, run: () => Promise<unknown>, want: string) => {
          const b = await snapshot(db);
          expect(await run(), label).toBe(want);
          expect(changedTables(b, await snapshot(db)), `${label}: nothing changes`).toEqual({});
        };
        await nothing("(3) a repeat", () => paidR(db, a.attempt_id, "pay_x", a.amount_halalas), "already_paid");
        await nothing("(3) another payment id after success", () => paidR(db, a.attempt_id, "pay_other", a.amount_halalas), "conflict");
        await nothing("(3) amount + 1 on a fresh attempt", () => paidR(db, p.attempt_id, "pay_p", p.amount_halalas + 1), "amount_mismatch");
        await nothing("(3) amount - 1 on a fresh attempt", () => paidR(db, p.attempt_id, "pay_p", p.amount_halalas - 1), "amount_mismatch");
        await nothing("(3) a payment id held by another attempt (no 23505)", () => paidR(db, p.attempt_id, "pay_x", p.amount_halalas), "conflict");
        await nothing("(3) an unknown attempt id", () => paidR(db, 999999999, "pay_u", 100), "unknown_attempt");
        await nothing("(3) a checkout attempt's id", () => paidR(db, checkoutAttempt, checkout.pay, checkout.amount), "unknown_attempt");

        // (4) Two concurrent calls: one renewed, one already_paid, one event.
        const r = await charged(db, "rr");
        const rrEvents = (await eventsOf(db, "rr")).filter((e) => e.cause === "payment").length;
        const first = await clientOn(db.url, defer);
        const second = await clientOn(db.url, defer);
        await first.query("BEGIN");
        const args = [r.attempt_id, "pay_r", r.amount_halalas];
        expect((await first.query(PAID_SQL, args)).rows[0].r, "(4) first connection").toBe("renewed");
        const pidSecond = await backendPid(second);
        const pendingSecond = startOn(second, PAID_SQL, args);
        expect(await lockWait(db, pidSecond), "(4) the second waits").toMatchObject({ wait_event_type: "Lock" });
        await first.query("COMMIT");
        const secondAnswer = await pendingSecond;
        expect("rows" in secondAnswer ? secondAnswer.rows[0].r : secondAnswer, "(4) second connection").toBe("already_paid");
        expect((await eventsOf(db, "rr")).filter((e) => e.cause === "payment").length - rrEvents, "(4) one payment event").toBe(1);

        // (5) Not applied: the clinic left active in between (read_only,
        // cancelled), or the invoice voided. Only the attempt changes.
        const s1 = await charged(db, "rs1");
        const s2 = await charged(db, "rs2");
        const s3 = await charged(db, "rs3");
        await founder(db, "rs1", `status = 'read_only'`);
        await founder(db, "rs2", `status = 'cancelled'`);
        await runTx(db.ownerUrl, {}, [
          { sql: `UPDATE subscription_invoices SET status = 'void', voided_at = clock_timestamp(), void_reason = 'voided for the test' WHERE number = $1`, params: [s3.invoice_number] },
        ]);
        for (const [label, x, pay, invoiceStatus] of [
          ["read_only", s1, "pay_s1", "open"],
          ["cancelled", s2, "pay_s2", "open"],
          ["voided invoice", s3, "pay_s3", "void"],
        ] as const) {
          before = await snapshot(db);
          expect(await paidR(db, x.attempt_id, pay, x.amount_halalas), `(5) ${label}`).toBe("not_applied");
          const changes = changedTables(before, await snapshot(db));
          expect(changedNames(changes), `(5) ${label}: only the attempts changed`).toEqual(["subscription_invoice_attempts"]);
          expect(
            { added: changes.subscription_invoice_attempts.added.length, removed: changes.subscription_invoice_attempts.removed.length },
            `(5) ${label}: one attempt row replaced`,
          ).toEqual({ added: 1, removed: 1 });
          expect(await attemptById(db, x.attempt_id), `(5) ${label}: the attempt succeeded`).toMatchObject({ status: "succeeded", reference: pay, finished: true });
          expect(await invoiceByNumber(db, x.invoice_number), `(5) ${label}: the invoice stays as it was`).toMatchObject({ status: invoiceStatus, has_paid_at: false });
        }

        // (6) Atomic: a trigger on subscriptions that raises P0001 makes the
        // call fail, and every table is as it was.
        const z = await charged(db, "rz");
        await db.query(`CREATE FUNCTION public.t5_boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom' USING ERRCODE = 'P0001'; END $$`);
        await db.query(`CREATE TRIGGER t5_boom BEFORE UPDATE ON subscriptions FOR EACH ROW EXECUTE FUNCTION public.t5_boom()`);
        before = await snapshot(db);
        expect(said(await pgError(() => paidR(db, z.attempt_id, "pay_z", z.amount_halalas))), "(6) the call fails").toBe("P0001");
        expect(changedTables(before, await snapshot(db)), "(6) every table is identical").toEqual({});
        expect(await attemptById(db, z.attempt_id), "(6) the attempt is still pending").toMatchObject({ status: "pending", reference: null, finished: false });
      }),
    ONE_SERVER_MS,
  );

  it(
    "T6: renewal_declined fails the attempt and sets past_due with the period end kept; every repeat or conflict changes nothing; afterwards the clinic is not due and begin says already_failed",
    () =>
      withCleanup(async (defer) => {
        // A template copy, no server. On main the first call fails 42883.
        const db = await worldDb(defer, "t6", [
          active("da"),
          { id: "db", status: "past_due", plan: "v2", seats: 2 },
          active("dc"),
          active("dd"),
          active("de"),
          active("df"),
          { id: "dt", status: "trialing" },
        ]);
        await withOwner(db, "dt");

        // (a) From active: past_due. The diff is exactly the attempt, the subscription's status and one event.
        const a = await charged(db, "da");
        let before = await snapshot(db);
        const subBefore = await subRow(db, "da");
        const eventsBefore = (await eventsOf(db, "da")).length;
        expect(await declinedR(db, a.attempt_id, "pay_d", "card_declined"), "(a) renewal_declined").toBe("past_due");
        const changes = changedTables(before, await snapshot(db));
        expect(changedNames(changes), "(a) the attempt, the subscription and its event; the invoice stays open").toEqual([
          "subscription_events",
          "subscription_invoice_attempts",
          "subscriptions",
        ]);
        expect(await attemptById(db, a.attempt_id), "(a) the attempt").toEqual({ status: "failed", reference: "pay_d", failure_code: "card_declined", finished: true, amount_halalas: a.amount_halalas });
        expect(await subRow(db, "da"), "(a) status only; current_period_end unchanged").toEqual({ ...subBefore, status: "past_due" });
        const events = await eventsOf(db, "da");
        expect(events.length - eventsBefore, "(a) one event").toBe(1);
        expect(events[events.length - 1], "(a) cause payment, active to past_due, status only").toMatchObject({
          cause: "payment",
          old_status: "active",
          new_status: "past_due",
          same_but_status: true,
        });
        expect(await invoiceByNumber(db, a.invoice_number), "(a) the invoice stays open").toMatchObject({ status: "open", has_paid_at: false });

        // (b) From past_due: declined, and only the attempt changed.
        const b = await charged(db, "db");
        before = await snapshot(db);
        expect(await declinedR(db, b.attempt_id, "pay_db", "card_declined"), "(b) renewal_declined").toBe("declined");
        expect(changedNames(changedTables(before, await snapshot(db))), "(b) only the attempt changed").toEqual(["subscription_invoice_attempts"]);

        // (c) A blank code is recorded as `declined`.
        const e = await charged(db, "de");
        expect(await declinedR(db, e.attempt_id, "pay_de", "   "), "(c) blank code").toBe("past_due");
        expect(await attemptById(db, e.attempt_id), "(c) the code is `declined`").toMatchObject({ status: "failed", failure_code: "declined" });

        // (d) Answers that change nothing.
        const nothing = async (label: string, run: () => Promise<unknown>, want: string) => {
          const s = await snapshot(db);
          expect(await run(), label).toBe(want);
          expect(changedTables(s, await snapshot(db)), `${label}: nothing changes`).toEqual({});
        };
        await nothing("(d) a repeat", () => declinedR(db, a.attempt_id, "pay_d", "other_code"), "already");
        expect(await attemptById(db, a.attempt_id), "(d) the first code is kept").toMatchObject({ failure_code: "card_declined" });
        const c = await charged(db, "dc");
        expect(await paidR(db, c.attempt_id, "pay_dc", c.amount_halalas), "(d) setup: dc pays").toBe("renewed");
        await nothing("(d) declined after paid", () => declinedR(db, c.attempt_id, "pay_dc2", "card_declined"), "conflict");
        const d = await charged(db, "dd");
        expect(await declinedR(db, d.attempt_id, "pay_dd", "card_declined"), "(d) setup: dd declines").toBe("past_due");
        await nothing("(d) paid after declined", () => paidR(db, d.attempt_id, "pay_dd2", d.amount_halalas), "conflict");
        await nothing("(d) an unknown attempt", () => declinedR(db, 999999999, "pay_u", "card_declined"), "unknown_attempt");
        const checkout = await start(db, "dt", 3);
        const checkoutAttempt = await attemptIdOf(db, checkout.pay);
        await nothing("(d) a checkout attempt's id", () => declinedR(db, checkoutAttempt, checkout.pay, "card_declined"), "unknown_attempt");

        // (e) Afterwards the clinic is not due, and begin writes nothing.
        // dc, which paid, is due again for its next period; df was never begun.
        expect(await dueR(db), "(e) renewal_due omits the clinics whose attempt failed").toEqual(["dc", "df"]);
        before = await snapshot(db);
        expect(await beginR(db, "da"), "(e) renewal_begin after a decline").toEqual({ result: "already_failed" });
        expect(changedTables(before, await snapshot(db)), "(e) nothing is written").toEqual({});
      }),
    ONE_SERVER_MS,
  );

  it(
    "T7: a clinic with no saved card gets its invoice and becomes past_due with no attempt, and is then no longer due; a clinic with no seats is not billable and nothing is written",
    () =>
      withCleanup(async (defer) => {
        // A template copy, no server. On main the first call fails 42883.
        const db = await worldDb(defer, "t7", [active("rk", { token: false }), { id: "rl", status: "active", plan: "v2", seats: 0 }]);

        // rk: due, no_card, the invoice and the renewal, no attempt, past_due.
        expect(await dueR(db), "rk is due").toContain("rk");
        const subBefore = await subRow(db, "rk");
        const eventsBefore = (await eventsOf(db, "rk")).length;
        const answer = await beginR(db, "rk");
        expect(answer, "renewal_begin: no_card with the invoice number").toEqual({ result: "no_card", invoice_number: expect.any(Number) });
        const f = await facts(db, "rk");
        expect(f.invoices, "one open invoice").toMatchObject([{ number: answer.invoice_number, status: "open" }]);
        expect(f.lines.length, "one line").toBe(1);
        expect(f.renewals, "the renewal row").toMatchObject([{ invoice_number: answer.invoice_number }]);
        expect(f.attempts, "no attempt").toEqual([]);
        expect(await subRow(db, "rk"), "past_due, the period end kept").toEqual({ ...subBefore, status: "past_due" });
        const events = await eventsOf(db, "rk");
        expect(events.length - eventsBefore, "one event").toBe(1);
        expect(events[events.length - 1], "cause payment, active to past_due").toMatchObject({ cause: "payment", old_status: "active", new_status: "past_due" });

        // A repeat changes nothing, and rk is no longer due.
        const before = await snapshot(db);
        expect(await beginR(db, "rk"), "a repeat call").toEqual({ result: "no_card", invoice_number: answer.invoice_number });
        expect(changedTables(before, await snapshot(db)), "the repeat changes nothing").toEqual({});
        expect(await dueR(db), "rk is no longer due").not.toContain("rk");

        // rl: not billable, nothing written.
        const rlBefore = await snapshot(db);
        expect(await beginR(db, "rl"), "rl: no seats").toEqual({ result: "not_billable" });
        expect(changedTables(rlBefore, await snapshot(db)), "rl: nothing is written").toEqual({});
      }),
    ONE_SERVER_MS,
  );

  it(
    "T8: renewal_paid locks the subscription row before the attempt, and the scheduled job then a renewal ends active with a scheduled_job event and then a payment event",
    () =>
      withCleanup(async (defer) => {
        // Lock order and the job. A template copy, no server. On main the
        // first call fails 42883.
        const db = await worldDb(defer, "t8", [active("rm")]);

        // (1) B holds rm's subscription row. A calls renewal_paid and waits
        // on it. While A waits, C locks the attempt with NOWAIT and
        // succeeds, so A hasn't locked the attempt yet. C rolls back before B
        // commits. With the attempt locked first, C fails 55P03.
        const m = await charged(db, "rm");
        const holder = await clientOn(db.ownerUrl, defer);
        const caller = await clientOn(db.url, defer);
        const prober = await clientOn(db.ownerUrl, defer);
        await holder.query("BEGIN");
        await holder.query(`SELECT 1 FROM subscriptions WHERE clinic_id = 'rm' FOR NO KEY UPDATE`);
        const pidCaller = await backendPid(caller);
        const pendingCaller = startOn(caller, PAID_SQL, [m.attempt_id, "pay_m", m.amount_halalas]);
        expect(await lockWait(db, pidCaller), "(1) A waits for the subscription row").toMatchObject({ wait_event_type: "Lock" });
        await prober.query("BEGIN");
        const probe = await pgError(() => prober.query(`SELECT 1 FROM subscription_invoice_attempts WHERE id = $1 FOR UPDATE NOWAIT`, [m.attempt_id]));
        expect(saidWith(probe), "(1) C locks the attempt while A waits").toBe("ok");
        await prober.query("ROLLBACK");
        await holder.query("COMMIT");
        const callerAnswer = await pendingCaller;
        expect("rows" in callerAnswer ? callerAnswer.rows[0].r : callerAnswer, "(1) A returns").toBe("renewed");

        // (2) The job first, on its own copy (rm is due again for its next
        // period, and the job would move it too): rn's end is today at Riyadh
        // midnight, so the job moves it to past_due; the renewal then charges
        // and renews it.
        const jobDb = await worldDb(defer, "t8j", [{ id: "rn", status: "active", plan: "v2", seats: 2, end: RIYADH_MIDNIGHT }]);
        const eventsBefore = (await eventsOf(jobDb, "rn")).length;
        const firstRun = await runJob(jobDb);
        expect(firstRun.reports, "(2) the job reports no failure").toEqual([]);
        expect(firstRun.result.changed, "(2) the job moves rn to past_due").toEqual([{ clinicId: "rn", from: "active", to: "past_due" }]);
        expect(await dueR(jobDb), "(2) renewal_due lists rn").toEqual(["rn"]);
        const n = await charged(jobDb, "rn");
        expect(await paidR(jobDb, n.attempt_id, "pay_n", n.amount_halalas), "(2) renewal_paid").toBe("renewed");
        expect((await subRow(jobDb, "rn")).status, "(2) active again").toBe("active");
        expect(
          (await eventsOf(jobDb, "rn")).slice(eventsBefore).map((e) => e.cause),
          "(2) the events are scheduled_job, then payment",
        ).toEqual(["scheduled_job", "payment"]);

        // (3) A second job run changes nothing.
        const before = await snapshot(jobDb);
        const secondRun = await runJob(jobDb);
        expect({ changed: secondRun.result.changed, failed: secondRun.result.failed, reports: secondRun.reports }, "(3) the second run").toEqual({ changed: [], failed: [], reports: [] });
        expect(changedTables(before, await snapshot(jobDb)), "(3) nothing changes").toEqual({});
      }),
    ONE_SERVER_MS,
  );

  it(
    "T9: webhook_receive stores one row per event with a delivery count, matches by payment id without touching attempts, invoices or subscriptions, and webhook_processed records a checkout's outcome once",
    () =>
      withCleanup(async (defer) => {
        // Webhooks at the database level. A template copy, no server. On main
        // the first call fails 42883.
        const db = await worldDb(defer, "t9", [active("wa", { seats: 3 }), active("wb"), { id: "wt", status: "trialing" }]);
        await withOwner(db, "wt");
        const onlyEvents = (label: string, before: Snap, after: Snap) =>
          expect(changedNames(changedTables(before, after)), `${label}: the diff is only payment_webhook_events`).toEqual([EVENTS]);

        // (1) An unknown payment: unmatched, recorded once.
        let snap = await snapshot(db);
        expect(await receive(db, "evt_1", "payment.paid", "pay_unknown", 100), "(1) first delivery").toEqual({
          delivery: "new",
          kind: "unknown",
          processed: true,
          outcome: "unmatched",
        });
        expect(await eventRow(db, "evt_1"), "(1) the row").toEqual({
          event_id: "evt_1",
          type: "payment.paid",
          payment_id: "pay_unknown",
          amount_halalas: 100,
          occurred_at: "2026-02-01T10:00:00Z",
          clinic_id: null,
          deliveries: 1,
          outcome: "unmatched",
          processed: true,
          in_order: true,
          same_time: true,
        });

        // (2) The same again: a repeat, deliveries 2, nothing else changed.
        expect(await receive(db, "evt_1", "payment.paid", "pay_unknown", 100), "(2) second delivery").toEqual({
          delivery: "repeat",
          processed: true,
          outcome: "unmatched",
        });
        expect(await eventRow(db, "evt_1"), "(2) the row").toMatchObject({ deliveries: 2, in_order: true, outcome: "unmatched", amount_halalas: 100 });

        // (3) The same id with another amount: a mismatch, deliveries 3, the stored fields unchanged.
        expect(await receive(db, "evt_1", "payment.paid", "pay_unknown", 101), "(3) another amount").toEqual({ delivery: "mismatch", processed: true });
        expect(await eventRow(db, "evt_1"), "(3) the row").toMatchObject({
          deliveries: 3,
          type: "payment.paid",
          payment_id: "pay_unknown",
          amount_halalas: 100,
          occurred_at: "2026-02-01T10:00:00Z",
          outcome: "unmatched",
        });
        onlyEvents("(1)–(3)", snap, await snapshot(db));

        // (4) A paid renewal: confirmed, and the contradictions are conflicts.
        const a = await charged(db, "wa");
        expect(await paidR(db, a.attempt_id, "pay_r", a.amount_halalas), "(4) setup: renewal_paid").toBe("renewed");
        snap = await snapshot(db);
        expect(await receive(db, "evt_2", "payment.paid", "pay_r", a.amount_halalas), "(4) paid, same amount").toEqual({
          delivery: "new",
          kind: "renewal",
          processed: true,
          outcome: "confirmed",
        });
        expect(await eventRow(db, "evt_2"), "(4) the clinic is set").toMatchObject({ clinic_id: "wa", outcome: "confirmed", processed: true });
        expect(await receive(db, "evt_3", "payment.failed", "pay_r", a.amount_halalas), "(4) failed for a succeeded attempt").toMatchObject({
          delivery: "new",
          kind: "renewal",
          processed: true,
          outcome: "conflict",
        });
        expect(await receive(db, "evt_4", "payment.paid", "pay_r", a.amount_halalas + 1), "(4) paid with another amount").toMatchObject({
          delivery: "new",
          kind: "renewal",
          processed: true,
          outcome: "conflict",
        });
        onlyEvents("(4)", snap, await snapshot(db));

        // (5) A declined renewal: failed is confirmed, paid is a conflict.
        const b = await charged(db, "wb");
        expect(await declinedR(db, b.attempt_id, "pay_d", "card_declined"), "(5) setup: renewal_declined").toBe("past_due");
        snap = await snapshot(db);
        expect(await receive(db, "evt_5", "payment.failed", "pay_d", b.amount_halalas), "(5) failed for a failed attempt").toMatchObject({
          delivery: "new",
          kind: "renewal",
          outcome: "confirmed",
        });
        expect(await receive(db, "evt_6", "payment.paid", "pay_d", b.amount_halalas), "(5) paid for a failed attempt").toMatchObject({
          delivery: "new",
          kind: "renewal",
          outcome: "conflict",
        });
        onlyEvents("(5)", snap, await snapshot(db));

        // (6) A checkout payment: matched, not processed here; the caller records the outcome once.
        const s = await start(db, "wt", 3);
        snap = await snapshot(db);
        expect(await receive(db, "evt_7", "payment.paid", s.pay, s.amount), "(6) a checkout's payment").toEqual({ delivery: "new", kind: "checkout", processed: false });
        expect(await eventRow(db, "evt_7"), "(6) the clinic is set, no outcome yet").toMatchObject({ clinic_id: "wt", outcome: null, processed: false });
        expect(await processedW(db, "evt_7", "checkout_paid"), "(6) webhook_processed").toBe("recorded");
        expect(await eventRow(db, "evt_7"), "(6) the outcome is stored").toMatchObject({ outcome: "checkout_paid", processed: true });
        const afterRecorded = await snapshot(db);
        expect(await processedW(db, "evt_7", "checkout_declined"), "(6) a second call").toBe("already");
        expect(changedTables(afterRecorded, await snapshot(db)), "(6) the second call changes nothing").toEqual({});
        expect(await receive(db, "evt_7", "payment.paid", s.pay, s.amount), "(6) a repeat delivery").toEqual({
          delivery: "repeat",
          processed: true,
          outcome: "checkout_paid",
        });
        expect(await processedW(db, "evt_unknown", "checkout_paid"), "(6) an unknown event").toBe("unknown_event");
        expect(said(await pgError(() => processedW(db, "evt_7", "bogus"))), "(6) an outcome outside the four").toBe("22023");
        expect(
          changedNames(changedTables(snap, await snapshot(db))),
          "(6) the checkout's payment is not settled by the webhook: only payment_webhook_events changed",
        ).toEqual([EVENTS]);

        // (7) A refund is ignored.
        expect(await receive(db, "evt_8", "payment.refunded", "pay_refunded", 500), "(7) payment.refunded").toMatchObject({ delivery: "new", processed: true, outcome: "ignored" });

        // (8) Arguments that are refused.
        const longId = "e".repeat(201);
        expect(
          {
            "blank id": said(await pgError(() => receive(db, "  ", "payment.paid", "pay_z", 100))),
            "id of 201 characters": said(await pgError(() => receive(db, longId, "payment.paid", "pay_z", 100))),
            "type outside the three": said(await pgError(() => receive(db, "evt_x", "payment.x", "pay_z", 100))),
            "NULL amount": said(await pgError(() => receive(db, "evt_x", "payment.paid", "pay_z", null))),
            "amount 0": said(await pgError(() => receive(db, "evt_x", "payment.paid", "pay_z", 0))),
          },
          "(8) 22023",
        ).toEqual({
          "blank id": "22023",
          "id of 201 characters": "22023",
          "type outside the three": "22023",
          "NULL amount": "22023",
          "amount 0": "22023",
        });

        // (9) The guard binds the owner too, and nothing deletes.
        const guarded = async (sql: string) => said(await pgError(() => db.query(sql)));
        expect(
          {
            type: await guarded(`UPDATE payment_webhook_events SET type = 'payment.failed' WHERE event_id = 'evt_1'`),
            "payment_id": await guarded(`UPDATE payment_webhook_events SET payment_id = 'pay_other' WHERE event_id = 'evt_1'`),
            "deliveries down": await guarded(`UPDATE payment_webhook_events SET deliveries = 2 WHERE event_id = 'evt_1'`),
            "outcome changed after it is set": await guarded(`UPDATE payment_webhook_events SET outcome = 'ignored' WHERE event_id = 'evt_1'`),
            "DELETE": await guarded(`DELETE FROM payment_webhook_events WHERE event_id = 'evt_1'`),
          },
          "(9) 55000",
        ).toEqual({ type: "55000", payment_id: "55000", "deliveries down": "55000", "outcome changed after it is set": "55000", DELETE: "55000" });

        // (10) Two connections receive one new event concurrently: one new,
        // one repeat, one row with deliveries 2.
        const first = await clientOn(db.url, defer);
        const second = await clientOn(db.url, defer);
        const args = ["evt_c", "payment.paid", "pay_conc", 100, OCCURRED];
        await first.query("BEGIN");
        expect((await first.query(RECEIVE_SQL, args)).rows[0].r, "(10) first connection").toMatchObject({ delivery: "new" });
        const pidSecond = await backendPid(second);
        const pendingSecond = startOn(second, RECEIVE_SQL, args);
        expect(await lockWait(db, pidSecond), "(10) the second waits").toMatchObject({ wait_event_type: "Lock" });
        await first.query("COMMIT");
        const secondAnswer = await pendingSecond;
        expect("rows" in secondAnswer ? secondAnswer.rows[0].r : secondAnswer, "(10) second connection").toMatchObject({ delivery: "repeat", processed: true });
        expect(await db.query(`SELECT deliveries FROM payment_webhook_events WHERE event_id = 'evt_c'`), "(10) one row, two deliveries").toEqual([{ deliveries: 2 }]);
      }),
    ONE_SERVER_MS,
  );

  it(
    "T10: mada_app in c1 can SELECT, INSERT, UPDATE and DELETE neither of the two tables (42501)",
    () =>
      withCleanup(async (defer) => {
        // A template copy, no server. On main every statement fails 42P01, not 42501.
        const db = await templateCopy(defer, "t10");
        const code = async (sql: string) => {
          const out = await asApp(db, { clinic: "c1" }, [sql]);
          return "code" in out ? out.code : "ok";
        };
        expect(
          {
            "SELECT renewals": await code(`SELECT clinic_id FROM subscription_renewals`),
            "SELECT * renewals": await code(`SELECT * FROM subscription_renewals`),
            "INSERT renewals": await code(
              `INSERT INTO subscription_renewals(clinic_id, period_start, invoice_number, key_prefix, created_at) VALUES ('c1', now(), 1, 'rnw_00000000000000000000000000000000', now())`,
            ),
            "UPDATE renewals": await code(`UPDATE subscription_renewals SET key_prefix = 'x'`),
            "DELETE renewals": await code(`DELETE FROM subscription_renewals`),
            "SELECT events": await code(`SELECT event_id FROM payment_webhook_events`),
            "SELECT * events": await code(`SELECT * FROM payment_webhook_events`),
            "INSERT events": await code(
              `INSERT INTO payment_webhook_events(event_id, type, payment_id, amount_halalas, clinic_id, received_at, last_received_at, deliveries)
               VALUES ('evt_x', 'payment.paid', 'pay_x', 100, 'c1', now(), now(), 1)`,
            ),
            "UPDATE events": await code(`UPDATE payment_webhook_events SET deliveries = 5`),
            "DELETE events": await code(`DELETE FROM payment_webhook_events`),
          },
          "mada_app in c1",
        ).toEqual({
          "SELECT renewals": "42501",
          "SELECT * renewals": "42501",
          "INSERT renewals": "42501",
          "UPDATE renewals": "42501",
          "DELETE renewals": "42501",
          "SELECT events": "42501",
          "SELECT * events": "42501",
          "INSERT events": "42501",
          "UPDATE events": "42501",
          "DELETE events": "42501",
        });
      }),
    ONE_SERVER_MS,
  );

  it(
    "T11: renewal_begin, renewal_paid and renewal_declined refuse NULL or blank arguments with 22023, and renewal_declined on a checkout attempt answers unknown_attempt",
    () =>
      withCleanup(async (defer) => {
        // Callers aren't trusted. A template copy, no server. On main the
        // first call fails 42883.
        const db = await worldDb(defer, "t11", [{ id: "rt", status: "trialing" }]);
        await withOwner(db, "rt");
        const code = async (run: () => Promise<unknown>) => said(await pgError(run));
        expect(
          {
            "begin NULL": await code(() => beginR(db, null)),
            "begin empty": await code(() => beginR(db, "")),
            "begin blank": await code(() => beginR(db, "   ")),
            "paid NULL attempt": await code(() => paidR(db, null, "pay_x", 100)),
            "paid NULL payment": await code(() => paidR(db, 1, null, 100)),
            "paid empty payment": await code(() => paidR(db, 1, "", 100)),
            "paid blank payment": await code(() => paidR(db, 1, "   ", 100)),
            "declined NULL attempt": await code(() => declinedR(db, null, "pay_x", "card_declined")),
            "declined empty payment": await code(() => declinedR(db, 1, "", "card_declined")),
            "declined blank payment": await code(() => declinedR(db, 1, "   ", "card_declined")),
          },
          "22023 for a NULL or blank argument",
        ).toEqual({
          "begin NULL": "22023",
          "begin empty": "22023",
          "begin blank": "22023",
          "paid NULL attempt": "22023",
          "paid NULL payment": "22023",
          "paid empty payment": "22023",
          "paid blank payment": "22023",
          "declined NULL attempt": "22023",
          "declined empty payment": "22023",
          "declined blank payment": "22023",
        });

        const checkout = await start(db, "rt", 3);
        const before = await snapshot(db);
        expect(await declinedR(db, await attemptIdOf(db, checkout.pay), checkout.pay, "card_declined"), "renewal_declined on a checkout attempt").toBe("unknown_attempt");
        expect(changedTables(before, await snapshot(db)), "nothing changes").toEqual({});
      }),
    ONE_SERVER_MS,
  );
});
