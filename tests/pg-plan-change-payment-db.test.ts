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
// T10–T15 of #141 (Change seats or plan), part 141b-0: the database half of the
// immediate paid change (plan_change_record and the new branch of
// checkout_paid), written before the implementation, in a separate session,
// from the approved spec (v3). PR 141b-0 ships them with no migration, so every
// one is red on main by design, until 141b merges
// migrations/0028_plan_change_payment.sql. The four edits E4 to E7 are in
// pg-migrations (the ledger and the text "twenty-eight"), pg-clinic-schema
// (S1, the ledger), pg-staff (M6, the function signature) and
// pg-subscription-invoices (SI10, both appWriters lists), each marked
// "#141 (PR 141b-0)".
//
// What each does on main, where 0027 is merged and migrations/0028 doesn't
// exist:
//  - T10: the 0001-0027 control passes, then reading 0028_plan_change_payment.sql
//    gives ENOENT, not "applied" and not P0001; the catalog read finds no
//    plan_change_record.
//  - T11-T15: the first plan_change_record call fails 42883 (no such function).
//    plan_change_begin, including its `existing` branch, is already 0027's, but
//    every `existing` case needs a change row that only plan_change_record
//    writes, so no `existing` or `ready` assertion that follows a record is
//    reached; the cases that call begin alone are written after it in the same
//    test and are not reached either.
//  - Once plan_change_record exists but checkout_paid is still 0026's, a change
//    payment falls into the first-checkout branch, where `active` is not
//    allowed: checkout_paid answers `not_applied` for T12's `activated`.
//
// "Admin" is the harness's admin URL (`db.query`, `db.ownerUrl`), a superuser.
// "As mada_app" is `db.url`. The tests import no app code: every call goes
// through SQL. Every test runs in copies of one migrated template database,
// holding only the clinics that test names, the plan seed and the migration's
// comped c1. Plans are seeded as admin: individual v1 (20000, 1-1), clinic v1
// (12000, 2-6, retired), clinic v2 (15000, 2-10, active), enterprise v1 (50000,
// 2-50, not public). Extra versions for single cases are made as admin in that
// test's copy (retire v2, then insert v3). Subscription edits are made as admin
// with the cause `founder` and a reason. "Active clinic X/n" is a clinic in
// status active on clinic v2 with n seats, no override, the period [S, E], an
// active owner, active therapists to make up the stated used count, a
// deactivated owner, a token and a card. plan_change_* run as mada_app in the
// clinic's context, as the owner's request would; renewal_*, checkout_paid,
// checkout_declined and webhook_receive run as mada_app with no context, as
// the pass and the return route would.
//
// The clock. `setClock(db, iso)` replaces public.billing_now() as admin in
// that test's own database copy with a function returning `iso`. It is never
// set after the real now. S = 2026-02-28T21:00:00Z (Riyadh 1 March) and
// E = 2026-03-31T21:00:00Z (Riyadh 1 April) = billing_period_end(S), so D = 31;
// T0 = 2026-03-11T07:00:00Z (Riyadh 11 March 10:00), so d = 21.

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

/** Rows sorted by a key, in code-unit order (never by the database's collation). */
const sorted = <T>(rows: T[], key: (r: T) => string): T[] =>
  [...rows].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));

/** A call that must change nothing: its answer, with the snapshot checked before and after. */
async function noWrite<T>(db: Db, label: string, run: () => Promise<T>): Promise<T> {
  const snap = await snapshot(db);
  const answer = await run();
  expect(changedTables(snap, await snapshot(db)), `${label}: nothing is written`).toEqual({});
  return answer;
}

/* ─── Fixtures ─────────────────────────────────────────────────────────── */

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

const S_ISO = "2026-02-28T21:00:00Z";
const E_ISO = "2026-03-31T21:00:00Z";
const E_MS = Date.parse(E_ISO);
const T0 = "2026-03-11T07:00:00Z";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** An instant as text with six fractional digits: `ms` since the epoch plus `us` microseconds (may be negative). */
function instant(ms: number, us = 0): string {
  const total = ms * 1000 + us;
  const base = new Date(Math.floor(total / 1000)).toISOString();
  return base.replace("Z", `${String(((total % 1000) + 1000) % 1000).padStart(3, "0")}Z`);
}

/** Replaces public.billing_now() as admin in this test's own copy. */
async function setClock(db: Db, iso: string): Promise<void> {
  if (!/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(iso)) throw new Error(`setClock: not an instant: ${iso}`);
  if (Date.parse(iso) > Date.now()) throw new Error(`setClock: ${iso} is after the real now`);
  await db.query(
    `CREATE OR REPLACE FUNCTION public.billing_now() RETURNS timestamptz LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$ BEGIN RETURN '${iso}'::timestamptz; END $$`,
  );
}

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
    `${id}@plan-change.test`,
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

/** `url` with another role as its user. Trust auth locally and in CI, so no password. */
function asRole(url: string, role: string) {
  const u = new URL(url);
  u.username = role;
  u.password = "";
  return u.href;
}

const ROOT = fileURLToPath(new URL("..", import.meta.url));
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

/** One server on a template copy: the first test in a run also pays for the migrating server start. */
const ONE_SERVER_MS = 2 * SERVER_START_MS + 120_000;

/* ─── Fixtures: the world ──────────────────────────────────────────────── */

type PlanKey = "v1" | "v2" | "v3" | "ind" | "ent";

type Seed = {
  id: string;
  status: "active" | "past_due" | "trialing" | "read_only" | "cancelled" | "comped";
  plan?: PlanKey;
  seats?: number;
  override?: number;
  /** A SQL expression. Default: S. */
  start?: string;
  /** A SQL expression, or null for no end. Default: E. */
  end?: string | null;
  /** A saved card token for the clinic. Default true. */
  token?: boolean;
  /** Active memberships, the owner included. Default: the seats. */
  used?: number;
};

/** The founder's SET list for one clinic. */
function seedSet(s: Seed): string {
  const end = s.end === undefined ? at(E_ISO) : s.end;
  const start = s.start ?? (end === null ? at("2026-01-01T00:00:00Z") : at(S_ISO));
  const plan = {
    v1: ["clinic", 1],
    v2: ["clinic", 2],
    v3: ["clinic", 3],
    ind: ["individual", 1],
    ent: ["enterprise", 1],
  } as const;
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

/** An active clinic on clinic v2 with 3 seats and the period [S, E]. */
const act = (id: string, extra: Partial<Seed> = {}): Seed => ({ id, status: "active", plan: "v2", seats: 3, ...extra });
/** An active individual clinic with 1 seat. */
const indiv = (id: string, extra: Partial<Seed> = {}): Seed => ({ id, status: "active", plan: "ind", seats: 1, ...extra });

const ownerOf = (clinic: string) => `own_${clinic}`;
const therapistOf = (clinic: string, i = 1) => `thr${i}_${clinic}`;
const deadOwnerOf = (clinic: string) => `ded_${clinic}`;
const OLD_TOTAL = 45000;

/**
 * A clinic's people and its saved card, as admin: an active owner, `used - 1`
 * active therapists and a deactivated owner, and a card whose checkout is an
 * earlier, paid invoice (the card needs a checkout row to name).
 */
async function peopleAndCard(db: Db, clinic: string, used: number): Promise<void> {
  await addStaff(db, ownerOf(clinic), clinic, "owner");
  for (let i = 1; i < used; i++) await addStaff(db, therapistOf(clinic, i), clinic, "therapist");
  await addStaff(db, deadOwnerOf(clinic), clinic, "owner", true);
  const old = `pay_old_${clinic}`;
  await db.query(`
    DO $$
    DECLARE n integer;
    BEGIN
      INSERT INTO subscription_invoices(clinic_id, period_start, period_end, subtotal_halalas, vat_rate_basis_points, vat_halalas, total_halalas, status)
      VALUES ('${clinic}', '2026-01-28T21:00:00Z', '2026-02-28T21:00:00Z', ${OLD_TOTAL}, 0, 0, ${OLD_TOTAL}, 'open')
      RETURNING number INTO n;
      INSERT INTO subscription_invoice_lines(invoice_number, clinic_id, line_no, kind, description, quantity, unit_price_halalas, amount_halalas)
      VALUES (n, '${clinic}', 1, 'seats', 'اشتراك مدى الشهري: العيادة', 3, 15000, ${OLD_TOTAL});
      INSERT INTO subscription_invoice_attempts(invoice_number, clinic_id, method, reference, amount_halalas, status, started_at, finished_at)
      VALUES (n, '${clinic}', 'card', '${old}', ${OLD_TOTAL}, 'succeeded', '2026-01-28T21:00:00Z', '2026-01-28T21:00:01Z');
      UPDATE subscription_invoices SET status = 'paid', paid_at = '2026-01-28T21:00:01Z' WHERE number = n;
      INSERT INTO subscription_checkouts(payment_id, clinic_id, invoice_number, plan_code, plan_version, seats, started_by, redirect_url, created_at)
      VALUES ('${old}', '${clinic}', n, 'clinic', 2, 3, '${ownerOf(clinic)}', 'https://pay.example.test/h/${old}', '2026-01-28T21:00:00Z');
      INSERT INTO subscription_cards(clinic_id, payment_id, brand, last4, exp_month, exp_year, saved_at)
      VALUES ('${clinic}', '${old}', 'visa', '1111', 12, 2030, '2026-01-28T21:00:01Z');
    END
    $$`);
}

/**
 * A template copy with the plan seed and exactly these clinics, each with the
 * subscription the seed gives, its people, its card and (unless `token: false`)
 * its token. Clinic v1 is active while clinics that sit on it are seeded (the
 * plan guard needs an active version), then retired, and v2 is added. With
 * `v3` the clinic v2 is then retired and clinic v3 added at that price.
 */
async function planWorld(defer: Defer, tag: string, seeds: Seed[], opts: { v3?: number } = {}): Promise<Db> {
  const db = await templateCopy(defer, tag);
  await insertPlan(db, { code: "individual", version: 1, nameAr: INDIVIDUAL_NAME_AR, price: INDIVIDUAL_PRICE, min: 1, max: 1, allowance: 30, features: [], active: true, isPublic: true });
  await insertPlan(db, { code: "clinic", version: 1, nameAr: CLINIC_NAME_AR, price: CLINIC_V1_PRICE, min: 2, max: 6, allowance: null, features: ["impact_dashboard"], active: true, isPublic: true });
  await insertPlan(db, { code: "enterprise", version: 1, nameAr: ENTERPRISE_NAME_AR, price: ENTERPRISE_PRICE, min: 2, max: 50, allowance: null, features: [], active: true, isPublic: false });
  for (const s of seeds) {
    await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [s.id, `عيادة ${s.id}`, CREATED_AT]);
  }
  for (const s of seeds.filter((x) => x.plan === "v1")) await founder(db, s.id, seedSet(s));
  await db.query(`UPDATE plans SET active = false WHERE code = 'clinic' AND version = 1`);
  await insertPlan(db, { code: "clinic", version: 2, nameAr: CLINIC_NAME_AR, price: CLINIC_V2_PRICE, min: 2, max: 10, allowance: null, features: ["impact_dashboard"], active: true, isPublic: true });
  for (const s of seeds.filter((x) => x.plan !== "v1" && x.plan !== "v3")) await founder(db, s.id, seedSet(s));
  if (opts.v3 !== undefined) {
    await db.query(`UPDATE plans SET active = false WHERE code = 'clinic' AND version = 2`);
    await insertPlan(db, { code: "clinic", version: 3, nameAr: CLINIC_NAME_AR, price: opts.v3, min: 2, max: 10, allowance: null, features: ["impact_dashboard"], active: true, isPublic: true });
    for (const s of seeds.filter((x) => x.plan === "v3")) await founder(db, s.id, seedSet(s));
  }
  for (const s of seeds.filter((x) => x.token !== false)) {
    await db.query(`INSERT INTO subscription_card_tokens(clinic_id, token, saved_at) VALUES ($1, $2, now())`, [s.id, `tok_test_${s.id}`]);
  }
  for (const s of seeds) await peopleAndCard(db, s.id, s.used ?? s.seats ?? 3);
  return db;
}

/* ─── Calling the functions ────────────────────────────────────────────── */

type Answer = Record<string, unknown> & { result: string };

/** An answer with its `period_end` as `toISOString` prints it (the jsonb text carries the session's offset). */
function norm<T extends Record<string, unknown>>(a: T): T {
  return "period_end" in a && typeof a.period_end === "string" ? { ...a, period_end: new Date(a.period_end).toISOString() } : a;
}

/** One call as mada_app in the clinic's context: the `r` column. */
async function inClinic(db: Db, clinic: string, sql: string, params: unknown[]): Promise<unknown> {
  return (await runTx(db.url, { clinic }, [{ sql, params }]))[0].r;
}

const BEGIN_SQL = `SELECT public.plan_change_begin($1::text, $2::text, $3::text, $4::integer) AS r`;
const SCHEDULE_SQL = `SELECT public.plan_change_schedule($1::text, $2::text, $3::text, $4::integer) AS r`;

/** `plan_change_begin` as mada_app in `clinic`'s context; `as` is the clinic argument when it differs. */
async function begin(db: Db, clinic: string, actor: string | null, plan: string | null, seats: number | null, as: string | null = clinic): Promise<Answer> {
  return norm((await inClinic(db, clinic, BEGIN_SQL, [as, actor, plan, seats])) as Answer);
}
async function schedule(db: Db, clinic: string, actor: string | null, plan: string | null, seats: number | null, as: string | null = clinic): Promise<Answer> {
  return norm((await inClinic(db, clinic, SCHEDULE_SQL, [as, actor, plan, seats])) as Answer);
}

/** One call as mada_app with no clinic context (as the pass has none): the `r` column. */
async function callApp(db: Db, sql: string, params: unknown[] = []): Promise<unknown> {
  return (await runTx(db.url, {}, [{ sql, params }]))[0].r;
}

type Charge = {
  result: "charge";
  attempt_id: number;
  idempotency_key: string;
  amount_halalas: number;
  description: string;
  token: string;
  invoice_number: number;
};

const beginR = (db: Db, clinic: string) => callApp(db, `SELECT public.renewal_begin($1::text) AS r`, [clinic]) as Promise<Answer>;
const paidR = (db: Db, attempt: number, pay: string, amount: number) =>
  callApp(db, `SELECT public.renewal_paid($1::bigint, $2::text, $3::integer) AS r`, [attempt, pay, amount]) as Promise<string>;

/** `renewal_begin`, which must answer `charge`. */
async function charged(db: Db, clinic: string): Promise<Charge> {
  const r = await beginR(db, clinic);
  if (r.result !== "charge") throw new Error(`renewal_begin(${clinic}) answered ${JSON.stringify(r)}`);
  return r as unknown as Charge;
}

/** `public.plan_change_scheduled`, as admin (only the owner role may run it). */
const scheduledId = async (db: Db, clinic: string) => (await db.query(`SELECT public.plan_change_scheduled($1::text) AS r`, [clinic]))[0].r;

/** One clinic's subscription row, in the columns the tests compare. */
const subRow = async (db: Db, clinic: string) =>
  (
    await db.query(
      `SELECT status, plan_code, plan_version, seats, price_per_seat_override_halalas,
              ${ISO("current_period_start")} AS current_period_start, ${ISO("current_period_end")} AS current_period_end
       FROM subscriptions WHERE clinic_id = $1`,
      [clinic],
    )
  )[0];

const seatLimit = async (db: Db, clinic: string) => Number((await db.query(`SELECT seat_limit FROM clinics WHERE id = $1`, [clinic]))[0].seat_limit);

/** The subscription_changes rows of a clinic, oldest first. */
const changesOf = (db: Db, clinic: string) =>
  db.query(
    `SELECT kind, from_plan_code, from_plan_version, from_seats, to_plan_code, to_plan_version, to_seats,
            ${ISO("period_end")} AS period_end, invoice_number, requested_by
     FROM subscription_changes WHERE clinic_id = $1 ORDER BY id`,
    [clinic],
  );

/** A clinic's subscription_events, oldest first. */
const eventsOf = (db: Db, clinic: string) =>
  db.query(
    `SELECT cause, old_values->>'seats' AS old_seats, new_values->>'seats' AS new_seats,
            ((old_values - 'seats') = (new_values - 'seats')) AS only_seats
     FROM subscription_events WHERE clinic_id = $1 ORDER BY id`,
    [clinic],
  );

const seatEventsOf = (db: Db, clinic: string) =>
  db.query(`SELECT old_limit, new_limit, source FROM seat_limit_events WHERE clinic_id = $1 ORDER BY id`, [clinic]);

/** The renewal invoice of a clinic, with its first line. */
async function renewalOf(db: Db, clinic: string) {
  return (
    await db.query(
      `SELECT i.number::int AS number, i.status, i.total_halalas,
              (SELECT l.description FROM subscription_invoice_lines l WHERE l.invoice_number = i.number AND l.line_no = 1) AS description,
              (SELECT l.quantity::int FROM subscription_invoice_lines l WHERE l.invoice_number = i.number AND l.line_no = 1) AS quantity,
              (SELECT l.unit_price_halalas::int FROM subscription_invoice_lines l WHERE l.invoice_number = i.number AND l.line_no = 1) AS unit
       FROM subscription_renewals r JOIN subscription_invoices i ON i.number = r.invoice_number
       WHERE r.clinic_id = $1`,
      [clinic],
    )
  )[0] as { number: number; status: string; total_halalas: number; description: string; quantity: number; unit: number };
}


const ADD = `SELECT public.staff_add($1, $2, $3, $4, $5, $6) AS r`;
let phoneSeq = 0;
const addTherapist = (db: Db, clinic: string, id: string) =>
  inClinic(db, clinic, ADD, [clinic, ownerOf(clinic), id, "معالج جديد", `+9665001${String(10000 + ++phoneSeq)}`, null]);


/* ─── Hosted payments and change rows ──────────────────────────────────── */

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

const cardOf = async (db: Db, clinic: string) =>
  (await db.query(`SELECT payment_id, brand, last4, exp_month, exp_year, saved_at::text AS saved_at FROM subscription_cards WHERE clinic_id = $1`, [clinic]))[0];
const tokenOf = async (db: Db, clinic: string) =>
  (await db.query(`SELECT token, saved_at::text AS saved_at FROM subscription_card_tokens WHERE clinic_id = $1`, [clinic]))[0];

/** The one attempt, by reference, as a row. */
const attemptByPay = async (db: Db, pay: string) =>
  (await db.query(`SELECT status, failure_code, finished_at IS NOT NULL AS finished FROM subscription_invoice_attempts WHERE method = 'card' AND reference = $1`, [pay]))[0];

const changedNames = (c: Changes) => Object.keys(c).sort();

/** The tables a recorded change writes. */
const RECORD_TABLES = [
  "subscription_changes",
  "subscription_checkouts",
  "subscription_invoice_attempts",
  "subscription_invoice_lines",
  "subscription_invoices",
];

/** The tables an applied change payment writes. */
const APPLIED_TABLES = [
  "clinics",
  "seat_limit_events",
  "subscription_card_tokens",
  "subscription_cards",
  "subscription_events",
  "subscription_invoice_attempts",
  "subscription_invoices",
  "subscriptions",
];

const REC_SQL = `SELECT public.plan_change_record($1::text, $2::text, $3::text, $4::integer, $5::integer, $6::integer, $7::text, $8::text) AS r`;
const RECEIVE_SQL = `SELECT public.webhook_receive($1::text, $2::text, $3::text, $4::integer, $5::timestamptz) AS r`;
const redirectOf = (pay: string) => `https://pay.example.test/h/${pay}`;

/** `plan_change_record` alone, as mada_app in `clinic`'s context, the owner of `clinic` as the actor. `as` is the clinic argument when it differs. */
async function rec(
  db: Db,
  clinic: string,
  plan: string | null,
  version: number | null,
  seats: number | null,
  amount: number | null,
  pay: string | null,
  url: string | null,
  as: string | null = clinic,
): Promise<Answer> {
  return norm((await inClinic(db, clinic, REC_SQL, [as, ownerOf(clinic), plan, version, seats, amount, pay, url])) as Answer);
}

type Changed = { begin: Answer; record: Answer | null };

/**
 * What the owner's request does: `plan_change_begin`, then, when it answers
 * `ready`, `plan_change_record` with begin's version and amount, in ONE
 * transaction as mada_app in the clinic's context. `record` is null when begin
 * answered anything else.
 */
async function change(db: Db, clinic: string, plan: string, seats: number, pay: string): Promise<Changed> {
  const client = new pg.Client({ connectionString: db.url });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.clinic_id', $1, true)`, [clinic]);
    const b = norm((await client.query(BEGIN_SQL, [clinic, ownerOf(clinic), plan, seats])).rows[0].r as Answer);
    let record: Answer | null = null;
    if (b.result === "ready") {
      record = norm(
        (await client.query(REC_SQL, [clinic, ownerOf(clinic), plan, b.plan_version, seats, b.amount_halalas, pay, redirectOf(pay)])).rows[0].r as Answer,
      );
    }
    await client.query("COMMIT");
    return { begin: b, record };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/** `change`, which must answer `ready` and `recorded`: the answer of begin and the invoice number. */
async function recorded(db: Db, clinic: string, plan: string, seats: number, pay: string): Promise<{ begin: Answer; number: number }> {
  const r = await change(db, clinic, plan, seats, pay);
  if (r.begin.result !== "ready" || r.record?.result !== "recorded") throw new Error(`change(${clinic}, ${plan}, ${seats}) answered ${JSON.stringify(r)}`);
  return { begin: r.begin, number: Number(r.record.invoice_number) };
}

/** One invoice, in the columns the tests compare. */
const invoiceOf = async (db: Db, number: number) =>
  (
    await db.query(
      `SELECT clinic_id, ${ISO("period_start")} AS period_start, ${ISO("period_end")} AS period_end, subtotal_halalas::int AS subtotal_halalas,
              vat_rate_basis_points::int AS vat_rate_basis_points, vat_halalas::int AS vat_halalas, total_halalas::int AS total_halalas,
              status, void_reason, voided_at IS NOT NULL AS voided, paid_at IS NOT NULL AS paid
       FROM subscription_invoices WHERE number = $1`,
      [number],
    )
  )[0];

const linesOfInvoice = (db: Db, number: number) =>
  db.query(
    `SELECT line_no::int AS line_no, kind, description, quantity::int AS quantity, unit_price_halalas::int AS unit_price_halalas, amount_halalas::int AS amount_halalas
     FROM subscription_invoice_lines WHERE invoice_number = $1 ORDER BY line_no`,
    [number],
  );

const attemptsOfInvoice = (db: Db, number: number) =>
  db.query(
    `SELECT method, reference, amount_halalas::int AS amount_halalas, status, ${ISO("started_at")} AS started_at
     FROM subscription_invoice_attempts WHERE invoice_number = $1 ORDER BY id`,
    [number],
  );

const checkoutOf = async (db: Db, pay: string) =>
  (
    await db.query(
      `SELECT payment_id, clinic_id, invoice_number::int AS invoice_number, plan_code, plan_version::int AS plan_version, seats::int AS seats, started_by, redirect_url
       FROM subscription_checkouts WHERE payment_id = $1`,
      [pay],
    )
  )[0];

/** A clinic's whole subscription row, as JSON. */
const subFull = async (db: Db, clinic: string) => (await db.query(`SELECT to_jsonb(s) AS j FROM subscriptions s WHERE clinic_id = $1`, [clinic]))[0].j as Record<string, unknown>;

const oneRow = (c: Changes, table: string) => ({ added: c[table]?.added.length ?? 0, removed: c[table]?.removed.length ?? 0 });

const MINUTE = 60_000;
const DESC_MORE = "مقاعد إضافية حتى نهاية الفترة الحالية: العيادة";
const DESC_SWITCH = "الانتقال إلى العيادة حتى نهاية الفترة الحالية، بعد خصم ما تبقى من الفردي";

/* ─── The migration ────────────────────────────────────────────────────── */

const MIGRATION = "0028_plan_change_payment.sql";
const BEFORE_0028 = [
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
];

const RECORD_SIGNATURE = "plan_change_record(text,text,text,integer,integer,integer,text,text)";
const TWO = ["plan_change_record", "checkout_paid"];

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

/* ─── The tests ────────────────────────────────────────────────────────── */

describe("plan change payment (#141, 141b)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "T10: 0028_plan_change_payment.sql under a NOSUPERUSER BYPASSRLS owner applies; under an owner without BYPASSRLS it fails P0001 naming the role and leaves no plan_change_record and checkout_paid as 0026 made it; plan_change_record has the writers' attributes and grants, checkout_paid keeps its own and its body differs from 0026's, and both bodies are clean",
    () =>
      withCleanup(async (defer) => {
        // The guard. No server. On main (a) gives ENOENT, not "applied", and
        // (c) gives ENOENT, not P0001.
        const stateOf = async (db: Db) => ({
          record: (await db.query(`SELECT to_regprocedure('public.${RECORD_SIGNATURE}')::text AS t`))[0].t,
          checkoutPaid: (await db.query(`SELECT prosrc FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'checkout_paid'`)).map((r) => r.prosrc),
        });
        const as0026 = [functionBody("0026_renewal_payment.sql", "checkout_paid") + "\n"];

        // (a) A BYPASSRLS owner that isn't a superuser: 0001–0027, then 0028.
        const a = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(a.url, BEFORE_0028), `(a) control: 0001–0027 as ${a.role}`).toEqual(applied(BEFORE_0028));
        const control = await stateOf(a.db);
        expect(control.record, "(a) control: no plan_change_record yet").toBeNull();
        expect(control.checkoutPaid, "(a) control: checkout_paid is 0026's text").toEqual(as0026);
        expect(await applyEach(a.url, [MIGRATION]), `(a) ${MIGRATION} as ${a.role}`).toEqual(applied([MIGRATION]));
        const after = await stateOf(a.db);
        expect(after.record, "(a) plan_change_record exists").toBe("plan_change_record(text,text,text,integer,integer,integer,text,text)");
        expect(after.checkoutPaid, "(a) checkout_paid was replaced").not.toEqual(control.checkoutPaid);

        // (b) The same files as an owner without BYPASSRLS.
        const b = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(b.url, BEFORE_0028), `(b) control: 0001–0027 as ${b.role}`).toEqual(applied(BEFORE_0028));
        const bBefore = await stateOf(b.db);
        await runOn(testDatabaseUrl(), `ALTER ROLE ${b.role} NOBYPASSRLS`);
        const err = await pgError(() => applyAs(b.url, readMigration(MIGRATION)));
        expect(err, `(c) ${MIGRATION} as ${b.role} without BYPASSRLS`).toMatchObject({
          code: "P0001",
          message: expect.stringContaining(b.role),
        });
        const bAfter = await stateOf(b.db);
        expect(bAfter.record, "(c) no plan_change_record is left behind").toBeNull();
        expect(bAfter, "(c) and checkout_paid is as 0026 made it").toEqual(bBefore);
        expect(bAfter.checkoutPaid, "(c) which is 0026's text").toEqual(as0026);

        // The catalog, on the migrated template.
        const db = await templateCopy(defer, "t10");
        const fns = sorted(
          await db.query(
            `SELECT p.proname, p.oid::regprocedure::text AS signature, p.prosecdef, l.lanname AS lang, p.provolatile::text AS volatility,
                    p.proconfig, pg_get_function_result(p.oid) AS result,
                    has_function_privilege('mada_app', p.oid, 'EXECUTE') AS app_may,
                    (p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')) AS public_may,
                    (SELECT coalesce(json_agg(g.who ORDER BY g.who), '[]'::json) FROM (
                       SELECT coalesce(r.rolname, a.grantee::text) AS who FROM aclexplode(p.proacl) a
                         LEFT JOIN pg_roles r ON r.oid = a.grantee WHERE a.grantee <> p.proowner) g) AS non_owner_grantees,
                    p.prosrc
             FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
             WHERE p.pronamespace = 'public'::regnamespace AND p.proname = ANY($1::text[])`,
            [TWO],
          ),
          (f) => String(f.proname),
        );
        expect(
          fns.map((f) => f.proname),
          "plan_change_record and checkout_paid, one each",
        ).toEqual(["checkout_paid", "plan_change_record"]);
        const byName = Object.fromEntries(fns.map((f) => [f.proname as string, f]));
        expect(byName.plan_change_record.signature, "the signature").toBe(RECORD_SIGNATURE);
        expect(byName.checkout_paid.signature, "checkout_paid's signature is unchanged").toBe("checkout_paid(text,integer,text,text,text,integer,integer)");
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
        expect(attrs(byName.plan_change_record), "plan_change_record: definer, plpgsql, VOLATILE, search_path only, mada_app only").toEqual(writer("jsonb"));
        expect(attrs(byName.checkout_paid), "checkout_paid: attributes and grants unchanged").toEqual(writer("text"));
        expect([String(byName.checkout_paid.prosrc)], "checkout_paid's body differs from 0026's").not.toEqual(as0026);

        // Bodies: #139's rules, plus no exception handler.
        const allTables = (await db.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`)).map((r) => r.tablename as string);
        expect(allTables, "setup: the table list includes the change table").toEqual(expect.arrayContaining(["subscription_changes", "clinics", "seat_limit_events"]));
        const BARE_TABLE = new RegExp(`\\b(?:from|join|into|update)\\s+"?(?:${allTables.join("|")})\\b`, "i");
        const WRITES_FORBIDDEN = /(insert\s+into|update|delete\s+from|truncate)\s+(only\s+)?(public\.)?"?(clinics|seat_limit_events)\b/i;
        const bodyProblems = (src: string) => ({
          bareTable: BARE_TABLE.test(src),
          deleteOrTruncate: /\b(delete|truncate)\b/i.test(src),
          forbiddenName: /seat_limit|audit_events|staff_events/i.test(src),
          writesClinics: WRITES_FORBIDDEN.test(src),
          comment: /--/.test(src),
          exceptionHandler: /\bEXCEPTION\s+WHEN\b/i.test(src),
        });
        const clean = { bareTable: false, deleteOrTruncate: false, forbiddenName: false, writesClinics: false, comment: false, exceptionHandler: false };
        expect(
          Object.fromEntries(fns.map((f) => [f.proname as string, bodyProblems(String(f.prosrc))])),
          "function bodies",
        ).toEqual({ checkout_paid: clean, plan_change_record: clean });
        expect(
          {
            "bare table after FROM": bodyProblems("SELECT 1 FROM subscription_changes c").bareTable,
            qualified: bodyProblems("SELECT 1 FROM public.subscription_changes c").bareTable,
            DELETE: bodyProblems("DELETE FROM public.subscription_changes").deleteOrTruncate,
            seat_limit: bodyProblems("SELECT seat_limit").forbiddenName,
            "write to clinics": bodyProblems("UPDATE public.clinics SET name = 'x'").writesClinics,
            comment: bodyProblems("SELECT 1 -- note").comment,
            "exception handler": bodyProblems("BEGIN PERFORM 1; EXCEPTION WHEN others THEN NULL; END").exceptionHandler,
            "raise exception": bodyProblems("RAISE EXCEPTION 'x' USING ERRCODE = '22023'").exceptionHandler,
          },
          "control: the body checks flag planted text, and allow RAISE EXCEPTION",
        ).toEqual({
          "bare table after FROM": true,
          qualified: false,
          DELETE: true,
          seat_limit: true,
          "write to clinics": true,
          comment: true,
          "exception handler": true,
          "raise exception": false,
        });
      }),
    ONE_SERVER_MS * 3,
  );

  it(
    "T11: plan_change_record writes the invoice, its line, the pending attempt, the checkout and the change row and nothing else, adds no seat, refuses a stale amount or version, voids the clinic's earlier change invoice, and begin answers existing only for the same target, amount and day within 15 minutes",
    () =>
      withCleanup(async (defer) => {
        // One template copy per case, no server. On main the first
        // plan_change_record call fails 42883.
        const db = await planWorld(defer, "t11", [act("x"), indiv("xi"), act("xr")]);
        await setClock(db, T0);
        const o = ownerOf("x");

        // (1) x/3 to clinic 5: exactly these rows.
        const snap = await snapshot(db);
        const first = await change(db, "x", "clinic", 5, "pay_c1");
        expect(first.begin, "begin's answer").toEqual({
          result: "ready",
          plan_version: 2,
          amount_halalas: 20323,
          description: DESC_MORE,
          days_left: 21,
          period_days: 31,
        });
        expect(first.record, "record's answer").toEqual({ result: "recorded", invoice_number: expect.any(Number) });
        const n = Number(first.record?.invoice_number);
        const changes = changedTables(snap, await snapshot(db));
        expect(changedNames(changes), "the tables that change").toEqual(RECORD_TABLES);
        for (const t of RECORD_TABLES) expect(oneRow(changes, t), `${t}: one row added`).toEqual({ added: 1, removed: 0 });
        expect(await invoiceOf(db, n), "the invoice").toEqual({
          clinic_id: "x",
          period_start: T0,
          period_end: E_ISO,
          subtotal_halalas: 20323,
          vat_rate_basis_points: 0,
          vat_halalas: 0,
          total_halalas: 20323,
          status: "open",
          void_reason: null,
          voided: false,
          paid: false,
        });
        expect(await linesOfInvoice(db, n), "the line").toEqual([
          { line_no: 1, kind: "proration", description: DESC_MORE, quantity: 2, unit_price_halalas: 15000, amount_halalas: 20323 },
        ]);
        expect(await attemptsOfInvoice(db, n), "the attempt").toEqual([
          { method: "card", reference: "pay_c1", amount_halalas: 20323, status: "pending", started_at: T0 },
        ]);
        expect(await checkoutOf(db, "pay_c1"), "the checkout row").toEqual({
          payment_id: "pay_c1",
          clinic_id: "x",
          invoice_number: n,
          plan_code: "clinic",
          plan_version: 2,
          seats: 5,
          started_by: o,
          redirect_url: redirectOf("pay_c1"),
        });
        expect(await changesOf(db, "x"), "the change row").toEqual([
          {
            kind: "immediate",
            from_plan_code: "clinic",
            from_plan_version: 2,
            from_seats: 3,
            to_plan_code: "clinic",
            to_plan_version: 2,
            to_seats: 5,
            period_end: E_ISO,
            invoice_number: n,
            requested_by: o,
          },
        ]);
        expect(await subRow(db, "x"), "no seat is added").toMatchObject({ seats: 3, plan_code: "clinic", plan_version: 2 });
        expect(await seatLimit(db, "x"), "seat_limit is still 3").toBe(3);
        expect(await addTherapist(db, "x", "u_new1"), "staff_add is still refused").toBe("seat_limit_reached");

        // (2) individual/1 to clinic 3: the line is the new plan's seats.
        const second = await recorded(db, "xi", "clinic", 3, "pay_i1");
        expect(second.begin, "individual/1 to clinic 3: begin").toMatchObject({ amount_halalas: 16936, description: DESC_SWITCH });
        expect(await linesOfInvoice(db, second.number), "individual to clinic: quantity 3, unit 15000").toEqual([
          { line_no: 1, kind: "proration", description: DESC_SWITCH, quantity: 3, unit_price_halalas: 15000, amount_halalas: 16936 },
        ]);
        expect(await invoiceOf(db, second.number), "individual to clinic: total").toMatchObject({ subtotal_halalas: 16936, total_halalas: 16936, status: "open" });

        // (3) Refusals write nothing.
        expect(await begin(db, "xr", ownerOf("xr"), "clinic", 5), "setup: xr is ready").toMatchObject({ result: "ready", plan_version: 2, amount_halalas: 20323 });
        const url = redirectOf("pay_r1");
        const snapR = await snapshot(db);
        expect(await noWrite(db, "amount 20322", () => rec(db, "xr", "clinic", 2, 5, 20322, "pay_r1", url)), "amount 20322").toEqual({ result: "changed" });
        expect(await noWrite(db, "plan_version 1", () => rec(db, "xr", "clinic", 1, 5, 20323, "pay_r1", url)), "plan_version 1").toEqual({ result: "changed" });
        expect(await noWrite(db, "clinic 2", () => rec(db, "xr", "clinic", 2, 2, 20323, "pay_r1", url)), "clinic 2 (a reduction)").toMatchObject({
          result: "schedule",
          plan_version: 2,
        });
        const codes = {
          "ftp redirect": (await pgError(() => rec(db, "xr", "clinic", 2, 5, 20323, "pay_r1", "ftp://pay.example.test/h/pay_r1")))?.code,
          "blank payment id": (await pgError(() => rec(db, "xr", "clinic", 2, 5, 20323, "  ", url)))?.code,
          "NULL amount": (await pgError(() => rec(db, "xr", "clinic", 2, 5, null, "pay_r1", url)))?.code,
        };
        expect(codes, "22023").toEqual({ "ftp redirect": "22023", "blank payment id": "22023", "NULL amount": "22023" });
        expect(changedTables(snapR, await snapshot(db)), "no refusal wrote anything").toEqual({});

        // (4) A second record voids the first change invoice and issues a new open one.
        const third = await recorded(db, "x", "clinic", 4, "pay_c2");
        expect(third.begin, "clinic 4: begin").toMatchObject({ plan_version: 2, amount_halalas: 10162 });
        expect(await invoiceOf(db, n), "the first invoice is void").toMatchObject({
          status: "void",
          void_reason: "superseded by a new change",
          voided: true,
        });
        expect(await invoiceOf(db, third.number), "the new invoice is open").toMatchObject({ status: "open", total_halalas: 10162, voided: false });
        expect((await changesOf(db, "x")).map((r) => [r.kind, r.to_seats]), "two immediate rows").toEqual([
          ["immediate", 5],
          ["immediate", 4],
        ]);
        expect((await attemptByPay(db, "pay_c1")).status, "the first attempt stays pending").toBe("pending");

        // (5) existing: the same target, amount and day, within 15 minutes of the attempt.
        const e = await planWorld(defer, "t11e", [act("x")]);
        await setClock(e, T0);
        await recorded(e, "x", "clinic", 5, "pay_c1");
        await setClock(e, instant(Date.parse(T0) + 14 * MINUTE));
        expect(await begin(e, "x", o, "clinic", 5), "begin 14 minutes later").toEqual({
          result: "existing",
          payment_id: "pay_c1",
          redirect_url: redirectOf("pay_c1"),
        });
        expect(await begin(e, "x", o, "clinic", 4), "begin for clinic 4 14 minutes later").toMatchObject({ result: "ready" });
        await setClock(e, instant(Date.parse(T0) + 15 * MINUTE));
        expect(await begin(e, "x", o, "clinic", 5), "begin 15 minutes later").toMatchObject({ result: "ready", amount_halalas: 20323 });

        // (6) A void invoice is not reused: record clinic 5, then clinic 4, then begin clinic 5.
        const v = await planWorld(defer, "t11v", [act("x")]);
        await setClock(v, T0);
        const v1 = await recorded(v, "x", "clinic", 5, "pay_c1");
        await recorded(v, "x", "clinic", 4, "pay_c2");
        await setClock(v, instant(Date.parse(T0) + MINUTE));
        expect(await invoiceOf(v, v1.number), "setup: the first invoice is void").toMatchObject({ status: "void" });
        expect((await attemptByPay(v, "pay_c1")).status, "setup: and its attempt is pending").toBe("pending");
        const again = await begin(v, "x", o, "clinic", 5);
        expect(again, "begin clinic 5: ready, not existing").toMatchObject({ result: "ready", amount_halalas: 20323 });
        expect(again, "begin clinic 5: no redirect").not.toHaveProperty("redirect_url");

        // (7) Across Riyadh midnight the amount differs, so the pending payment is not reused.
        const m = await planWorld(defer, "t11m", [act("x")]);
        await setClock(m, "2026-03-10T20:50:00Z");
        const late = await recorded(m, "x", "clinic", 5, "pay_c1");
        expect(late.begin, "setup: 23:50 Riyadh, 22 days left").toMatchObject({ amount_halalas: 21291, days_left: 22 });
        await setClock(m, "2026-03-10T21:00:00Z");
        const next = await begin(m, "x", o, "clinic", 5);
        expect(next, "begin across midnight: ready with 20323").toMatchObject({ result: "ready", amount_halalas: 20323, days_left: 21 });
        expect(next, "begin across midnight: no redirect").not.toHaveProperty("redirect_url");
      }),
    ONE_SERVER_MS * 6,
  );

  it(
    "T12: checkout_paid for a change payment adds the seats (or moves the plan) and replaces the card and token, a repeat and a wrong amount change nothing, and a declined payment changes only its attempt",
    () =>
      withCleanup(async (defer) => {
        // One template copy, no server. On main the first plan_change_record
        // call fails 42883; with it present, checkout_paid answers not_applied.
        const db = await planWorld(defer, "t12", [act("x"), indiv("xi"), act("xv", { plan: "v1" }), act("xm"), act("xd")]);
        await setClock(db, T0);
        // (1) x/3 to clinic 5.
        const first = await recorded(db, "x", "clinic", 5, "pay_c1");
        const sub0 = await subFull(db, "x");
        const card0 = await cardOf(db, "x");
        const token0 = await tokenOf(db, "x");
        const events0 = (await eventsOf(db, "x")).length;
        const seatEvents0 = (await seatEventsOf(db, "x")).length;
        const snap = await snapshot(db);
        expect(await paid(db, "pay_c1", 20323, { token: "tok_new" }), "checkout_paid").toBe("activated");
        const changes = changedTables(snap, await snapshot(db));
        expect(changedNames(changes), "the tables an applied change writes").toEqual(APPLIED_TABLES);
        expect(await attemptByPay(db, "pay_c1"), "the attempt succeeded").toMatchObject({ status: "succeeded", finished: true });
        expect(await invoiceOf(db, first.number), "the invoice is paid").toMatchObject({ status: "paid", paid: true });
        expect(await subFull(db, "x"), "the subscription: only the seats moved, to 5").toEqual({ ...sub0, seats: 5 });
        expect(await subRow(db, "x"), "5 seats, clinic v2, active, the period [S, E]").toMatchObject({
          status: "active",
          plan_code: "clinic",
          plan_version: 2,
          seats: 5,
          price_per_seat_override_halalas: null,
          current_period_start: S_ISO,
          current_period_end: E_ISO,
        });
        expect(await seatLimit(db, "x"), "seat_limit 5").toBe(5);
        expect((await eventsOf(db, "x")).slice(events0), "one event, payment, differing only in seats").toEqual([
          { cause: "payment", old_seats: "3", new_seats: "5", only_seats: true },
        ]);
        expect((await seatEventsOf(db, "x")).slice(seatEvents0), "one seat_limit_events row, 3 to 5, payment").toEqual([
          { old_limit: 3, new_limit: 5, source: "payment" },
        ]);
        expect(await cardOf(db, "x"), "the card is the hosted payment's").toMatchObject({
          payment_id: "pay_c1",
          brand: NEW_CARD.brand,
          last4: NEW_CARD.last4,
          exp_month: NEW_CARD.month,
          exp_year: NEW_CARD.year,
        });
        expect((await cardOf(db, "x")).saved_at, "and a newer one").not.toBe(card0.saved_at);
        expect(await tokenOf(db, "x"), "the token is replaced").toMatchObject({ token: "tok_new" });
        expect(token0.token, "and it replaced another").not.toBe("tok_new");
        expect(await addTherapist(db, "x", "u_new1"), "the first add").toBe("added");
        expect(await addTherapist(db, "x", "u_new2"), "the second add").toBe("added");
        expect(await addTherapist(db, "x", "u_new3"), "the third add").toBe("seat_limit_reached");

        // A repeat changes nothing.
        const snap2 = await snapshot(db);
        expect(await paid(db, "pay_c1", 20323, { token: "tok_new" }), "a repeat").toBe("already_activated");
        expect(changedTables(snap2, await snapshot(db)), "a repeat changes nothing").toEqual({});

        // (2) individual to clinic 3.
        await recorded(db, "xi", "clinic", 3, "pay_i1");
        expect(await paid(db, "pay_i1", 16936), "individual to clinic: checkout_paid").toBe("activated");
        expect(await subRow(db, "xi"), "individual to clinic: clinic v2, 3 seats, active").toMatchObject({
          status: "active",
          plan_code: "clinic",
          plan_version: 2,
          seats: 3,
        });

        // (3) A subscriber on the retired clinic v1 stays on v1.
        const v = await recorded(db, "xv", "clinic", 4, "pay_v1");
        expect(v.begin, "clinic v1/3 to 4: begin").toMatchObject({ plan_version: 1, amount_halalas: 8130 });
        expect(await paid(db, "pay_v1", 8130), "clinic v1: checkout_paid").toBe("activated");
        expect(await subRow(db, "xv"), "clinic v1: version 1, 4 seats").toMatchObject({ plan_code: "clinic", plan_version: 1, seats: 4, status: "active" });

        // (4) A wrong amount changes nothing.
        await recorded(db, "xm", "clinic", 5, "pay_m1");
        const snapM = await snapshot(db);
        expect(await paid(db, "pay_m1", 20324), "20324").toBe("amount_mismatch");
        expect(changedTables(snapM, await snapshot(db)), "a wrong amount changes nothing").toEqual({});

        // (5) A declined payment changes only its attempt.
        await recorded(db, "xd", "clinic", 5, "pay_d1");
        const snapD = await snapshot(db);
        expect(await declined(db, "pay_d1"), "checkout_declined").toBe("declined");
        const dChanges = changedTables(snapD, await snapshot(db));
        expect(changedNames(dChanges), "only the attempts table changes").toEqual(["subscription_invoice_attempts"]);
        expect(oneRow(dChanges, "subscription_invoice_attempts"), "and only that attempt").toEqual({ added: 1, removed: 1 });
        expect((await attemptByPay(db, "pay_d1")).status, "the attempt failed").toBe("failed");
        expect(await subRow(db, "xd"), "xd: still 3 seats").toMatchObject({ seats: 3 });
        expect(await addTherapist(db, "xd", "u_new4"), "xd: staff_add is still refused").toBe("seat_limit_reached");
      }),
    ONE_SERVER_MS * 4,
  );

  it(
    "T13: a change payment that no longer matches the subscription is not applied, and only its attempt changes: the clock at E, a superseded invoice, edited seats, past_due, a retired target, a renewed period, a moved period end and an override; a schedule lapses when a change is paid",
    () =>
      withCleanup(async (defer) => {
        // One template copy per case, no server. On main the first
        // plan_change_record call fails 42883.
        const fixture = async (tag: string, seeds: Seed[] = [act("x")]) => {
          const db = await planWorld(defer, tag, seeds);
          await setClock(db, T0);
          return db;
        };
        /** `checkout_paid` must answer not_applied, change only that attempt and keep the card and token. */
        const expectNotApplied = async (db: Db, clinic: string, pay: string, amount: number, label: string) => {
          const card0 = await cardOf(db, clinic);
          const token0 = await tokenOf(db, clinic);
          const sub0 = await subFull(db, clinic);
          const snap = await snapshot(db);
          expect(await paid(db, pay, amount), `${label}: checkout_paid`).toBe("not_applied");
          const changes = changedTables(snap, await snapshot(db));
          expect(changedNames(changes), `${label}: only the attempts table changes`).toEqual(["subscription_invoice_attempts"]);
          expect(oneRow(changes, "subscription_invoice_attempts"), `${label}: and only that attempt`).toEqual({ added: 1, removed: 1 });
          expect(await attemptByPay(db, pay), `${label}: the attempt succeeded`).toMatchObject({ status: "succeeded", finished: true });
          expect(await cardOf(db, clinic), `${label}: the card is kept`).toEqual(card0);
          expect(await tokenOf(db, clinic), `${label}: the token is kept`).toEqual(token0);
          expect(await subFull(db, clinic), `${label}: the subscription is unchanged`).toEqual(sub0);
        };

        // (1) The clock at E: not applied. A microsecond before E, in another copy: applied.
        const a = await fixture("t13a");
        await recorded(a, "x", "clinic", 5, "pay_c1");
        await setClock(a, E_ISO);
        await expectNotApplied(a, "x", "pay_c1", 20323, "(1) the clock at E");
        const a2 = await fixture("t13a2");
        await recorded(a2, "x", "clinic", 5, "pay_c1");
        await setClock(a2, instant(E_MS, -1));
        expect(await paid(a2, "pay_c1", 20323), "(1) a microsecond before E").toBe("activated");
        expect(await subRow(a2, "x"), "(1) 5 seats").toMatchObject({ seats: 5 });

        // (2) The first invoice voided by a second record.
        const b = await fixture("t13b");
        await recorded(b, "x", "clinic", 5, "pay_c1");
        await recorded(b, "x", "clinic", 4, "pay_c2");
        await expectNotApplied(b, "x", "pay_c1", 20323, "(2) a superseded invoice");

        // (3) The founder sets seats 4 between record and pay.
        const c = await fixture("t13c");
        await recorded(c, "x", "clinic", 5, "pay_c1");
        await founder(c, "x", `seats = 4`);
        await expectNotApplied(c, "x", "pay_c1", 20323, "(3) seats edited");

        // (4) The founder sets past_due.
        const d = await fixture("t13d");
        await recorded(d, "x", "clinic", 5, "pay_c1");
        await founder(d, "x", `status = 'past_due'`);
        await expectNotApplied(d, "x", "pay_c1", 20323, "(4) past_due");

        // (5) Individual to clinic, then clinic v2 retired and v3 created: not applied, not 55000.
        const e = await fixture("t13e", [indiv("xi")]);
        await recorded(e, "xi", "clinic", 3, "pay_i1");
        await e.query(`UPDATE plans SET active = false WHERE code = 'clinic' AND version = 2`);
        await insertPlan(e, { code: "clinic", version: 3, nameAr: CLINIC_NAME_AR, price: CLINIC_V2_PRICE, min: 2, max: 10, allowance: null, features: ["impact_dashboard"], active: true, isPublic: true });
        await expectNotApplied(e, "xi", "pay_i1", 16936, "(5) the target retired");

        // (6) The period moved by a renewal.
        const f = await fixture("t13f");
        await recorded(f, "x", "clinic", 5, "pay_c1");
        await setClock(f, instant(E_MS + HOUR));
        const charge = await charged(f, "x");
        expect(await paidR(f, charge.attempt_id, "pay_r", charge.amount_halalas), "(6) setup: the renewal is paid").toBe("renewed");
        await expectNotApplied(f, "x", "pay_c1", 20323, "(6) the period renewed");

        // (7) The founder moves the period end to E + 1 day, at T0, between record and pay.
        const g = await fixture("t13g");
        await recorded(g, "x", "clinic", 5, "pay_c1");
        await founder(g, "x", `current_period_end = ${at(instant(E_MS + DAY))}`);
        await expectNotApplied(g, "x", "pay_c1", 20323, "(7) the period end moved");

        // (8) The founder sets an override of 14000, at T0, between record and pay.
        const h = await fixture("t13h");
        await recorded(h, "x", "clinic", 5, "pay_c1");
        await founder(h, "x", `price_per_seat_override_halalas = 14000`);
        await expectNotApplied(h, "x", "pay_c1", 20323, "(8) an override");

        // (9) A schedule of clinic 2 and a paid immediate clinic 5: applied, the schedule lapses, and the renewal is at 5 seats.
        const i = await fixture("t13i");
        expect(await schedule(i, "x", ownerOf("x"), "clinic", 2), "(9) setup: schedule clinic 2").toMatchObject({ result: "scheduled" });
        expect(await scheduledId(i, "x"), "(9) setup: the schedule is live").not.toBeNull();
        await recorded(i, "x", "clinic", 5, "pay_c1");
        expect(await paid(i, "pay_c1", 20323), "(9) checkout_paid").toBe("activated");
        expect(await scheduledId(i, "x"), "(9) plan_change_scheduled is NULL").toBeNull();
        await setClock(i, instant(E_MS + HOUR));
        const renewal = await charged(i, "x");
        expect(renewal.amount_halalas, "(9) the renewal is 5 x 15000").toBe(75000);
        expect(await renewalOf(i, "x"), "(9) line 1: 5 x 15000").toMatchObject({ quantity: 5, unit: 15000, total_halalas: 75000 });
      }),
    ONE_SERVER_MS * 10,
  );

  it(
    "T14: an unpaid change invoice is ignored by the renewal, stays open and is not applied when paid late, and a webhook for its payment is a checkout event that is not yet processed",
    () =>
      withCleanup(async (defer) => {
        // One template copy, no server. On main the first plan_change_record
        // call fails 42883.
        const db = await planWorld(defer, "t14", [act("x")]);
        await setClock(db, T0);
        const change1 = await recorded(db, "x", "clinic", 5, "pay_c1");

        // The webhook for the change payment: kind checkout, not processed.
        expect(await callApp(db, RECEIVE_SQL, ["evt_c1", "payment.paid", "pay_c1", 20323, "2026-03-11T07:01:00.000Z"]), "webhook_receive for pay_c1").toEqual({
          delivery: "new",
          kind: "checkout",
          processed: false,
        });

        // The renewal with the change invoice open.
        await setClock(db, instant(E_MS + HOUR));
        expect(await invoiceOf(db, change1.number), "setup: the change invoice is open").toMatchObject({ status: "open" });
        const charge = await charged(db, "x");
        expect(charge.amount_halalas, "the renewal is 3 x 15000").toBe(45000);
        expect(charge.invoice_number, "its own invoice").not.toBe(change1.number);
        expect(await renewalOf(db, "x"), "the renewal invoice").toMatchObject({ status: "open", total_halalas: 45000, quantity: 3, unit: 15000 });
        expect(await invoiceOf(db, change1.number), "the change invoice stays open").toMatchObject({ status: "open", total_halalas: 20323 });
        expect(await subRow(db, "x"), "still 3 seats").toMatchObject({ seats: 3 });

        // Paying it later: not applied.
        const snap = await snapshot(db);
        expect(await paid(db, "pay_c1", 20323), "paying the change invoice later").toBe("not_applied");
        const changes = changedTables(snap, await snapshot(db));
        expect(changedNames(changes), "only the attempts table changes").toEqual(["subscription_invoice_attempts"]);
        expect(await invoiceOf(db, change1.number), "the change invoice is still open").toMatchObject({ status: "open", paid: false });
        expect(await subRow(db, "x"), "and the seats are still 3").toMatchObject({ seats: 3 });
      }),
    ONE_SERVER_MS * 2,
  );

  it(
    "T15: checkout_paid waits for a change being recorded and then finds its invoice void, two concurrent records for one target make one checkout and the second answers existing, and another clinic's pending change is neither reused nor voided",
    () =>
      withCleanup(async (defer) => {
        // One template copy per case, no server. On main the first
        // plan_change_record call fails 42883.
        const o = ownerOf("x");

        // (a) A records clinic 4 and holds; B's checkout_paid for the earlier pay_c1 waits.
        const a = await planWorld(defer, "t15a", [act("x")]);
        await setClock(a, T0);
        await recorded(a, "x", "clinic", 5, "pay_c1");
        const ca = await clientOn(a.url, defer);
        const cb = await clientOn(a.url, defer);
        await ca.query("BEGIN");
        await ca.query(`SELECT set_config('app.clinic_id', 'x', true)`);
        const beginA = (await ca.query(BEGIN_SQL, ["x", o, "clinic", 4])).rows[0].r as Answer;
        expect(beginA, "A: begin clinic 4").toMatchObject({ result: "ready" });
        expect(
          (await ca.query(REC_SQL, ["x", o, "clinic", beginA.plan_version, 4, beginA.amount_halalas, "pay_c2", redirectOf("pay_c2")])).rows[0].r,
          "A: record clinic 4",
        ).toMatchObject({ result: "recorded" });
        const pidB = await backendPid(cb);
        const pendingB = startOn(cb, `SELECT public.checkout_paid($1, $2, $3, $4, $5, $6, $7) AS r`, [
          "pay_c1",
          20323,
          NEW_CARD.token,
          NEW_CARD.brand,
          NEW_CARD.last4,
          NEW_CARD.month,
          NEW_CARD.year,
        ]);
        expect(await lockWait(a, pidB), "B's checkout_paid waits on A's lock").toMatchObject({ wait_event_type: "Lock" });
        await ca.query("COMMIT");
        const answerB = await pendingB;
        expect("rows" in answerB ? answerB.rows[0].r : answerB, "B after A commits").toBe("not_applied");
        expect((await subRow(a, "x")).seats, "x is still at 3 seats").toBe(3);

        // (b) Two concurrent records for one target: one checkout, and the second answers existing.
        const b = await planWorld(defer, "t15b", [act("x")]);
        await setClock(b, T0);
        const c1 = await clientOn(b.url, defer);
        const c2 = await clientOn(b.url, defer);
        await c1.query("BEGIN");
        await c1.query(`SELECT set_config('app.clinic_id', 'x', true)`);
        const begin1 = (await c1.query(BEGIN_SQL, ["x", o, "clinic", 5])).rows[0].r as Answer;
        expect(begin1, "A: begin clinic 5").toMatchObject({ result: "ready", amount_halalas: 20323 });
        expect(
          (await c1.query(REC_SQL, ["x", o, "clinic", begin1.plan_version, 5, begin1.amount_halalas, "pay_c1", redirectOf("pay_c1")])).rows[0].r,
          "A: record clinic 5",
        ).toMatchObject({ result: "recorded" });
        await c2.query("BEGIN");
        await c2.query(`SELECT set_config('app.clinic_id', 'x', true)`);
        const pid2 = await backendPid(c2);
        const pending2 = startOn(c2, REC_SQL, ["x", o, "clinic", 2, 5, 20323, "pay_c2", redirectOf("pay_c2")]);
        expect(await lockWait(b, pid2), "B's record waits on A's lock").toMatchObject({ wait_event_type: "Lock" });
        await c1.query("COMMIT");
        const answer2 = await pending2;
        expect("rows" in answer2 ? answer2.rows[0].r : answer2, "B after A commits").toEqual({
          result: "existing",
          payment_id: "pay_c1",
          redirect_url: redirectOf("pay_c1"),
        });
        await c2.query("COMMIT");
        expect(
          (await b.query(`SELECT payment_id FROM subscription_checkouts WHERE clinic_id = 'x' AND payment_id LIKE 'pay\\_c%' ORDER BY 1`)).map((r) => r.payment_id),
          "one checkout row",
        ).toEqual(["pay_c1"]);
        expect((await changesOf(b, "x")).length, "one change row").toBe(1);

        // (c) Another clinic's pending change is neither reused nor voided.
        const c = await planWorld(defer, "t15c", [act("x"), act("y")]);
        await setClock(c, T0);
        const y = await recorded(c, "y", "clinic", 5, "pay_y1");
        await setClock(c, instant(Date.parse(T0) + MINUTE));
        const forX = await begin(c, "x", o, "clinic", 5);
        expect(forX, "x's begin to clinic 5: ready, with y's target, period end and amount pending").toMatchObject({ result: "ready", amount_halalas: 20323 });
        expect(forX, "x's begin: never y's redirect").not.toHaveProperty("redirect_url");
        expect(forX, "x's begin: never y's payment").not.toHaveProperty("payment_id");
        const x = await change(c, "x", "clinic", 5, "pay_x1");
        expect(x.record, "x records clinic 5").toMatchObject({ result: "recorded" });
        expect(await invoiceOf(c, y.number), "y's change invoice is still open").toMatchObject({ status: "open", voided: false });
        expect(await paid(c, "pay_y1", 20323), "y's checkout_paid").toBe("activated");
        expect(await subRow(c, "y"), "y: 5 seats").toMatchObject({ seats: 5, status: "active" });
        expect((await subRow(c, "x")).seats, "x: still 3 seats").toBe(3);
      }),
    ONE_SERVER_MS * 5,
  );
});
