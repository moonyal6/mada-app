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
// T1–T13 of #143 (Enterprise invoices paid by bank transfer), part 143a-0: the
// database half, written before the implementation, in a separate session,
// from the approved spec (v2). PR 143a-0 ships them with no migration, so
// every one is red on main by design, until 143a merges
// migrations/0031_bank_transfers.sql. The three ledger edits are E1 in
// pg-migrations (T1: the ledger, the tables, the column, the keys and the
// text "thirty-one"), E2 in pg-clinic-schema (S1: the ledger) and E2b in
// pg-subscriptions (SB3: the constraint list gains
// subscription_events_actor_check), each marked "#143 (PR 143a-0)".
//
// What 0031 builds: two immutable tables, subscription_bank_invoices (what
// marks an invoice as a bank one) and subscription_bank_transfers (one per
// paid bank invoice); subscription_events.actor; subscription_record replaced
// with 0018's text plus three edits; and two owner-only functions,
// bank_invoice_issue and bank_transfer_record. A bank transfer is recorded as
// an attempt that has already succeeded, and the same call marks the invoice
// paid and moves the subscription, as a card payment does.
//
// What each does on main, where 0031 doesn't exist:
//  - T1: the 0001–0030 control passes, then reading 0031_bank_transfers.sql
//    gives ENOENT, not "applied" in (a) and not P0001 in (b).
//  - T2: after a control, the first read of the new tables finds no columns
//    (they are missing); the later checks (the actor column, the edited
//    subscription_record, the two functions) would each fail too.
//  - T3 to T6, T8 to T13 call bank_invoice_issue or bank_transfer_record,
//    which fail 42883. T6's control (renewal_pay_begin answers ready) and
//    T7's control (a card clinic's payment has the same effect) pass first.
//  - T12: (a) fails 42883; (c)'s card, job, founder and new-clinic rows would
//    fail 42703, because subscription_events has no actor column.
//
// "Admin" is the harness's admin URL (`db.query`, `db.ownerUrl`), a superuser;
// the two new functions run as admin unless a test says otherwise (T1 runs
// them as the new owner role, T13 runs the card functions as mada_app). "As
// mada_app" is `db.url`. The tests import no app code: every call goes
// through SQL. Every case runs in its own copy of one migrated template
// database, holding only the clinics that case names, the plan seed and the
// migration's comped c1. Plans are seeded as in 199's worldDb: individual v1,
// clinic v1 (retired), clinic v2, enterprise v1 active (1–9999 seats, price
// 50000). Where "nothing is written", the check is `noWrite`, a diff of every
// row of every table before and after.
//
// The clock. `setClock(db, iso)` replaces public.billing_now() as admin in
// that case's own database copy, and accepts only past instants. The renewal
// date is E = 2026-02-28T21:00:00Z; D(n, extra) is E + n x 24 h plus `extra`.
// A card checkout is started through checkout_record, which stamps the real
// now(), so a test that needs a checkout at a chosen instant seeds the rows
// itself (`seedCheckout`: an open invoice, its line, a pending card attempt
// and the checkout row). `seedRenewal` seeds a card renewal invoice the same
// way (no attempt).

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

/** Rows sorted by a key, in code-unit order (never by the database's collation). */
const sorted = <T>(rows: T[], key: (r: T) => string): T[] =>
  [...rows].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));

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

/** One call as mada_app with no clinic context (as the pass and the webhook have none): the `r` column. */
async function callApp(db: Db, sql: string, params: unknown[] = []): Promise<unknown> {
  return (await runTx(db.url, {}, [{ sql, params }]))[0].r;
}

type Answer = Record<string, unknown> & { result: string };

/** The renewal date, as the spec's E. */
const E_ISO = "2026-02-28T21:00:00Z";
const E_MS = Date.parse(E_ISO);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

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

/** `renewal_pay_begin` as mada_app in the clinic's context. */
async function payBegin(db: Db, clinic: string, actor: string | null, as: string | null = clinic): Promise<Answer> {
  const rows = await runTx(db.url, { clinic }, [{ sql: `SELECT public.renewal_pay_begin($1, $2) AS r`, params: [as, actor] }]);
  return rows[0].r as Answer;
}

/** A call that must change nothing: its answer, with the snapshot checked before and after. */
async function noWrite<T>(db: Db, label: string, run: () => Promise<T>): Promise<T> {
  const snap = await snapshot(db);
  const answer = await run();
  expect(changedTables(snap, await snapshot(db)), `${label}: nothing is written`).toEqual({});
  return answer;
}

/** The body of the last `CREATE [OR REPLACE] FUNCTION public.<name>(` in a migration file. */
function functionBody(file: string, name: string): string {
  const text = readMigration(file);
  const headers = [...text.matchAll(new RegExp("^CREATE(?: OR REPLACE)? FUNCTION public\\." + name + "\\(", "gm"))];
  const header = headers.at(-1);
  if (header?.index === undefined) throw new Error(`functionBody: migrations/${file} has no CREATE FUNCTION public.${name}( line`);
  const open = text.indexOf("AS $$", header.index);
  if (open === -1) throw new Error(`functionBody: migrations/${file} has no AS $$ after the last public.${name} header`);
  const start = open + "AS $$".length;
  const close = text.indexOf("\n$$;", start);
  if (close === -1) throw new Error(`functionBody: migrations/${file} has no closing $$; for public.${name}`);
  return text.slice(start, close);
}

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

/* ─── Constants, answers and small helpers ─────────────────────────────── */

const MIGRATION = "0031_bank_transfers.sql";
/** 0001–0030: what is applied before 0031. */
const BEFORE_0031 = [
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
  "0026_renewal_payment.sql",
  "0027_plan_changes.sql",
  "0028_plan_change_payment.sql",
  "0029_cancellations.sql",
  "0030_charge_attempt_method.sql",
];

const BY = "المؤسس";
const VOID_REASON = "superseded by an enterprise invoice";
const ENTERPRISE_V2_PRICE = 60000;
const SEAT_LINE = (nameAr: string) => `اشتراك مدى الشهري: ${nameAr}`;

type Ans = Record<string, unknown> & { result: string };

const ISSUE_SQL = `SELECT public.bank_invoice_issue($1::text, $2::integer, $3::integer, $4::text) AS r`;
const RECORD_SQL = `SELECT public.bank_transfer_record($1::text, $2::integer, $3::integer, $4::text, $5::date, $6::text) AS r`;

/** `bank_invoice_issue` as admin, in its own transaction. */
async function issue(db: Db, clinic: string | null, seats: number | null, unit: number | null, by: string | null = BY): Promise<Ans> {
  return (await runTx(db.ownerUrl, {}, [{ sql: ISSUE_SQL, params: [clinic, seats, unit, by] }]))[0].r as Ans;
}

/** `bank_transfer_record` as admin, in its own transaction. */
async function recordBank(
  db: Db,
  clinic: string | null,
  invoice: number | null,
  amount: number | null,
  reference: string | null,
  receivedOn: string | null,
  by: string | null = BY,
): Promise<Ans> {
  return (await runTx(db.ownerUrl, {}, [{ sql: RECORD_SQL, params: [clinic, invoice, amount, reference, receivedOn, by] }]))[0].r as Ans;
}

type Issued = Ans & {
  result: "issued";
  invoice_number: number;
  kind: string;
  plan_version: number;
  seats: number;
  unit_halalas: number;
  total_halalas: number;
  period_start: string;
  period_end: string;
  voided: number[];
};

/** `bank_invoice_issue`, which must answer `issued`. */
async function issued(db: Db, clinic: string, seats: number, unit: number, by: string = BY): Promise<Issued> {
  const r = await issue(db, clinic, seats, unit, by);
  if (r.result !== "issued") throw new Error(`bank_invoice_issue(${clinic}) answered ${JSON.stringify(r)}`);
  return r as Issued;
}

/** `bank_transfer_record`, which must answer `recorded`. */
async function recorded(db: Db, clinic: string, invoice: number, amount: number, reference: string, receivedOn: string, by: string = BY): Promise<Ans> {
  const r = await recordBank(db, clinic, invoice, amount, reference, receivedOn, by);
  if (r.result !== "recorded") throw new Error(`bank_transfer_record(${clinic}, ${invoice}) answered ${JSON.stringify(r)}`);
  return r;
}

/** The Riyadh calendar date of an instant, `plusDays` later. */
const riyadhDate = (iso: string, plusDays = 0) => new Date(Date.parse(iso) + 3 * HOUR + plusDays * DAY).toISOString().slice(0, 10);

/** An instant (a jsonb timestamp or a Date string) as UTC text with whole seconds. */
const secs = (x: unknown) => new Date(Date.parse(String(x))).toISOString().replace(".000Z", "Z");

/** `billing_period_end(iso)` as UTC text with whole seconds. */
async function periodEndOf(db: Db, iso: string): Promise<string> {
  return String((await db.query(`SELECT ${ISO("public.billing_period_end($1::timestamptz)")} AS v`, [iso]))[0].v);
}

/** One transaction as `url`: every statement's rows, in order. A failure rolls back and throws. */
async function runTxAll(url: string, statements: Statement[]): Promise<Row[][]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("BEGIN");
    const out: Row[][] = [];
    for (const s of statements) {
      const { sql, params } = typeof s === "string" ? { sql: s, params: undefined } : s;
      out.push((await client.query(sql, params)).rows as Row[]);
    }
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/** A call that must raise: its error, with the snapshot checked before and after. */
async function noWriteErr(db: Db, label: string, run: () => Promise<unknown>): Promise<PgErr | null> {
  const snap = await snapshot(db);
  const err = await pgError(run);
  expect(changedTables(snap, await snapshot(db)), `${label}: nothing is written`).toEqual({});
  return err;
}

const subOf = async (db: Db, clinic: string) =>
  (
    await db.query(
      `SELECT status, plan_code, plan_version::int AS plan_version, seats::int AS seats, price_per_seat_override_halalas::int AS price_override,
              ${ISO("current_period_start")} AS period_start, ${ISO("current_period_end")} AS period_end, reason
       FROM subscriptions WHERE clinic_id = $1`,
      [clinic],
    )
  )[0];

const invoiceOf = async (db: Db, number: number) =>
  (
    await db.query(
      `SELECT status, paid_at IS NOT NULL AS has_paid_at, void_reason, voided_at IS NOT NULL AS has_voided_at,
              subtotal_halalas::int AS subtotal, vat_rate_basis_points::int AS vat_rate, vat_halalas::int AS vat, total_halalas::int AS total,
              ${ISO("period_start")} AS period_start, ${ISO("period_end")} AS period_end, clinic_id
       FROM subscription_invoices WHERE number = $1`,
      [number],
    )
  )[0];

const linesOf = (db: Db, number: number) =>
  db.query(
    `SELECT line_no::int AS line_no, kind, description, quantity::int AS quantity, unit_price_halalas::int AS unit, amount_halalas::int AS amount
     FROM subscription_invoice_lines WHERE invoice_number = $1 ORDER BY line_no`,
    [number],
  );

const bankInvoiceOf = async (db: Db, number: number) =>
  (
    await db.query(
      `SELECT invoice_number::int AS invoice_number, clinic_id, kind, plan_code, plan_version::int AS plan_version, seats::int AS seats,
              issued_by, created_at IS NOT NULL AS has_created_at
       FROM subscription_bank_invoices WHERE invoice_number = $1`,
      [number],
    )
  )[0];

const maxEventId = async (db: Db) => Number((await db.query(`SELECT coalesce(max(id), 0)::int AS n FROM subscription_events`))[0].n);

const eventsAfter = (db: Db, clinic: string, after: number) =>
  db.query(
    `SELECT id::int AS id, cause, actor, old_values->>'status' AS old_status, new_values->>'status' AS new_status
     FROM subscription_events WHERE clinic_id = $1 AND id > $2 ORDER BY id`,
    [clinic, after],
  );

const maxSeatEventId = async (db: Db) => Number((await db.query(`SELECT coalesce(max(id), 0)::int AS n FROM seat_limit_events`))[0].n);

const seatEventsAfter = (db: Db, clinic: string, after: number) =>
  db.query(`SELECT old_limit::int AS old_limit, new_limit::int AS new_limit, actor, source FROM seat_limit_events WHERE clinic_id = $1 AND id > $2 ORDER BY id`, [
    clinic,
    after,
  ]);

const seatLimitOf = async (db: Db, clinic: string) => Number((await db.query(`SELECT seat_limit::int AS n FROM clinics WHERE id = $1`, [clinic]))[0].n);

const cardRowsOf = async (db: Db, clinic: string) => ({
  cards: Number((await db.query(`SELECT count(*)::int AS n FROM subscription_cards WHERE clinic_id = $1`, [clinic]))[0].n),
  tokens: Number((await db.query(`SELECT count(*)::int AS n FROM subscription_card_tokens WHERE clinic_id = $1`, [clinic]))[0].n),
});

/** The attempts on one invoice, oldest first. */
const attemptsOn = (db: Db, number: number) =>
  db.query(
    `SELECT id::int AS id, method, reference, amount_halalas::int AS amount, status, failure_code, ${ISO_US("started_at")} AS started_at,
            ${ISO_US("finished_at")} AS finished_at
     FROM subscription_invoice_attempts WHERE invoice_number = $1 ORDER BY id`,
    [number],
  );

const transferOf = async (db: Db, number: number) =>
  (
    await db.query(
      `SELECT attempt_id::int AS attempt_id, invoice_number::int AS invoice_number, clinic_id, to_char(received_on, 'YYYY-MM-DD') AS received_on,
              recorded_by, created_at IS NOT NULL AS has_created_at
       FROM subscription_bank_transfers WHERE invoice_number = $1`,
      [number],
    )
  )[0];

/** A clinic's owner, for a checkout or a renewal payment. */
const ownerOf = (clinic: string) => `own_${clinic}`;
const withOwner = (db: Db, clinic: string) => addStaff(db, ownerOf(clinic), clinic, "owner");

/**
 * One open invoice for a clinic, as admin, with one seats line, in one
 * transaction (the deferred lines check needs both). The period starts at
 * `start` and ends at billing_period_end(start). Optional: a pending card
 * attempt started at `startedAt` (with a checkout row when `checkout`), and a
 * renewal row. Its number.
 */
async function seedInvoice(
  db: Db,
  clinic: string,
  o: { start: string; qty: number; unit: number; attempt?: { reference: string; startedAt: string; checkout: boolean }; renewal?: boolean },
): Promise<number> {
  const total = o.qty * o.unit;
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    const n = Number(
      (
        await client.query(
          `INSERT INTO subscription_invoices(clinic_id, period_start, period_end, subtotal_halalas, vat_rate_basis_points, vat_halalas, total_halalas, status)
           VALUES ($1, $2::timestamptz, public.billing_period_end($2::timestamptz), $3::integer, 0, 0, $3::integer, 'open') RETURNING number::int AS n`,
          [clinic, o.start, total],
        )
      ).rows[0].n,
    );
    await client.query(
      `INSERT INTO subscription_invoice_lines(invoice_number, clinic_id, line_no, kind, description, quantity, unit_price_halalas, amount_halalas)
       VALUES ($1, $2, 1, 'seats', $3, $4, $5, $6)`,
      [n, clinic, SEAT_LINE(CLINIC_NAME_AR), o.qty, o.unit, total],
    );
    if (o.attempt !== undefined) {
      await client.query(
        `INSERT INTO subscription_invoice_attempts(invoice_number, clinic_id, method, reference, amount_halalas, status, started_at)
         VALUES ($1, $2, 'card', $3, $4, 'pending', $5::timestamptz)`,
        [n, clinic, o.attempt.reference, total, o.attempt.startedAt],
      );
      if (o.attempt.checkout) {
        await client.query(
          `INSERT INTO subscription_checkouts(payment_id, clinic_id, invoice_number, plan_code, plan_version, seats, started_by, redirect_url, created_at)
           VALUES ($1, $2, $3, 'clinic', 2, $4, $5, $6, $7::timestamptz)`,
          [o.attempt.reference, clinic, n, o.qty, ownerOf(clinic), `https://pay.example.test/h/${o.attempt.reference}`, o.attempt.startedAt],
        );
      }
    }
    if (o.renewal === true) {
      await client.query(
        `INSERT INTO subscription_renewals(clinic_id, period_start, invoice_number, key_prefix, created_at) VALUES ($1, $2::timestamptz, $3, $4, $2::timestamptz)`,
        [clinic, o.start, n, `rnw_${randomBytes(16).toString("hex")}`],
      );
    }
    await client.query("COMMIT");
    return n;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/** An open pending card checkout started at `startedAt`, as admin; the clinic needs an owner. */
const seedCheckout = (db: Db, clinic: string, startedAt: string) =>
  seedInvoice(db, clinic, { start: startedAt, qty: 3, unit: CLINIC_V2_PRICE, attempt: { reference: `pay_seed_${randomBytes(6).toString("hex")}`, startedAt, checkout: true } });

/** A card renewal invoice for the period starting at E, as the pass would have made it (no attempt). */
const seedRenewal = (db: Db, clinic: string) => seedInvoice(db, clinic, { start: E_ISO, qty: 3, unit: CLINIC_V2_PRICE, renewal: true });

/** A trialing clinic with no card and no token. */
const trialing = (id: string): Seed => ({ id, status: "trialing", token: false });
/** An active enterprise clinic: 3 seats at 14000, due at E, no token. */
const enterprise = (id: string, status: "active" | "past_due" | "read_only" = "active"): Seed => ({
  id,
  status,
  plan: "ent",
  seats: 3,
  override: 14000,
  end: at(E_ISO),
  token: false,
});

/** `worldDb` plus the clinics' owners. */
async function bankWorld(defer: Defer, tag: string, seeds: Seed[], owners: string[] = []): Promise<Db> {
  const db = await worldDb(defer, tag, seeds);
  for (const c of owners) await withOwner(db, c);
  return db;
}

/** Retires enterprise v1 and, when `v2` is given, adds an active enterprise v2. */
async function retireEnterpriseV1(db: Db, v2?: { min: number; max: number }): Promise<void> {
  await db.query(`UPDATE plans SET active = false WHERE code = 'enterprise' AND version = 1`);
  if (v2 !== undefined) {
    await insertPlan(db, { code: "enterprise", version: 2, nameAr: ENTERPRISE_NAME_AR, price: ENTERPRISE_V2_PRICE, min: v2.min, max: v2.max, allowance: null, features: [], active: true, isPublic: false });
  }
}

/* ─── Card paths, for the controls ─────────────────────────────────────── */

type Begin = Record<string, unknown> & { result: string };
const urlOf = (pay: string) => `https://pay.example.test/h/${pay}`;
const newToken = () => `tok_test_${randomBytes(6).toString("hex")}`;

/** One card start as the owner's request does it: checkout_begin then checkout_record, as mada_app in the clinic's context. */
async function cardStart(db: Db, clinic: string, seats: number): Promise<{ pay: string; invoice: number; amount: number }> {
  const pay = newPayment();
  const rows = await runTxAll(db.url, [
    { sql: `SELECT set_config('app.clinic_id', $1, true)`, params: [clinic] },
    { sql: `SELECT public.checkout_begin($1, $2, 'clinic', $3) AS r`, params: [clinic, ownerOf(clinic), seats] },
  ]);
  const b = rows[1][0].r as Begin;
  if (b.result !== "ready") throw new Error(`checkout_begin answered ${JSON.stringify(b)}`);
  const r = (
    await runTx(db.url, { clinic }, [
      { sql: `SELECT public.checkout_record($1, $2, 'clinic', $3, $4, $5, $6) AS r`, params: [clinic, ownerOf(clinic), b.plan_version, seats, pay, urlOf(pay)] },
    ])
  )[0].r as Begin;
  if (r.result !== "recorded") throw new Error(`checkout_record answered ${JSON.stringify(r)}`);
  return { pay, invoice: Number(r.invoice_number), amount: Number(b.amount_halalas) };
}

/** `checkout_paid` as mada_app with no clinic context: its text answer. */
async function cardPaid(db: Db, pay: string, amount: number): Promise<string> {
  return (
    await runTx(db.url, {}, [
      { sql: `SELECT public.checkout_paid($1, $2, $3, 'visa', '1111', 12, 2030) AS r`, params: [pay, amount, newToken()] },
    ])
  )[0].r as string;
}

/**
 * What a payment does, as one comparable value: the invoice is paid with a
 * paid_at, it has one attempt and it succeeded for the total, the
 * subscription is active for the invoice's own period, and the history has
 * one new `payment` event. A card clinic and a bank clinic give the same value.
 */
async function paidEffect(db: Db, clinic: string, invoice: number, eventsFrom: number) {
  const inv = await invoiceOf(db, invoice);
  const attempts = await attemptsOn(db, invoice);
  const sub = await subOf(db, clinic);
  const events = await db.query(`SELECT count(*)::int AS n FROM subscription_events WHERE clinic_id = $1 AND id > $2 AND cause = 'payment'`, [clinic, eventsFrom]);
  return {
    invoice: inv.status,
    hasPaidAt: inv.has_paid_at,
    attempts: attempts.map((a) => ({ status: a.status, amount: a.amount === inv.total })),
    subscription: sub.status,
    periodIsTheInvoices: sub.period_start === inv.period_start && sub.period_end === inv.period_end,
    paymentEvents: events[0].n,
  };
}

const PAID_EFFECT = {
  invoice: "paid",
  hasPaidAt: true,
  attempts: [{ status: "succeeded", amount: true }],
  subscription: "active",
  periodIsTheInvoices: true,
  paymentEvents: 1,
};

/* ─── Catalog queries for T2 ───────────────────────────────────────────── */

const BANK_INVOICES = "subscription_bank_invoices";
const BANK_TRANSFERS = "subscription_bank_transfers";
const NEW_TABLES = [BANK_INVOICES, BANK_TRANSFERS];
const NEW_FUNCTIONS = ["bank_invoice_issue", "bank_transfer_record"];
const REGCLASSES = `ARRAY[to_regclass('public.${BANK_INVOICES}'), to_regclass('public.${BANK_TRANSFERS}')]`;

const columnsOf = (db: Db, table: string) =>
  db.query(
    `SELECT a.attname::text AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS notnull, a.atthasdef AS hasdef,
            a.attidentity::text AS identity, a.attgenerated::text AS generated
     FROM pg_attribute a WHERE a.attrelid = to_regclass('public.${table}') AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
  );

const col = (name: string, type: string) => ({ name, type, notnull: true, hasdef: false, identity: "", generated: "" });

const attrNames = (key: string, rel: string) =>
  `ARRAY(SELECT a.attname::text FROM unnest(c.${key}) WITH ORDINALITY k(n, i) JOIN pg_attribute a ON a.attrelid = c.${rel} AND a.attnum = k.n ORDER BY k.i)`;

const TRIGGER_SQL = `SELECT t.tgenabled::text AS enabled, p.proname,
        concat_ws(' OR ', CASE WHEN t.tgtype & 4 > 0 THEN 'INSERT' END, CASE WHEN t.tgtype & 16 > 0 THEN 'UPDATE' END,
                  CASE WHEN t.tgtype & 8 > 0 THEN 'DELETE' END, CASE WHEN t.tgtype & 32 > 0 THEN 'TRUNCATE' END) AS events,
        CASE WHEN t.tgtype & 2 > 0 THEN 'BEFORE' WHEN t.tgtype & 64 > 0 THEN 'INSTEAD OF' ELSE 'AFTER' END AS timing,
        CASE WHEN t.tgtype & 1 > 0 THEN 'ROW' ELSE 'STATEMENT' END AS level
 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
 WHERE NOT t.tgisinternal AND t.tgrelid = to_regclass($1) ORDER BY 3`;

const REFUSE_TRIGGERS = [
  { enabled: "O", proname: "payments_refuse", events: "TRUNCATE", timing: "BEFORE", level: "STATEMENT" },
  { enabled: "O", proname: "payments_refuse", events: "UPDATE OR DELETE", timing: "BEFORE", level: "ROW" },
];

/** The body of a function as the catalog holds it, with its attributes. */
async function functionsOf(db: Db, names: string[]) {
  return sorted(
    await db.query(
      `SELECT p.proname, p.prosecdef, l.lanname AS lang, p.provolatile::text AS volatility, p.proconfig, pg_get_function_result(p.oid) AS result,
              pg_get_function_identity_arguments(p.oid) AS args,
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
}

/** `source` with `from` replaced by `to`; throws unless `from` occurs exactly once. */
function replaceOnce(source: string, from: string, to: string): string {
  const parts = source.split(from);
  if (parts.length !== 2) throw new Error(`replaceOnce: ${JSON.stringify(from)} occurs ${parts.length - 1} times`);
  return parts[0] + to + parts[1];
}

/* ─── The tests ────────────────────────────────────────────────────────── */

describe("enterprise invoices paid by bank transfer (#143, 143a-0)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "T1: 0031_bank_transfers.sql under a NOSUPERUSER BYPASSRLS owner applies, and as that role issue then record succeeds for a trialing clinic; under an owner without BYPASSRLS it fails P0001 naming the role and builds nothing",
    () =>
      withCleanup(async (defer) => {
        // (a) A BYPASSRLS owner that isn't a superuser: 0001–0030 (control),
        // then 0031. On main reading the file gives ENOENT, not "applied".
        const a = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(a.url, BEFORE_0031), `(a) control: 0001–0030 as ${a.role}`).toEqual(applied(BEFORE_0031));
        expect(await applyEach(a.url, [MIGRATION]), `(a) ${MIGRATION} as ${a.role}`).toEqual(applied([MIGRATION]));

        // The clinic's setup is the admin's; the two calls are the role's own.
        await insertPlan(a.db, { code: "enterprise", version: 1, nameAr: ENTERPRISE_NAME_AR, price: ENTERPRISE_PRICE, min: 1, max: 9999, allowance: null, features: [], active: true, isPublic: false });
        await a.db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('kt', 'عيادة kt', $1)`, [CREATED_AT]);
        await founder(a.db, "kt", seedSet(trialing("kt")));
        const issueRows = await runTx(a.url, {}, [{ sql: ISSUE_SQL, params: ["kt", 4, 30000, BY] }]);
        const first = issueRows[0].r as Issued;
        expect(first, `(a) bank_invoice_issue as ${a.role}`).toMatchObject({ result: "issued", kind: "start", seats: 4, total_halalas: 120000 });
        const recordRows = await runTx(a.url, {}, [
          {
            sql: `SELECT public.bank_transfer_record($1::text, $2::integer, $3::integer, $4::text, (public.billing_now() AT TIME ZONE 'Asia/Riyadh')::date, $5::text) AS r`,
            params: ["kt", first.invoice_number, 120000, "TRF-T1", BY],
          },
        ]);
        expect(recordRows[0].r, `(a) bank_transfer_record as ${a.role}`).toMatchObject({ result: "recorded", invoice_number: first.invoice_number, kind: "start" });
        expect((await invoiceOf(a.db, first.invoice_number)).status, "(a) the invoice is paid").toBe("paid");
        expect((await subOf(a.db, "kt")).status, "(a) the clinic is active").toBe("active");

        // (b) The same files as an owner without BYPASSRLS. On main (b) gives
        // ENOENT, not P0001.
        const b = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(b.url, BEFORE_0031), `(b) control: 0001–0030 as ${b.role}`).toEqual(applied(BEFORE_0031));
        await runOn(testDatabaseUrl(), `ALTER ROLE ${b.role} NOBYPASSRLS`);
        const err = await pgError(() => applyAs(b.url, readMigration(MIGRATION)));
        expect(err, `(b) ${MIGRATION} as ${b.role} without BYPASSRLS`).toMatchObject({
          code: "P0001",
          message: expect.stringContaining(b.role),
        });
        expect(
          {
            table: (await b.db.query(`SELECT to_regclass('public.${BANK_INVOICES}')::text AS t`))[0].t,
            actor: (await b.db.query(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'subscription_events' AND column_name = 'actor'`))[0].n,
          },
          "(b) nothing was built",
        ).toEqual({ table: null, actor: 0 });
      }),
    ONE_SERVER_MS * 2,
  );

  it(
    "T2: the two tables, the actor column, the replaced subscription_record and the two new functions have the shapes the spec gives",
    () =>
      withCleanup(async (defer) => {
        // A template copy, no server. On main the tables are missing, so the
        // first column read finds none.
        const db = await bankWorld(defer, "t2", [trialing("kt")], ["kt"]);
        await setClock(db, D(0));
        expect(
          (await db.query(`SELECT to_regclass('public.subscription_invoices')::text AS t`))[0].t,
          "control: 0022's invoice table exists",
        ).toBe("subscription_invoices");

        // (a) Columns and types.
        expect(await columnsOf(db, BANK_INVOICES), "(a) subscription_bank_invoices columns").toEqual([
          col("invoice_number", "integer"),
          col("clinic_id", "text"),
          col("kind", "text"),
          col("plan_code", "text"),
          col("plan_version", "integer"),
          col("seats", "integer"),
          col("issued_by", "text"),
          col("created_at", "timestamp with time zone"),
        ]);
        expect(await columnsOf(db, BANK_TRANSFERS), "(a) subscription_bank_transfers columns").toEqual([
          col("attempt_id", "bigint"),
          col("invoice_number", "integer"),
          col("clinic_id", "text"),
          col("received_on", "date"),
          col("recorded_by", "text"),
          col("created_at", "timestamp with time zone"),
        ]);

        // Keys.
        const keys = await db.query(
          `SELECT c.conrelid::regclass::text AS tbl, c.contype::text AS contype, c.conname::text AS conname, ${attrNames("conkey", "conrelid")} AS cols
           FROM pg_constraint c WHERE c.contype IN ('p', 'u') AND c.conrelid = ANY(${REGCLASSES}) ORDER BY 1, 2, 3`,
        );
        expect(
          keys.map((k) => `${k.tbl}: ${k.contype} ${(k.cols as string[]).join(",")}${k.contype === "u" ? ` ${k.conname}` : ""}`),
          "(a) primary and unique keys",
        ).toEqual([
          `${BANK_INVOICES}: p invoice_number`,
          `${BANK_TRANSFERS}: p attempt_id`,
          `${BANK_TRANSFERS}: u invoice_number subscription_bank_transfers_invoice_number_key`,
        ]);
        const fks = await db.query(
          `SELECT c.conrelid::regclass::text AS tbl, ${attrNames("conkey", "conrelid")} AS cols, c.confrelid::regclass::text AS ref,
                  ${attrNames("confkey", "confrelid")} AS ref_cols, c.confupdtype::text AS up, c.confdeltype::text AS del
           FROM pg_constraint c WHERE c.contype = 'f' AND c.conrelid = ANY(${REGCLASSES})`,
        );
        expect(
          fks.map((f) => `${f.tbl}(${(f.cols as string[]).join(", ")}) → ${f.ref}(${(f.ref_cols as string[]).join(", ")}) ${f.up}${f.del}`).sort(),
          "(a) foreign keys, with no ON DELETE or ON UPDATE action",
        ).toEqual(
          [
            `${BANK_INVOICES}(clinic_id) → clinics(id) aa`,
            `${BANK_INVOICES}(invoice_number, clinic_id) → subscription_invoices(number, clinic_id) aa`,
            `${BANK_INVOICES}(plan_code, plan_version) → plans(code, version) aa`,
            `${BANK_TRANSFERS}(attempt_id) → subscription_invoice_attempts(id) aa`,
            `${BANK_TRANSFERS}(clinic_id) → clinics(id) aa`,
            `${BANK_TRANSFERS}(invoice_number) → ${BANK_INVOICES}(invoice_number) aa`,
            `${BANK_TRANSFERS}(invoice_number, clinic_id) → subscription_invoices(number, clinic_id) aa`,
          ].sort(),
        );

        // The named CHECKs.
        const checks = await db.query(
          `SELECT conrelid::regclass::text AS tbl, conname::text AS conname FROM pg_constraint WHERE contype = 'c' AND conrelid = ANY(${REGCLASSES}) ORDER BY 1, 2`,
        );
        expect(
          checks.filter((c) => c.tbl === BANK_INVOICES).map((c) => c.conname),
          "(a) the CHECKs on subscription_bank_invoices",
        ).toEqual([`${BANK_INVOICES}_issued_by_check`, `${BANK_INVOICES}_kind_check`, `${BANK_INVOICES}_plan_code_check`, `${BANK_INVOICES}_seats_check`]);
        expect(checks.filter((c) => c.tbl === BANK_TRANSFERS).length, "(a) subscription_bank_transfers has one CHECK, for recorded_by").toBe(1);

        // Row security: ENABLE and FORCE, and one clinic_isolation policy FOR ALL
        // that reads exactly as 0022's invoice policy does.
        const rls = await db.query(
          `SELECT c.relname::text AS tbl, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c WHERE c.oid = ANY(${REGCLASSES}) ORDER BY 1`,
        );
        expect(rls, "(a) ENABLE and FORCE row-level security").toEqual([
          { tbl: BANK_INVOICES, relrowsecurity: true, relforcerowsecurity: true },
          { tbl: BANK_TRANSFERS, relrowsecurity: true, relforcerowsecurity: true },
        ]);
        const policies = await db.query(
          `SELECT tablename::text AS tbl, policyname::text, cmd::text, qual, with_check FROM pg_policies
           WHERE schemaname = 'public' AND tablename IN ('subscription_invoices', '${BANK_INVOICES}', '${BANK_TRANSFERS}') ORDER BY 1`,
        );
        const policyOf = (tbl: string) => policies.filter((p) => p.tbl === tbl).map((p) => ({ policyname: p.policyname, cmd: p.cmd, qual: p.qual, with_check: p.with_check }));
        expect(policyOf(BANK_INVOICES), "(a) one policy on subscription_bank_invoices, as 0022's").toEqual(policyOf("subscription_invoices"));
        expect(policyOf(BANK_TRANSFERS), "(a) one policy on subscription_bank_transfers, as 0022's").toEqual(policyOf("subscription_invoices"));

        // Triggers: payments_refuse on UPDATE or DELETE per row, and on TRUNCATE per statement.
        for (const t of NEW_TABLES) {
          expect(await db.query(TRIGGER_SQL, [`public.${t}`]), `(a) ${t}: triggers`).toEqual(REFUSE_TRIGGERS);
        }

        // Behaviour, on seeded rows.
        const inv = await issued(db, "kt", 4, 30000);
        const rec = await recorded(db, "kt", inv.invoice_number, 120000, "TRF-T2", riyadhDate(D(0)));
        const seededBank = await bankInvoiceOf(db, inv.invoice_number);
        const seededTransfer = await transferOf(db, inv.invoice_number);
        expect(seededBank, "(a) the seeded bank invoice").toMatchObject({ clinic_id: "kt", kind: "start", plan_code: "enterprise", plan_version: 1, seats: 4, issued_by: BY });
        expect(seededTransfer, "(a) the seeded transfer").toMatchObject({ attempt_id: rec.attempt_id, invoice_number: inv.invoice_number, clinic_id: "kt" });
        for (const t of NEW_TABLES) {
          expect((await pgError(() => db.query(`UPDATE ${t} SET clinic_id = clinic_id WHERE invoice_number = $1`, [inv.invoice_number])))?.code, `(a) UPDATE of a ${t} row`).toBe("55000");
          expect((await pgError(() => db.query(`DELETE FROM ${t} WHERE invoice_number = $1`, [inv.invoice_number])))?.code, `(a) DELETE of a ${t} row`).toBe("55000");
        }
        expect((await pgError(() => db.query(`TRUNCATE ${BANK_TRANSFERS}`)))?.code, "(a) TRUNCATE of the transfers").toBe("55000");
        expect((await pgError(() => db.query(`TRUNCATE ${BANK_INVOICES}`)))?.code, "(a) a plain TRUNCATE of the bank invoices fails first: the transfers reference it").toBe("0A000");
        expect((await pgError(() => db.query(`TRUNCATE ${BANK_INVOICES} CASCADE`)))?.code, "(a) TRUNCATE ... CASCADE of the bank invoices").toBe("55000");

        // Each named CHECK, violated alone. The control row breaks nothing but
        // the foreign keys (its invoice doesn't exist), so each CHECK fires first.
        const ghost = inv.invoice_number + 1000;
        const insertBank = (o: { kind?: string; plan?: string; seats?: number; by?: string }) =>
          db.query(
            `INSERT INTO ${BANK_INVOICES}(invoice_number, clinic_id, kind, plan_code, plan_version, seats, issued_by, created_at)
             VALUES ($1, 'kt', $2, $3, 1, $4, $5, now())`,
            [ghost, o.kind ?? "start", o.plan ?? "enterprise", o.seats ?? 4, o.by ?? BY],
          );
        expect((await pgError(() => insertBank({})))?.code, "(a) control: a valid-looking row fails only on its foreign key").toBe("23503");
        const violation = async (o: Parameters<typeof insertBank>[0]) => {
          const e = await pgError(() => insertBank(o));
          return `${e?.code} ${e?.constraint}`;
        };
        expect(await violation({ kind: "other" }), "(a) kind").toBe(`23514 ${BANK_INVOICES}_kind_check`);
        expect(await violation({ plan: "clinic" }), "(a) plan_code").toBe(`23514 ${BANK_INVOICES}_plan_code_check`);
        expect(await violation({ seats: 0 }), "(a) seats").toBe(`23514 ${BANK_INVOICES}_seats_check`);
        expect(await violation({ by: " " }), "(a) issued_by").toBe(`23514 ${BANK_INVOICES}_issued_by_check`);
        const insertTransfer = (by: string) =>
          db.query(`INSERT INTO ${BANK_TRANSFERS}(attempt_id, invoice_number, clinic_id, received_on, recorded_by, created_at) VALUES ($1, $2, 'kt', '2026-03-01', $3, now())`, [
            Number(rec.attempt_id) + 1000,
            ghost,
            by,
          ]);
        expect((await pgError(() => insertTransfer(BY)))?.code, "(a) control: a valid-looking transfer fails only on its foreign keys").toBe("23503");
        const blank = await pgError(() => insertTransfer(" "));
        expect({ code: blank?.code, named: blank?.constraint?.startsWith(`${BANK_TRANSFERS}_`) }, "(a) recorded_by").toEqual({ code: "23514", named: true });

        // No access for the app role.
        const privileges = await db.query(
          `SELECT x.tbl, bool_or(has_table_privilege('mada_app', to_regclass('public.' || x.tbl), p.priv)) AS any
           FROM unnest(ARRAY['${BANK_INVOICES}', '${BANK_TRANSFERS}']) x(tbl),
                unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p(priv) GROUP BY x.tbl ORDER BY 1`,
        );
        expect(privileges, "(a) mada_app has no privilege on either table").toEqual([
          { tbl: BANK_INVOICES, any: false },
          { tbl: BANK_TRANSFERS, any: false },
        ]);
        expect((await pgError(() => runTx(db.url, {}, [`SELECT count(*) FROM ${BANK_INVOICES}`])))?.code, "(a) mada_app reading a bank invoice").toBe("42501");

        // (b) subscription_events.actor. The control row has no actor, so it
        // is valid on main.
        const eventSql = (actor?: string) =>
          db.query(
            `INSERT INTO subscription_events(clinic_id, cause, old_values, new_values, db_role, at${actor === undefined ? "" : ", actor"})
             VALUES ('c1', 'payment', NULL, '{}'::jsonb, 'x', now()${actor === undefined ? "" : ", $1"})`,
            actor === undefined ? [] : [actor],
          );
        expect(await pgError(() => eventSql()), "(b) control: an event with no actor is valid").toBeNull();
        expect(
          await db.query(`SELECT a.attname::text AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS notnull FROM pg_attribute a
                          WHERE a.attrelid = 'public.subscription_events'::regclass AND a.attname = 'actor' AND NOT a.attisdropped`),
          "(b) actor is nullable text",
        ).toEqual([{ name: "actor", type: "text", notnull: false }]);
        const blankActor = await pgError(() => eventSql(" "));
        expect(`${blankActor?.code} ${blankActor?.constraint}`, "(b) a blank actor").toBe("23514 subscription_events_actor_check");

        // (c) subscription_record: 0018's body with exactly the three edits.
        const original = functionBody("0018_subscriptions.sql", "subscription_record");
        const edited = [
          ["INSERT INTO public.subscription_events(clinic_id, cause, old_values, new_values, db_role, at)", "INSERT INTO public.subscription_events(clinic_id, cause, old_values, new_values, db_role, at, actor)"],
          ["    clock_timestamp()", "    clock_timestamp(),"],
          ["    clock_timestamp(),", "    clock_timestamp(),\n    nullif(current_setting('mada.subscription_by', true), '')"],
        ].reduce((src, [from, to]) => replaceOnce(src, from, to), original);
        const record = (await functionsOf(db, ["subscription_record"]))[0];
        expect(
          { before: original.match(/^ {4}clock_timestamp\(\)$/gm)?.length, after: edited.match(/mada\.subscription_by/g)?.length },
          "(c) control: each anchor occurs once in 0018's body",
        ).toEqual({ before: 1, after: 1 });
        expect(record.prosrc, "(c) subscription_record's body is 0018's with the three edits").toBe(edited + "\n");
        expect(
          { prosecdef: record.prosecdef, lang: record.lang, volatility: record.volatility, proconfig: record.proconfig, public_may: record.public_may },
          "(c) subscription_record keeps its attributes: INVOKER, plpgsql, VOLATILE, search_path only, no PUBLIC execute",
        ).toEqual({ prosecdef: false, lang: "plpgsql", volatility: "v", proconfig: ["search_path=public, pg_temp"], public_may: false });

        // (d) The two new functions.
        const fns = await functionsOf(db, NEW_FUNCTIONS);
        expect(
          fns.map((f) => f.proname),
          "(d) exactly the two functions, one each",
        ).toEqual(NEW_FUNCTIONS);
        const byName = Object.fromEntries(fns.map((f) => [f.proname as string, f]));
        expect(byName.bank_invoice_issue.args, "(d) bank_invoice_issue's arguments").toBe("p_clinic_id text, p_seats integer, p_unit_halalas integer, p_by text");
        expect(byName.bank_transfer_record.args, "(d) bank_transfer_record's arguments").toBe(
          "p_clinic_id text, p_invoice_number integer, p_amount_halalas integer, p_reference text, p_received_on date, p_by text",
        );
        for (const f of fns) {
          expect(
            {
              prosecdef: f.prosecdef,
              lang: f.lang,
              volatility: f.volatility,
              result: f.result,
              proconfig: f.proconfig,
              app_may: f.app_may,
              public_may: f.public_may,
              grantees: f.non_owner_grantees,
            },
            `(d) ${f.proname}: INVOKER, plpgsql, VOLATILE, jsonb, search_path only, executable by neither PUBLIC nor mada_app`,
          ).toEqual({ prosecdef: false, lang: "plpgsql", volatility: "v", result: "jsonb", proconfig: ["search_path=public, pg_temp"], app_may: false, public_may: false, grantees: [] });
        }

        // (e) The bodies.
        const allTables = (await db.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`)).map((r) => r.tablename as string);
        const BARE_TABLE = new RegExp(`\\b(?:from|join|into|update)\\s+"?(?:${allTables.join("|")})\\b`, "i");
        const WRITES_FORBIDDEN = /(insert\s+into|update|delete\s+from|truncate)\s+(only\s+)?(public\.)?"?(clinics|seat_limit_events)\b/i;
        const bodyProblems = (src: string) => ({
          comment: /--/.test(src),
          bareTable: BARE_TABLE.test(src),
          handler: /^\s*EXCEPTION\b/im.test(src) || /\bWHEN\s+(OTHERS|SQLSTATE|[a-z]+_violation|no_data_found|raise_exception)\b/i.test(src),
          writesClinics: WRITES_FORBIDDEN.test(src),
          standaloneInvoices: /\binvoices\b/i.test(src),
          seatLimit: /seat_limit/i.test(src.replaceAll("mada.seat_limit_by", "")),
        });
        const clean = { comment: false, bareTable: false, handler: false, writesClinics: false, standaloneInvoices: false, seatLimit: false };
        expect(
          Object.fromEntries(fns.map((f) => [f.proname as string, bodyProblems(String(f.prosrc))])),
          "(e) function bodies",
        ).toEqual(Object.fromEntries(NEW_FUNCTIONS.map((n) => [n, clean])));
        expect(String(byName.bank_transfer_record.prosrc), "(e) bank_transfer_record names the three settings it saves and restores").toEqual(
          expect.stringMatching(/mada\.subscription_cause[\s\S]*mada\.subscription_by[\s\S]*mada\.seat_limit_by/),
        );
        // Negative control: planted strings go through the same checks.
        expect(
          {
            comment: bodyProblems("SELECT 1 -- note").comment,
            "bare table": bodyProblems("SELECT 1 FROM subscriptions s").bareTable,
            qualified: bodyProblems("SELECT 1 FROM public.subscriptions s").bareTable,
            handler: bodyProblems("BEGIN\nEXCEPTION\n  WHEN OTHERS THEN NULL;\nEND").handler,
            raise: bodyProblems("RAISE EXCEPTION 'x' USING ERRCODE = '22023'").handler,
            "write to clinics": bodyProblems("UPDATE public.clinics SET name = 'x'").writesClinics,
            "write to seat_limit_events": bodyProblems("INSERT INTO public.seat_limit_events(a) VALUES (1)").writesClinics,
            "standalone invoices": bodyProblems("SELECT 1 FROM public.invoices").standaloneInvoices,
            "subscription_invoices": bodyProblems("SELECT 1 FROM public.subscription_invoices").standaloneInvoices,
            seat_limit: bodyProblems("SELECT seat_limit").seatLimit,
            "seat_limit_by": bodyProblems("set_config('mada.seat_limit_by', 'x', true)").seatLimit,
          },
          "the planted strings are caught, the clean ones are not",
        ).toEqual({
          comment: true,
          "bare table": true,
          qualified: false,
          handler: true,
          raise: false,
          "write to clinics": true,
          "write to seat_limit_events": true,
          "standalone invoices": true,
          subscription_invoices: false,
          seat_limit: true,
          seat_limit_by: false,
        });
      }),
    ONE_SERVER_MS,
  );

  it(
    "T3: bank_invoice_issue for a trialing clinic issues a `start` invoice for the agreed seats and price, and changes only the invoice tables",
    () =>
      withCleanup(async (defer) => {
        // A template copy, no server. On main the call fails 42883.
        const db = await bankWorld(defer, "t3", [trialing("kt")], ["kt"]);
        await setClock(db, D(0));
        const before = await snapshot(db);
        const [answerRows, sameNow] = await runTxAll(db.ownerUrl, [
          { sql: ISSUE_SQL, params: ["kt", 4, 30000, BY] },
          `SELECT count(*)::int AS n FROM subscription_bank_invoices WHERE created_at = now()`,
        ]);
        const r = answerRows[0].r as Issued;
        const end = await periodEndOf(db, D(0));
        expect({ ...r, period_start: secs(r.period_start), period_end: secs(r.period_end) }, "the answer").toEqual({
          result: "issued",
          invoice_number: r.invoice_number,
          kind: "start",
          plan_version: 1,
          seats: 4,
          unit_halalas: 30000,
          total_halalas: 120000,
          period_start: secs(D(0)),
          period_end: end,
          voided: [],
        });
        expect(await invoiceOf(db, r.invoice_number), "the invoice").toMatchObject({
          status: "open",
          clinic_id: "kt",
          vat_rate: 0,
          vat: 0,
          subtotal: 120000,
          total: 120000,
          period_start: secs(D(0)),
          period_end: end,
        });
        expect(await linesOf(db, r.invoice_number), "its one line").toEqual([
          { line_no: 1, kind: "seats", description: SEAT_LINE(ENTERPRISE_NAME_AR), quantity: 4, unit: 30000, amount: 120000 },
        ]);
        expect(await bankInvoiceOf(db, r.invoice_number), "the bank invoice row").toEqual({
          invoice_number: r.invoice_number,
          clinic_id: "kt",
          kind: "start",
          plan_code: "enterprise",
          plan_version: 1,
          seats: 4,
          issued_by: BY,
          has_created_at: true,
        });
        expect(sameNow[0].n, "created_at is the transaction's now()").toBe(1);
        expect(
          Object.keys(changedTables(before, await snapshot(db))).sort(),
          "only the invoice, its lines and the bank invoice change: not the subscription, not its history",
        ).toEqual(["subscription_bank_invoices", "subscription_invoice_lines", "subscription_invoices"]);
      }),
    ONE_SERVER_MS,
  );

  it(
    "T4: bank_invoice_issue for an active enterprise clinic issues a `renewal` invoice from the period end on its own plan version, and a second issue voids the first",
    () =>
      withCleanup(async (defer) => {
        // A template copy, no server. On main the call fails 42883.
        const db = await bankWorld(defer, "t4", [enterprise("ke")], ["ke"]);
        await retireEnterpriseV1(db, { min: 1, max: 9999 });
        await setClock(db, D(-5));
        const periodEnd = await periodEndOf(db, E_ISO);
        const subBefore = await subOf(db, "ke");

        const before = await snapshot(db);
        const first = await issued(db, "ke", 3, 14000);
        expect(
          { ...first, period_start: secs(first.period_start), period_end: secs(first.period_end) },
          "the first issue",
        ).toEqual({
          result: "issued",
          invoice_number: first.invoice_number,
          kind: "renewal",
          plan_version: 1,
          seats: 3,
          unit_halalas: 14000,
          total_halalas: 42000,
          period_start: secs(E_ISO),
          period_end: periodEnd,
          voided: [],
        });
        expect(await bankInvoiceOf(db, first.invoice_number), "its bank invoice row").toMatchObject({ kind: "renewal", plan_code: "enterprise", plan_version: 1, seats: 3 });
        expect(await invoiceOf(db, first.invoice_number), "its invoice").toMatchObject({ status: "open", period_start: secs(E_ISO), period_end: periodEnd, total: 42000 });
        expect(
          Object.keys(changedTables(before, await snapshot(db))).sort(),
          "the first issue changes only the invoice tables",
        ).toEqual(["subscription_bank_invoices", "subscription_invoice_lines", "subscription_invoices"]);
        expect(await subOf(db, "ke"), "the subscription is untouched").toEqual(subBefore);

        const second = await issued(db, "ke", 5, 15000);
        expect({ kind: second.kind, version: second.plan_version, total: second.total_halalas, voided: second.voided }, "the second issue").toEqual({
          kind: "renewal",
          version: 1,
          total: 75000,
          voided: [first.invoice_number],
        });
        expect(await invoiceOf(db, first.invoice_number), "the first invoice is void, with the reason").toMatchObject({
          status: "void",
          void_reason: VOID_REASON,
          has_voided_at: true,
        });
        expect((await invoiceOf(db, second.invoice_number)).status, "the second is open").toBe("open");
        expect(
          (await db.query(`SELECT number::int AS n FROM subscription_invoices WHERE clinic_id = 'ke' AND status = 'open' ORDER BY 1`)).map((x) => x.n),
          "the second is the clinic's only open invoice",
        ).toEqual([second.invoice_number]);
      }),
    ONE_SERVER_MS,
  );

  it(
    "T5: bank_invoice_issue refuses an unknown clinic, a missing plan, seats out of range, a clinic that can't take one, a payment in progress, bad arguments and an amount that overflows, each writing nothing",
    () =>
      withCleanup(async (defer) => {
        // Template copies, no server. On main every call fails 42883.
        const db = await bankWorld(
          defer,
          "t5a",
          [
            trialing("kt"),
            active("kv", { token: false, end: at(E_ISO) }),
            { id: "kp", status: "past_due", plan: "v2", seats: 2, end: at(E_ISO), token: false },
            { id: "kx", status: "cancelled", token: false },
            trialing("kq"),
            trialing("kq2"),
          ],
          ["kq", "kq2"],
        );
        await setClock(db, D(0));

        expect(await noWrite(db, "unknown clinic", () => issue(db, "nope", 3, 1000)), "unknown clinic").toEqual({ result: "unknown_clinic" });
        for (const [clinic, status] of [["kv", "active"], ["kp", "past_due"], ["kx", "cancelled"]] as const) {
          expect(await noWrite(db, `${clinic} not allowed`, () => issue(db, clinic, 3, 1000)), `${clinic}: ${status} on another plan`).toEqual({
            result: "not_allowed",
            status,
          });
        }

        // A pending card checkout started 5 minutes before the clock is in
        // progress; the control, 20 minutes before, is not, and its invoice is voided.
        const recent = await seedCheckout(db, "kq", D(0, { min: -5 }));
        expect(await noWrite(db, "payment in progress", () => issue(db, "kq", 3, 1000)), "a checkout started 5 minutes ago").toEqual({ result: "payment_in_progress" });
        const old = await seedCheckout(db, "kq2", D(0, { min: -20 }));
        const control = await issued(db, "kq2", 3, 1000);
        expect(control.voided, "control: a checkout started 20 minutes ago is voided and the issue goes through").toEqual([old]);
        expect(await invoiceOf(db, old), "the old checkout invoice").toMatchObject({ status: "void", void_reason: VOID_REASON });
        expect((await invoiceOf(db, recent)).status, "the recent checkout invoice is still open").toBe("open");

        // Arguments.
        const bad: [string, [string | null, number | null, number | null, string | null]][] = [
          ["a NULL clinic", [null, 3, 1000, BY]],
          ["a blank clinic", [" ", 3, 1000, BY]],
          ["NULL seats", ["kt", null, 1000, BY]],
          ["NULL unit", ["kt", 3, null, BY]],
          ["a NULL by", ["kt", 3, 1000, null]],
          ["a blank by", ["kt", 3, 1000, "  "]],
          ["seats 0", ["kt", 0, 1000, BY]],
          ["unit 0", ["kt", 3, 0, BY]],
        ];
        for (const [label, [c, s, u, by]] of bad) {
          const err = await noWriteErr(db, label, () => issue(db, c, s, u, by));
          expect(err?.code, label).toBe("22023");
        }
        const overflow = await noWriteErr(db, "overflow", () => issue(db, "kt", 9999, 999999999));
        expect(overflow?.code, "9999 seats at 999999999").toBe("22003");

        // No active enterprise version.
        const noPlan = await bankWorld(defer, "t5b", [trialing("kt")]);
        await retireEnterpriseV1(noPlan);
        await setClock(noPlan, D(0));
        expect(await noWrite(noPlan, "no plan", () => issue(noPlan, "kt", 3, 1000)), "enterprise v1 retired and no v2").toEqual({ result: "no_plan" });

        // Seats outside the active version's range.
        const range = await bankWorld(defer, "t5c", [trialing("kt")]);
        await retireEnterpriseV1(range, { min: 2, max: 50 });
        await setClock(range, D(0));
        for (const seats of [1, 51]) {
          expect(await noWrite(range, `seats ${seats}`, () => issue(range, "kt", seats, 1000)), `${seats} seats`).toEqual({ result: "seats_out_of_range", min: 2, max: 50 });
        }
        const zero = await noWriteErr(range, "seats 0", () => issue(range, "kt", 0, 1000));
        expect(zero?.code, "0 seats").toBe("22023");
        expect((await issued(range, "kt", 2, 1000)).plan_version, "control: 2 seats is in range, on v2").toBe(2);
      }),
    ONE_SERVER_MS * 2,
  );

  it(
    "T6: bank_invoice_issue voids every open invoice of the clinic, so renewal_pay_begin then finds nothing",
    () =>
      withCleanup(async (defer) => {
        // A template copy, no server. On main the control passes and the issue fails 42883.
        const db = await bankWorld(defer, "t6", [{ id: "kr", status: "read_only", plan: "v2", seats: 3, end: at(E_ISO), token: false }], ["kr"]);
        await setClock(db, D(15));
        const renewal = await seedRenewal(db, "kr");
        const checkout = await seedCheckout(db, "kr", D(15, { h: -1 }));
        expect((await payBegin(db, "kr", ownerOf("kr"))).result, "control: before the issue the owner can pay the renewal invoice").toBe("ready");

        const r = await issued(db, "kr", 3, 20000);
        expect(r.kind, "a read_only clinic gets a `start` invoice").toBe("start");
        expect(r.voided, "both open invoices are voided, in ascending order").toEqual([renewal, checkout]);
        for (const n of [renewal, checkout]) {
          expect(await invoiceOf(db, n), `invoice ${n}`).toMatchObject({ status: "void", void_reason: VOID_REASON, has_voided_at: true });
        }
        expect((await payBegin(db, "kr", ownerOf("kr"))).result, "renewal_pay_begin finds nothing").toBe("nothing_due");
      }),
    ONE_SERVER_MS,
  );

  it(
    "T7: bank_transfer_record for a `start` invoice has the same effect as a card payment, and no card or token is saved",
    () =>
      withCleanup(async (defer) => {
        // A template copy, no server. On main the control passes and the record fails 42883.
        const db = await bankWorld(defer, "t7", [trialing("kt"), trialing("kc")], ["kt", "kc"]);
        await setClock(db, D(0));

        // The control: a card clinic through checkout_record and checkout_paid.
        const cardEvents = await maxEventId(db);
        const card = await cardStart(db, "kc", 3);
        expect(await cardPaid(db, card.pay, card.amount), "control: checkout_paid").toBe("activated");
        expect(await paidEffect(db, "kc", card.invoice, cardEvents), "control: a card payment's effect").toEqual(PAID_EFFECT);

        // The bank transfer.
        const inv = await issued(db, "kt", 4, 30000);
        const eventsBefore = await maxEventId(db);
        const seatEventsBefore = await maxSeatEventId(db);
        const before = await snapshot(db);
        const r = await recorded(db, "kt", inv.invoice_number, 120000, "TRF-001", riyadhDate(D(0)));
        const attempts = await attemptsOn(db, inv.invoice_number);
        expect({ ...r, period_start: secs(r.period_start), period_end: secs(r.period_end) }, "the answer").toEqual({
          result: "recorded",
          attempt_id: attempts[0]?.id,
          invoice_number: inv.invoice_number,
          kind: "start",
          period_start: secs(inv.period_start),
          period_end: secs(inv.period_end),
        });
        expect(attempts, "the attempt").toEqual([
          {
            id: r.attempt_id,
            method: "bank_transfer",
            reference: "TRF-001",
            amount: 120000,
            status: "succeeded",
            failure_code: null,
            started_at: D(0),
            finished_at: D(0),
          },
        ]);
        expect(await transferOf(db, inv.invoice_number), "the transfer row").toEqual({
          attempt_id: r.attempt_id,
          invoice_number: inv.invoice_number,
          clinic_id: "kt",
          received_on: riyadhDate(D(0)),
          recorded_by: BY,
          has_created_at: true,
        });
        expect(await paidEffect(db, "kt", inv.invoice_number, eventsBefore), "the same effect as a card payment").toEqual(PAID_EFFECT);
        expect(await subOf(db, "kt"), "the subscription").toEqual({
          status: "active",
          plan_code: "enterprise",
          plan_version: 1,
          seats: 4,
          price_override: 30000,
          period_start: secs(inv.period_start),
          period_end: secs(inv.period_end),
          reason: null,
        });
        expect(await seatLimitOf(db, "kt"), "seat_limit follows the seats").toBe(4);
        expect(await seatEventsAfter(db, "kt", seatEventsBefore), "its seat-limit event").toEqual([{ old_limit: 3, new_limit: 4, actor: BY, source: "payment" }]);
        expect(await eventsAfter(db, "kt", eventsBefore), "exactly one new history row").toEqual([
          { id: expect.any(Number), cause: "payment", actor: BY, old_status: "trialing", new_status: "active" },
        ]);
        expect(await cardRowsOf(db, "kt"), "no card and no token").toEqual({ cards: 0, tokens: 0 });
        expect(Object.keys(changedTables(before, await snapshot(db))).sort(), "the tables a payment changes, and no others").toEqual([
          "clinics",
          "seat_limit_events",
          "subscription_bank_transfers",
          "subscription_events",
          "subscription_invoice_attempts",
          "subscription_invoices",
          "subscriptions",
        ]);
      }),
    ONE_SERVER_MS,
  );

  it(
    "T8: bank_transfer_record for a `renewal` invoice advances the period, prepaid, past_due or read_only",
    () =>
      withCleanup(async (defer) => {
        // A template copy, no server. On main the call fails 42883.
        const cases: { tag: string; status: "active" | "past_due"; issueAt: string; later?: "read_only"; recordAt: string }[] = [
          { tag: "a", status: "active", issueAt: D(-1), recordAt: D(-1) },
          { tag: "b", status: "past_due", issueAt: D(3), recordAt: D(3) },
          { tag: "c", status: "past_due", issueAt: D(3), later: "read_only", recordAt: D(15) },
        ];
        for (const c of cases) {
          const db = await bankWorld(defer, `t8${c.tag}`, [enterprise("ke", c.status)], ["ke"]);
          await setClock(db, c.issueAt);
          const inv = await issued(db, "ke", 5, 15000);
          expect(inv.kind, `(${c.tag}) a renewal invoice`).toBe("renewal");
          if (c.later !== undefined) await founder(db, "ke", `status = '${c.later}'`);
          await setClock(db, c.recordAt);
          const eventsBefore = await maxEventId(db);
          const seatEventsBefore = await maxSeatEventId(db);
          const r = await recorded(db, "ke", inv.invoice_number, 75000, `TRF-8${c.tag}`, riyadhDate(c.recordAt));
          expect(r, `(${c.tag}) the answer`).toMatchObject({ result: "recorded", invoice_number: inv.invoice_number, kind: "renewal" });
          expect(await subOf(db, "ke"), `(${c.tag}) the subscription`).toEqual({
            status: "active",
            plan_code: "enterprise",
            plan_version: 1,
            seats: 5,
            price_override: 15000,
            period_start: secs(E_ISO),
            period_end: await periodEndOf(db, E_ISO),
            reason: REASON,
          });
          expect(await paidEffect(db, "ke", inv.invoice_number, eventsBefore), `(${c.tag}) the same effect as a card payment`).toEqual(PAID_EFFECT);
          expect(await seatLimitOf(db, "ke"), `(${c.tag}) seat_limit`).toBe(5);
          expect(await seatEventsAfter(db, "ke", seatEventsBefore), `(${c.tag}) its seat-limit event`).toEqual([{ old_limit: 3, new_limit: 5, actor: BY, source: "payment" }]);
          expect(
            (await eventsAfter(db, "ke", eventsBefore)).map((e) => ({ cause: e.cause, actor: e.actor })),
            `(${c.tag}) the history`,
          ).toEqual([{ cause: "payment", actor: BY }]);
        }
      }),
    ONE_SERVER_MS * 3,
  );

  it(
    "T9: an invoice can't be paid twice: already_paid, void, the schema's UNIQUE, and two connections racing",
    () =>
      withCleanup(async (defer) => {
        // A template copy, no server. On main the first call fails 42883.
        const db = await bankWorld(defer, "t9", [trialing("kt"), trialing("kd"), enterprise("ke")], ["kt", "kd", "ke"]);
        await setClock(db, D(0));
        const day = riyadhDate(D(0));

        // (a) A second record with another reference.
        const inv = await issued(db, "kt", 4, 30000);
        await recorded(db, "kt", inv.invoice_number, 120000, "TRF-9A", day);
        expect(await noWrite(db, "(a)", () => recordBank(db, "kt", inv.invoice_number, 120000, "TRF-9A2", day)), "(a) a second record").toEqual({ result: "already_paid" });

        // (b) A record on the voided first invoice.
        const first = await issued(db, "ke", 3, 14000);
        const second = await issued(db, "ke", 5, 15000);
        expect(second.voided, "(b) control: the second issue voids the first").toEqual([first.invoice_number]);
        expect(await noWrite(db, "(b)", () => recordBank(db, "ke", first.invoice_number, 42000, "TRF-9B", day)), "(b) a record on a void invoice").toEqual({ result: "void" });

        // (c) Admin inserting a second transfer row for the paid invoice.
        const extra = (
          await db.query(
            `INSERT INTO subscription_invoice_attempts(invoice_number, clinic_id, method, reference, amount_halalas, status, started_at, finished_at)
             VALUES ($1, 'kt', 'bank_transfer', 'TRF-9C', 120000, 'succeeded', now(), now()) RETURNING id::int AS id`,
            [inv.invoice_number],
          )
        )[0];
        const dup = await pgError(() =>
          db.query(`INSERT INTO subscription_bank_transfers(attempt_id, invoice_number, clinic_id, received_on, recorded_by, created_at) VALUES ($1, $2, 'kt', $3, 'x', now())`, [
            extra.id,
            inv.invoice_number,
            day,
          ]),
        );
        expect(`${dup?.code} ${dup?.constraint}`, "(c) a second transfer for one invoice").toBe("23505 subscription_bank_transfers_invoice_number_key");

        // (d) Two connections, one invoice, different references.
        const kd = await issued(db, "kd", 2, 10000);
        const eventsBefore = await maxEventId(db);
        const holder = await clientOn(db.ownerUrl, defer);
        const waiter = await clientOn(db.ownerUrl, defer);
        await holder.query("BEGIN");
        const winner = (await holder.query(RECORD_SQL, ["kd", kd.invoice_number, 20000, "TRF-9D1", day, BY])).rows[0].r as Ans;
        expect(winner.result, "(d) the first connection records").toBe("recorded");
        const pidWaiter = await backendPid(waiter);
        const pending = startOn(waiter, RECORD_SQL, ["kd", kd.invoice_number, 20000, "TRF-9D2", day, BY]);
        expect(await lockWait(db, pidWaiter), "(d) the second connection waits").toMatchObject({ wait_event_type: "Lock" });
        await holder.query("COMMIT");
        const loser = await pending;
        expect("rows" in loser ? loser.rows[0].r : loser, "(d) the second connection's answer").toEqual({ result: "already_paid" });
        expect((await attemptsOn(db, kd.invoice_number)).map((x) => x.reference), "(d) one attempt").toEqual(["TRF-9D1"]);
        expect(Number((await db.query(`SELECT count(*)::int AS n FROM subscription_bank_transfers WHERE invoice_number = $1`, [kd.invoice_number]))[0].n), "(d) one transfer").toBe(1);
        expect((await eventsAfter(db, "kd", eventsBefore)).length, "(d) one history row").toBe(1);
      }),
    ONE_SERVER_MS,
  );

  it(
    "T10: the amount must equal the invoice total: total - 1, total + 1 and half of it are refused, 0 and -1 raise 22023, and the total is recorded",
    () =>
      withCleanup(async (defer) => {
        // A template copy, no server. On main the issue fails 42883.
        const db = await bankWorld(defer, "t10", [trialing("kt")], ["kt"]);
        await setClock(db, D(0));
        const day = riyadhDate(D(0));
        const inv = await issued(db, "kt", 4, 30000);
        const total = inv.total_halalas;
        for (const amount of [total - 1, total + 1, total / 2]) {
          expect(await noWrite(db, `amount ${amount}`, () => recordBank(db, "kt", inv.invoice_number, amount, "TRF-10", day)), `amount ${amount}`).toEqual({
            result: "amount_mismatch",
            total_halalas: total,
          });
        }
        for (const amount of [0, -1]) {
          const err = await noWriteErr(db, `amount ${amount}`, () => recordBank(db, "kt", inv.invoice_number, amount, "TRF-10", day));
          expect(err?.code, `amount ${amount}`).toBe("22023");
        }
        expect((await recordBank(db, "kt", inv.invoice_number, total, "TRF-10", day)).result, "control: the total").toBe("recorded");
      }),
    ONE_SERVER_MS,
  );

  it(
    "T11: bank_transfer_record refuses an unknown clinic or invoice, a used reference, a future date, an expired invoice, a clinic the invoice no longer applies to and a retired plan, each writing nothing",
    () =>
      withCleanup(async (defer) => {
        // Template copies, no server. On main the first call fails 42883.
        const db = await bankWorld(
          defer,
          "t11a",
          [trialing("ka"), trialing("kb"), { id: "kr", status: "read_only", plan: "v2", seats: 3, end: at(E_ISO), token: false }, trialing("kn"), enterprise("ke"), trialing("kx")],
          ["kr"],
        );
        await setClock(db, D(0));
        const day = riyadhDate(D(0));

        const ka = await issued(db, "ka", 2, 10000);
        const kb = await issued(db, "kb", 2, 10000);
        await recorded(db, "kb", kb.invoice_number, 20000, "TRF-11R", day);
        const kr = await seedRenewal(db, "kr");
        const kn = await issued(db, "kn", 3, 10000);
        const ke = await issued(db, "ke", 3, 14000);
        const kx = await issued(db, "kx", 2, 10000);

        expect(await noWrite(db, "unknown clinic", () => recordBank(db, "nope", ka.invoice_number, 20000, "TRF-11", day)), "unknown clinic").toEqual({ result: "unknown_clinic" });
        for (const [label, number] of [
          ["another clinic's invoice", kb.invoice_number],
          ["this clinic's card renewal invoice", kr],
          ["a number that doesn't exist", 999999],
        ] as const) {
          const clinic = label === "this clinic's card renewal invoice" ? "kr" : "ka";
          expect(await noWrite(db, label, () => recordBank(db, clinic, number, 20000, "TRF-11", day)), label).toEqual({ result: "unknown_invoice" });
        }
        expect(await noWrite(db, "reference used", () => recordBank(db, "ka", ka.invoice_number, 20000, "TRF-11R", day)), "a reference recorded at another clinic").toEqual({
          result: "reference_used",
        });
        expect(await noWrite(db, "future", () => recordBank(db, "ka", ka.invoice_number, 20000, "TRF-11F", riyadhDate(D(0), 1))), "Riyadh tomorrow").toEqual({
          result: "received_in_future",
        });

        // The kind rules.
        await founder(db, "kn", `status = 'active', plan_code = 'clinic', plan_version = 2, price_per_seat_override_halalas = NULL, current_period_start = ${at(E_ISO)}, current_period_end = ${at(D(31))}`);
        expect(await noWrite(db, "start not applicable", () => recordBank(db, "kn", kn.invoice_number, 30000, "TRF-11N", day)), "a start invoice for a clinic made active on v2").toEqual({
          result: "not_applicable",
          status: "active",
        });
        await founder(db, "ke", `current_period_end = ${at(D(40))}`);
        expect(await noWrite(db, "renewal not applicable", () => recordBank(db, "ke", ke.invoice_number, 42000, "TRF-11E", day)), "a renewal invoice after the period end moved").toEqual({
          result: "not_applicable",
          status: "active",
        });

        // Expired: the clock moves past the invoice's end.
        await setClock(db, D(32));
        expect(await noWrite(db, "expired", () => recordBank(db, "kx", kx.invoice_number, 20000, "TRF-11X", riyadhDate(D(32)))), "the clock after the invoice's end").toEqual({
          result: "expired",
        });

        // A retired plan, in its own copy.
        const retired = await bankWorld(defer, "t11b", [trialing("kt")], ["kt"]);
        await setClock(retired, D(0));
        const inv = await issued(retired, "kt", 2, 10000);
        await retireEnterpriseV1(retired);
        expect(await noWrite(retired, "plan retired", () => recordBank(retired, "kt", inv.invoice_number, 20000, "TRF-11P", day)), "a start invoice on a version retired since").toEqual({
          result: "plan_retired",
        });
      }),
    ONE_SERVER_MS * 2,
  );

  it(
    "T12: a recorded transfer names who ran it in the history, leaves the caller's three settings as they were, and every other writer leaves actor NULL",
    () =>
      withCleanup(async (defer) => {
        // A template copy, no server. On main (a) fails 42883 and (c) fails
        // 42703: there is no actor column.
        const db = await bankWorld(defer, "t12", [trialing("kt"), enterprise("ke"), trialing("kb"), trialing("kc"), active("kj", { token: false, end: at(E_ISO) })], ["kt", "ke", "kb", "kc"]);
        await setClock(db, D(0));
        const day = riyadhDate(D(0));

        // (a) The events of a start and a renewal record name the by value.
        const t = await issued(db, "kt", 4, 30000, "محمد");
        const tBefore = await maxEventId(db);
        await recorded(db, "kt", t.invoice_number, 120000, "TRF-12A", day, "محمد");
        expect((await eventsAfter(db, "kt", tBefore)).map((e) => ({ cause: e.cause, actor: e.actor })), "(a) start").toEqual([{ cause: "payment", actor: "محمد" }]);
        const e = await issued(db, "ke", 5, 15000, "سالم");
        const eBefore = await maxEventId(db);
        await recorded(db, "ke", e.invoice_number, 75000, "TRF-12B", day, "سالم");
        expect((await eventsAfter(db, "ke", eBefore)).map((x) => ({ cause: x.cause, actor: x.actor })), "(a) renewal").toEqual([{ cause: "payment", actor: "سالم" }]);

        // (b) Within one transaction the caller's three settings survive.
        const b = await issued(db, "kb", 2, 10000);
        const bBefore = await maxEventId(db);
        const [, answer, settings] = await runTxAll(db.ownerUrl, [
          `SELECT set_config('mada.subscription_cause', 'founder', true), set_config('mada.subscription_by', 's1', true), set_config('mada.seat_limit_by', 's2', true)`,
          { sql: RECORD_SQL, params: ["kb", b.invoice_number, 20000, "TRF-12C", day, BY] },
          `SELECT current_setting('mada.subscription_cause', true) AS cause, current_setting('mada.subscription_by', true) AS by, current_setting('mada.seat_limit_by', true) AS seat_by`,
        ]);
        expect(answer[0].r, "(b) the record").toMatchObject({ result: "recorded" });
        expect(settings[0], "(b) the three settings afterwards").toEqual({ cause: "founder", by: "s1", seat_by: "s2" });
        expect((await eventsAfter(db, "kb", bBefore)).map((x) => ({ cause: x.cause, actor: x.actor })), "(b) the event is the payment's own").toEqual([{ cause: "payment", actor: BY }]);

        // (c) Every other writer leaves actor NULL.
        const cBefore = await maxEventId(db);
        const card = await cardStart(db, "kc", 3);
        expect(await cardPaid(db, card.pay, card.amount), "(c) control: the card activation").toBe("activated");
        expect((await eventsAfter(db, "kc", cBefore)).map((x) => ({ cause: x.cause, actor: x.actor })), "(c) a checkout_paid activation").toEqual([{ cause: "payment", actor: null }]);
        const jBefore = await maxEventId(db);
        await runTx(db.ownerUrl, {}, [
          `SELECT set_config('mada.subscription_cause', 'scheduled_job', true)`,
          `UPDATE subscriptions SET status = 'past_due' WHERE clinic_id = 'kj'`,
        ]);
        expect((await eventsAfter(db, "kj", jBefore)).map((x) => ({ cause: x.cause, actor: x.actor })), "(c) the job's change").toEqual([{ cause: "scheduled_job", actor: null }]);
        const fBefore = await maxEventId(db);
        await founder(db, "kj", `seats = 4`);
        expect((await eventsAfter(db, "kj", fBefore)).map((x) => ({ cause: x.cause, actor: x.actor })), "(c) a founder SQL edit").toEqual([{ cause: "founder", actor: null }]);
        const nBefore = await maxEventId(db);
        await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('kn12', 'عيادة جديدة', $1)`, [CREATED_AT]);
        expect((await eventsAfter(db, "kn12", nBefore)).map((x) => ({ cause: x.cause, actor: x.actor })), "(c) a new clinic").toEqual([{ cause: "clinic_created", actor: null }]);
      }),
    ONE_SERVER_MS,
  );

  it(
    "T13: renewal_paid, renewal_declined and webhook_receive never act on a bank attempt",
    () =>
      withCleanup(async (defer) => {
        // A template copy, no server. On main no bank attempt can be made:
        // the issue fails 42883.
        const db = await bankWorld(defer, "t13", [trialing("kt")], ["kt"]);
        await setClock(db, D(0));
        const inv = await issued(db, "kt", 4, 30000);
        const r = await recorded(db, "kt", inv.invoice_number, 120000, "TRF-13", riyadhDate(D(0)));
        const attempt = Number(r.attempt_id);

        expect(
          await noWrite(db, "renewal_paid", async () => callApp(db, `SELECT public.renewal_paid($1::bigint, $2::text, $3::integer) AS r`, [attempt, "pay_x", 120000])),
          "renewal_paid on a bank attempt",
        ).toBe("unknown_attempt");
        expect(
          await noWrite(db, "renewal_declined", async () => callApp(db, `SELECT public.renewal_declined($1::bigint, $2::text, $3::text) AS r`, [attempt, null, "x"])),
          "renewal_declined on a bank attempt",
        ).toBe("unknown_attempt");

        const before = await snapshot(db);
        const hook = (await callApp(db, `SELECT public.webhook_receive($1::text, 'payment.paid', $2::text, $3::integer, $4::timestamptz) AS r`, ["evt_13", "TRF-13", 120000, null])) as Ans;
        expect(hook, "webhook_receive for the bank reference").toMatchObject({ outcome: "unmatched", kind: "unknown", processed: true });
        const changes = changedTables(before, await snapshot(db));
        expect(Object.keys(changes), "only the webhook row is written").toEqual(["payment_webhook_events"]);
        expect(changes.payment_webhook_events.added.length, "one webhook row").toBe(1);
        expect(changes.payment_webhook_events.removed, "none removed").toEqual([]);
      }),
    ONE_SERVER_MS,
  );
});
