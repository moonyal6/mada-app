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
// T1–T9 of #141 (Change seats or plan), part 141a-0: the database half of
// scheduled changes and the proration rule, written before the implementation,
// in a separate session, from the approved spec (v3). PR 141a-0 ships them with
// no migration, so every one is red on main by design, until 141a merges
// migrations/0027_plan_changes.sql. The three edits E1 to E3 are in
// pg-migrations (the ledger, the text "twenty-seven", the column map, the keys),
// pg-clinic-schema (S1, the ledger) and pg-staff (M6, the four function
// signatures), each marked "#141 (PR 141a-0)".
//
// What each does on main, where migrations/0027_plan_changes.sql doesn't exist:
//  - T1: the 0001-0026 control passes, then reading 0027_plan_changes.sql gives
//    ENOENT, not "applied" and not P0001.
//  - T2: the catalog read finds no subscription_changes (42P01 or an empty
//    catalog) and none of the eight functions but renewal_begin.
//  - T3: billing_days and proration_halalas fail 42883 (no such function).
//  - T4, T5, T9: the first plan_change_* call fails 42883.
//  - T6: plan_change_schedule fails 42883.
//  - T7, T8: plan_change_schedule fails 42883.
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
// clinic's context, as the owner's request would; renewal_* run as mada_app
// with no context, as the pass would.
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
/** `E`, as `new Date(...).toISOString()` prints it. */
const E_ISO_MS = new Date(E_ISO).toISOString();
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
const UNDO_SQL = `SELECT public.plan_change_undo($1::text, $2::text) AS r`;
const STATE_SQL = `SELECT public.plan_change_state($1::text, $2::text) AS r`;

/** `plan_change_begin` as mada_app in `clinic`'s context; `as` is the clinic argument when it differs. */
async function begin(db: Db, clinic: string, actor: string | null, plan: string | null, seats: number | null, as: string | null = clinic): Promise<Answer> {
  return norm((await inClinic(db, clinic, BEGIN_SQL, [as, actor, plan, seats])) as Answer);
}
async function schedule(db: Db, clinic: string, actor: string | null, plan: string | null, seats: number | null, as: string | null = clinic): Promise<Answer> {
  return norm((await inClinic(db, clinic, SCHEDULE_SQL, [as, actor, plan, seats])) as Answer);
}
async function undo(db: Db, clinic: string, actor: string | null, as: string | null = clinic): Promise<Answer> {
  return norm((await inClinic(db, clinic, UNDO_SQL, [as, actor])) as Answer);
}
async function state(db: Db, clinic: string, actor: string | null, as: string | null = clinic): Promise<Answer> {
  return norm((await inClinic(db, clinic, STATE_SQL, [as, actor])) as Answer);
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

const dueR = (db: Db) => callApp(db, `SELECT public.renewal_due() AS r`) as Promise<string[]>;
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

const activeIn = async (db: Db, clinic: string) =>
  Number((await db.query(`SELECT count(*)::int AS n FROM memberships WHERE clinic_id = $1 AND deactivated_at IS NULL`, [clinic]))[0].n);

const ADD = `SELECT public.staff_add($1, $2, $3, $4, $5, $6) AS r`;
const DEACTIVATE = `SELECT public.staff_deactivate($1, $2, $3) AS r`;
const REACTIVATE = `SELECT public.staff_reactivate($1, $2, $3) AS r`;
let phoneSeq = 0;
const addTherapist = (db: Db, clinic: string, id: string) =>
  inClinic(db, clinic, ADD, [clinic, ownerOf(clinic), id, "معالج جديد", `+9665001${String(10000 + ++phoneSeq)}`, null]);

/* ─── The migration ────────────────────────────────────────────────────── */

const MIGRATION = "0027_plan_changes.sql";
const BEFORE_0027 = [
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
];

const WRITERS = ["plan_change_begin", "plan_change_schedule", "plan_change_state", "plan_change_undo"];
const HELPERS = ["billing_days", "plan_change_scheduled", "proration_halalas"];
const EIGHT = [...HELPERS, ...WRITERS, "renewal_begin"].sort();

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

describe("plan changes (#141, 141a)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "T1: 0027_plan_changes.sql under a NOSUPERUSER BYPASSRLS owner applies; under an owner without BYPASSRLS it fails P0001 naming the role and leaves no subscription_changes and renewal_begin as 0025 made it",
    () =>
      withCleanup(async (defer) => {
        // The guard. No server. On main (a) gives ENOENT, not "applied", and
        // (c) gives ENOENT, not P0001.
        const stateOf = async (db: Db) => ({
          table: (await db.query(`SELECT to_regclass('public.subscription_changes')::text AS t`))[0].t,
          renewalBegin: (await db.query(`SELECT prosrc FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'renewal_begin'`)).map((r) => r.prosrc),
        });

        // (a) A BYPASSRLS owner that isn't a superuser: 0001–0026, then 0027.
        const a = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(a.url, BEFORE_0027), `(a) control: 0001–0026 as ${a.role}`).toEqual(applied(BEFORE_0027));
        const control = await stateOf(a.db);
        expect(control.table, "(a) control: no subscription_changes yet").toBeNull();
        expect(control.renewalBegin, "(a) control: renewal_begin is 0025's text").toEqual([functionBody("0025_renewal_retries.sql", "renewal_begin") + "\n"]);
        expect(await applyEach(a.url, [MIGRATION]), `(a) ${MIGRATION} as ${a.role}`).toEqual(applied([MIGRATION]));
        const after = await stateOf(a.db);
        expect(after.table, "(a) subscription_changes exists").toBe("subscription_changes");
        expect(after.renewalBegin, "(a) renewal_begin was replaced").not.toEqual(control.renewalBegin);

        // (b) The same files as an owner without BYPASSRLS.
        const b = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(b.url, BEFORE_0027), `(b) control: 0001–0026 as ${b.role}`).toEqual(applied(BEFORE_0027));
        const bBefore = await stateOf(b.db);
        await runOn(testDatabaseUrl(), `ALTER ROLE ${b.role} NOBYPASSRLS`);
        const err = await pgError(() => applyAs(b.url, readMigration(MIGRATION)));
        expect(err, `(c) ${MIGRATION} as ${b.role} without BYPASSRLS`).toMatchObject({
          code: "P0001",
          message: expect.stringContaining(b.role),
        });
        const bAfter = await stateOf(b.db);
        expect(bAfter.table, "(c) no subscription_changes is left behind").toBeNull();
        expect(bAfter, "(c) and renewal_begin is as 0025 made it").toEqual(bBefore);
        expect(bAfter.renewalBegin, "(c) which is 0025's text").toEqual([functionBody("0025_renewal_retries.sql", "renewal_begin") + "\n"]);
      }),
    ONE_SERVER_MS * 2,
  );

  it(
    "T2: the subscription_changes table, its constraints, policy, triggers and (no) grants, the three helpers, the four writers and renewal_begin have the specified shape, attributes, grants and clean bodies; the rows are immutable and each broken rule names its constraint",
    () =>
      withCleanup(async (defer) => {
        // One template copy, no server. On main the table doesn't exist and the
        // seven new functions are missing.
        const db = await planWorld(defer, "t2", [act("x", { used: 3 })]);
        const TABLE = "subscription_changes";

        // The columns.
        const cols = await db.query(
          `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null, a.attidentity::text AS identity,
                  pg_get_expr(d.adbin, d.adrelid) AS dflt
           FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
           WHERE a.attrelid = 'public.subscription_changes'::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
        );
        const col = (name: string, type: string, notNull: boolean, identity = "") => ({ name, type, not_null: notNull, identity, dflt: null });
        expect(cols, "the columns, in order, no default besides the identity").toEqual([
          col("id", "bigint", true, "a"),
          col("clinic_id", "text", true),
          col("kind", "text", true),
          col("period_end", "timestamp with time zone", true),
          col("from_plan_code", "text", true),
          col("from_plan_version", "integer", true),
          col("from_seats", "integer", true),
          col("to_plan_code", "text", false),
          col("to_plan_version", "integer", false),
          col("to_seats", "integer", false),
          col("invoice_number", "integer", false),
          col("requested_by", "text", true),
          col("created_at", "timestamp with time zone", true),
        ]);

        // The constraints, by exact name and type, with their column lists.
        const cons = await db.query(
          `SELECT k.conname, k.contype::text AS contype,
                  (SELECT array_agg(a.attname::text ORDER BY n.i) FROM unnest(k.conkey) WITH ORDINALITY AS n(attnum, i)
                     JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = n.attnum) AS cols,
                  CASE WHEN k.contype = 'f' THEN k.confrelid::regclass::text END AS ref,
                  CASE WHEN k.contype = 'f' THEN (SELECT array_agg(a.attname::text ORDER BY n.i) FROM unnest(k.confkey) WITH ORDINALITY AS n(attnum, i)
                     JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = n.attnum) END AS ref_cols
           FROM pg_constraint k WHERE k.conrelid = 'public.subscription_changes'::regclass AND k.contype IN ('p', 'u', 'f', 'c')`,
        );
        const fk = (conname: string, c: string[], ref: string, refCols: string[]) => ({ conname, contype: "f", cols: c, ref, ref_cols: refCols });
        const check = (conname: string) => ({ conname, contype: "c", cols: expect.anything(), ref: null, ref_cols: null });
        expect(
          sorted(cons, (r) => String(r.conname)).map((r) => (r.contype === "c" ? { ...r, cols: expect.anything() } : r)),
          "the constraints, exactly these",
        ).toEqual(
          sorted(
            [
              { conname: "subscription_changes_pkey", contype: "p", cols: ["id"], ref: null, ref_cols: null },
              { conname: "subscription_changes_invoice_number_key", contype: "u", cols: ["invoice_number"], ref: null, ref_cols: null },
              fk("subscription_changes_clinic_id_fkey", ["clinic_id"], "clinics", ["id"]),
              fk("subscription_changes_from_plan_fkey", ["from_plan_code", "from_plan_version"], "plans", ["code", "version"]),
              fk("subscription_changes_to_plan_fkey", ["to_plan_code", "to_plan_version"], "plans", ["code", "version"]),
              fk("subscription_changes_invoice_fkey", ["invoice_number", "clinic_id"], "subscription_invoices", ["number", "clinic_id"]),
              fk("subscription_changes_requested_by_fkey", ["requested_by"], "staff", ["id"]),
              check("subscription_changes_kind_check"),
              check("subscription_changes_seats_check"),
              check("subscription_changes_shape_check"),
            ],
            (r) => String(r.conname),
          ),
        );

        // Row security and the policy.
        expect(
          await db.query(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.subscription_changes'::regclass`),
          "ENABLE and FORCE row security",
        ).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
        expect(
          await db.query(
            `SELECT policyname, cmd, qual ~ 'app\\.clinic_id' AS using_names_clinic, with_check ~ 'app\\.clinic_id' AS check_names_clinic
             FROM pg_policies WHERE schemaname = 'public' AND tablename = $1`,
            [TABLE],
          ),
          "one FOR ALL clinic_isolation policy",
        ).toEqual([{ policyname: "clinic_isolation", cmd: "ALL", using_names_clinic: true, check_names_clinic: true }]);

        // The triggers.
        const triggers = await db.query(
          `SELECT t.tgname, t.tgenabled, p.proname,
                  concat_ws(' OR ', CASE WHEN t.tgtype & 4 > 0 THEN 'INSERT' END, CASE WHEN t.tgtype & 16 > 0 THEN 'UPDATE' END,
                            CASE WHEN t.tgtype & 8 > 0 THEN 'DELETE' END, CASE WHEN t.tgtype & 32 > 0 THEN 'TRUNCATE' END) AS events,
                  CASE WHEN t.tgtype & 2 > 0 THEN 'BEFORE' WHEN t.tgtype & 64 > 0 THEN 'INSTEAD OF' ELSE 'AFTER' END AS timing,
                  CASE WHEN t.tgtype & 1 > 0 THEN 'ROW' ELSE 'STATEMENT' END AS level
           FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
           WHERE NOT t.tgisinternal AND t.tgrelid = 'public.subscription_changes'::regclass`,
        );
        expect(sorted(triggers, (r) => String(r.tgname)), "exactly the two triggers").toEqual([
          { tgname: "subscription_changes_no_change", tgenabled: "O", proname: "payments_refuse", events: "UPDATE OR DELETE", timing: "BEFORE", level: "ROW" },
          { tgname: "subscription_changes_no_truncate", tgenabled: "O", proname: "payments_refuse", events: "TRUNCATE", timing: "BEFORE", level: "STATEMENT" },
        ]);

        // No privilege for mada_app.
        const privileges = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"];
        expect(
          (
            await db.query(
              `SELECT p AS priv FROM unnest($1::text[]) AS p WHERE has_table_privilege('mada_app', 'public.subscription_changes'::regclass, p) ORDER BY 1`,
              [privileges],
            )
          ).map((r) => r.priv),
          "has_table_privilege for mada_app",
        ).toEqual([]);

        // The functions.
        const fns = sorted(
          await db.query(
            `SELECT p.proname, p.oid::regprocedure::text AS signature, p.prosecdef, l.lanname AS lang, p.provolatile::text AS volatility, p.proisstrict,
                    p.proconfig, pg_get_function_result(p.oid) AS result,
                    has_function_privilege('mada_app', p.oid, 'EXECUTE') AS app_may,
                    (p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')) AS public_may,
                    (SELECT coalesce(json_agg(g.who ORDER BY g.who), '[]'::json) FROM (
                       SELECT coalesce(r.rolname, a.grantee::text) AS who FROM aclexplode(p.proacl) a
                         LEFT JOIN pg_roles r ON r.oid = a.grantee WHERE a.grantee <> p.proowner) g) AS non_owner_grantees,
                    p.prosrc
             FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
             WHERE p.pronamespace = 'public'::regnamespace AND p.proname = ANY($1::text[])`,
            [EIGHT],
          ),
          (f) => String(f.proname),
        );
        expect(
          fns.map((f) => f.proname),
          "exactly the eight functions, one each",
        ).toEqual(EIGHT);
        const byName = Object.fromEntries(fns.map((f) => [f.proname as string, f]));
        expect(
          Object.fromEntries(fns.map((f) => [f.proname as string, f.signature])),
          "the signatures",
        ).toEqual({
          billing_days: "billing_days(timestamp with time zone,timestamp with time zone)",
          plan_change_begin: "plan_change_begin(text,text,text,integer)",
          plan_change_schedule: "plan_change_schedule(text,text,text,integer)",
          plan_change_scheduled: "plan_change_scheduled(text)",
          plan_change_state: "plan_change_state(text,text)",
          plan_change_undo: "plan_change_undo(text,text)",
          proration_halalas: "proration_halalas(bigint,integer,integer)",
          renewal_begin: "renewal_begin(text)",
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
        const invoker = (lang: string, volatility: string, result: string) => ({
          prosecdef: false,
          lang,
          volatility,
          result,
          app_may: false,
          public_may: false,
          grantees: [],
          config: ["search_path=public, pg_temp"],
        });
        const writer = {
          prosecdef: true,
          lang: "plpgsql",
          volatility: "v",
          result: "jsonb",
          app_may: true,
          public_may: false,
          grantees: ["mada_app"],
          config: ["search_path=public, pg_temp"],
        };
        expect(attrs(byName.billing_days), "billing_days: invoker, sql, STABLE, nobody may execute it").toEqual(invoker("sql", "s", "integer"));
        expect(byName.billing_days.proisstrict, "billing_days is STRICT").toBe(true);
        expect(attrs(byName.proration_halalas), "proration_halalas: invoker, plpgsql, IMMUTABLE").toEqual(invoker("plpgsql", "i", "bigint"));
        expect(byName.proration_halalas.proisstrict, "proration_halalas is STRICT").toBe(true);
        expect(attrs(byName.plan_change_scheduled), "plan_change_scheduled: invoker, plpgsql, STABLE").toEqual(invoker("plpgsql", "s", "bigint"));
        for (const w of WRITERS) expect(attrs(byName[w]), `${w}: definer, plpgsql, VOLATILE, search_path only, mada_app only`).toEqual(writer);
        expect(attrs(byName.renewal_begin), "renewal_begin: as #139 T2").toEqual(writer);

        // Bodies: #139's rules, plus no exception handler.
        const allTables = (await db.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`)).map((r) => r.tablename as string);
        expect(allTables, "setup: the table list includes the new table").toEqual(expect.arrayContaining([TABLE, "clinics", "seat_limit_events"]));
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
        ).toEqual(Object.fromEntries(EIGHT.map((n) => [n, clean])));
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

        // As mada_app in c1's context: no SELECT, no INSERT.
        expect(
          (await pgError(() => runTx(db.url, { clinic: "c1" }, [`SELECT count(*) FROM subscription_changes`])))?.code,
          "mada_app: SELECT",
        ).toBe("42501");
        expect(
          (
            await pgError(() =>
              runTx(db.url, { clinic: "c1" }, [
                {
                  sql: `INSERT INTO subscription_changes(clinic_id, kind, period_end, from_plan_code, from_plan_version, from_seats, requested_by, created_at)
                        VALUES ('c1', 'undo', $1, 'clinic', 2, 3, 'own_x', now())`,
                  params: [E_ISO],
                },
              ]),
            )
          )?.code,
          "mada_app: INSERT",
        ).toBe("42501");

        // As admin: valid rows are stored (a control), then immutable.
        const insertRow = (kind: string, to: [string | null, number | null, number | null], invoice: number | null = null) =>
          db.query(
            `INSERT INTO subscription_changes(clinic_id, kind, period_end, from_plan_code, from_plan_version, from_seats,
                                              to_plan_code, to_plan_version, to_seats, invoice_number, requested_by, created_at)
             VALUES ('x', $1, $2, 'clinic', 2, 3, $3, $4, $5, $6, 'own_x', now())`,
            [kind, E_ISO, to[0], to[1], to[2], invoice],
          );
        await insertRow("scheduled", ["clinic", 2, 2]);
        await insertRow("undo", [null, null, null]);
        await db.query(`
          DO $$
          DECLARE n integer;
          BEGIN
            INSERT INTO subscription_invoices(clinic_id, period_start, period_end, subtotal_halalas, vat_rate_basis_points, vat_halalas, total_halalas, status)
            VALUES ('x', '2026-03-11T07:00:00Z', '${E_ISO}', 100, 0, 0, 100, 'open') RETURNING number INTO n;
            INSERT INTO subscription_invoice_lines(invoice_number, clinic_id, line_no, kind, description, quantity, unit_price_halalas, amount_halalas)
            VALUES (n, 'x', 1, 'proration', 'اختبار', 1, 100, 100);
            INSERT INTO subscription_changes(clinic_id, kind, period_end, from_plan_code, from_plan_version, from_seats,
                                             to_plan_code, to_plan_version, to_seats, invoice_number, requested_by, created_at)
            VALUES ('x', 'immediate', '${E_ISO}', 'clinic', 2, 3, 'clinic', 2, 4, n, 'own_x', now());
          END
          $$`);
        expect(
          (await db.query(`SELECT kind FROM subscription_changes ORDER BY id`)).map((r) => r.kind),
          "control: a scheduled, an undo and an immediate row are stored",
        ).toEqual(["scheduled", "undo", "immediate"]);
        expect((await pgError(() => db.query(`UPDATE subscription_changes SET from_seats = 9`)))?.code, "UPDATE").toBe("55000");
        expect((await pgError(() => db.query(`DELETE FROM subscription_changes`)))?.code, "DELETE").toBe("55000");
        expect((await pgError(() => db.query(`TRUNCATE subscription_changes`)))?.code, "TRUNCATE").toBe("55000");

        // Each broken rule names its constraint (the first by name, so each row breaks one rule).
        const shape = await pgError(() => insertRow("immediate", ["clinic", 2, 4]));
        expect({ code: shape?.code, constraint: shape?.constraint }, "an immediate row with no invoice").toEqual({
          code: "23514",
          constraint: "subscription_changes_shape_check",
        });
        const kind = await pgError(() => insertRow("other", ["clinic", 2, 4]));
        expect({ code: kind?.code, constraint: kind?.constraint }, "an unknown kind").toEqual({
          code: "23514",
          constraint: "subscription_changes_kind_check",
        });
        const seats = await pgError(() => insertRow("scheduled", ["clinic", 2, 0]));
        expect({ code: seats?.code, constraint: seats?.constraint }, "to_seats 0").toEqual({
          code: "23514",
          constraint: "subscription_changes_seats_check",
        });
      }),
    ONE_SERVER_MS * 2,
  );

  it(
    "T3: billing_days counts Riyadh calendar days and proration_halalas rounds up to the halala, in any session time zone, and refuses bad inputs with 22023",
    () =>
      withCleanup(async (defer) => {
        // One template copy, no server. On main every call fails 42883.
        const db = await templateCopy(defer, "t3");
        const S3 = "2026-03-10T12:34:56.789Z";
        const E4 = "2026-03-31T12:00:00Z";
        const justBeforeE = instant(E_MS, -1);
        const days: Array<[string, string, number | null]> = [
          [S_ISO, E_ISO, 31],
          [T0, E_ISO, 21],
          ["2026-03-10T20:59:59.999999Z", E_ISO, 22],
          ["2026-03-10T21:00:00Z", E_ISO, 21],
          [justBeforeE, E_ISO, 1],
          ["2026-01-31T21:00:00Z", "2026-02-28T21:00:00Z", 28],
          ["2026-03-31T06:00:00Z", E4, 1],
          ["2026-03-01T00:00:00Z", E4, 31],
        ];
        const prorations: Array<[number, number, number, number]> = [
          [30000, 21, 31, 20323],
          [30000, 22, 31, 21291],
          [30000, 31, 31, 30000],
          [30000, 1, 31, 968],
          [25000, 21, 31, 16936],
          [12000, 21, 31, 8130],
          [30000, 14, 28, 15000],
          [2, 21, 31, 2],
          [1, 1, 31, 1],
          [2147483647, 31, 31, 2147483647],
          [2147483647, 30, 31, 2078209981],
        ];
        for (const zone of ["UTC", "Asia/Riyadh", "America/New_York"]) {
          const client = await clientOn(db.ownerUrl, defer);
          await client.query(`SELECT set_config('TimeZone', $1, false)`, [zone]);
          const q = async (sql: string, params: unknown[]) => (await client.query(sql, params)).rows[0].r as unknown;

          for (const [from, to, want] of days) {
            expect(
              await q(`SELECT public.billing_days($1::timestamptz, $2::timestamptz) AS r`, [from, to]),
              `${zone}: billing_days(${from}, ${to})`,
            ).toBe(want);
          }
          expect(
            await q(`SELECT public.billing_days($1::timestamptz, public.billing_period_end($1::timestamptz)) AS r`, [S3]),
            `${zone}: billing_days(S3, billing_period_end(S3))`,
          ).toBe(31);
          expect(
            await q(
              `SELECT public.billing_days(public.billing_period_end($1::timestamptz) - interval '1 microsecond', public.billing_period_end($1::timestamptz)) AS r`,
              [S3],
            ),
            `${zone}: the last day of S3's period`,
          ).toBe(1);
          expect(await q(`SELECT public.billing_days(NULL::timestamptz, $1::timestamptz) AS r`, [E_ISO]), `${zone}: NULL from`).toBeNull();
          expect(await q(`SELECT public.billing_days($1::timestamptz, NULL::timestamptz) AS r`, [E_ISO]), `${zone}: NULL end`).toBeNull();

          for (const [delta, d, period, want] of prorations) {
            expect(
              String(await q(`SELECT public.proration_halalas($1::bigint, $2::integer, $3::integer) AS r`, [delta, d, period])),
              `${zone}: proration_halalas(${delta}, ${d}, ${period})`,
            ).toBe(String(want));
          }
          const bad: Array<[string, number, number, number]> = [
            ["delta 0", 0, 21, 31],
            ["delta -1", -1, 21, 31],
            ["days 0", 30000, 0, 31],
            ["days 32 with period 31", 30000, 32, 31],
            ["period 0", 30000, 21, 0],
          ];
          for (const [label, delta, d, period] of bad) {
            const err = await pgError(() => client.query(`SELECT public.proration_halalas($1::bigint, $2::integer, $3::integer) AS r`, [delta, d, period]));
            expect(err?.code, `${zone}: ${label}`).toBe("22023");
            await client.query("SELECT 1");
          }
        }
      }),
    ONE_SERVER_MS * 2,
  );

  it(
    "T4: plan_change_begin refuses NULL and blank arguments and answers forbidden, not_allowed, invalid_plan, seats_out_of_range, no_change, ready and schedule as specified, from the target version's range and the D2 rule, and writes nothing",
    () =>
      withCleanup(async (defer) => {
        // One template copy for the main fixture, no server. On main every call fails 42883.
        const seeds: Seed[] = [
          act("x"),
          indiv("xi"),
          act("xv", { plan: "v1" }),
          act("tr", { status: "trialing" }),
          act("co", { status: "comped" }),
          act("pd", { status: "past_due" }),
          act("ro", { status: "read_only" }),
          act("ca", { status: "cancelled" }),
          act("ov", { override: 14000 }),
          act("en", { plan: "ent", override: 40000 }),
          act("ne", { end: null }),
        ];
        const db = await planWorld(defer, "t4", seeds);
        await addStaff(db, "own_c1", "c1", "owner");
        await setClock(db, T0);
        const snap0 = await snapshot(db);
        const own = ownerOf;
        const x = (plan: string | null, seats: number | null, actor: string | null = own("x")) => begin(db, "x", actor, plan, seats);

        // 22023: a NULL or blank clinic, actor or plan code, and NULL seats.
        const codes: Record<string, string | undefined> = {
          "NULL clinic": (await pgError(() => begin(db, "x", own("x"), "clinic", 4, null)))?.code,
          "blank clinic": (await pgError(() => begin(db, "x", own("x"), "clinic", 4, "  ")))?.code,
          "NULL actor": (await pgError(() => x("clinic", 4, null)))?.code,
          "blank actor": (await pgError(() => x("clinic", 4, "")))?.code,
          "NULL plan": (await pgError(() => x(null, 4)))?.code,
          "blank plan": (await pgError(() => x(" ", 4)))?.code,
          "NULL seats": (await pgError(() => x("clinic", null)))?.code,
        };
        expect(codes, "NULL and blank arguments").toEqual({
          "NULL clinic": "22023",
          "blank clinic": "22023",
          "NULL actor": "22023",
          "blank actor": "22023",
          "NULL plan": "22023",
          "blank plan": "22023",
          "NULL seats": "22023",
        });

        // forbidden.
        const forbidden = { result: "forbidden" };
        expect(await x("clinic", 5, therapistOf("x")), "the therapist").toEqual(forbidden);
        expect(await x("clinic", 5, deadOwnerOf("x")), "a deactivated owner").toEqual(forbidden);
        expect(await x("clinic", 5, "own_c1"), "c1's owner on x").toEqual(forbidden);

        // not_allowed: every status but active, an override, enterprise, no end.
        const notAllowed = { result: "not_allowed" };
        for (const [clinic, label] of [
          ["tr", "trialing"],
          ["co", "comped"],
          ["pd", "past_due"],
          ["ro", "read_only"],
          ["ca", "cancelled"],
          ["ov", "active with an override"],
          ["en", "enterprise with an override"],
          ["ne", "no period end"],
        ] as const) {
          expect(await begin(db, clinic, own(clinic), "clinic", 5), label).toEqual(notAllowed);
        }

        // invalid_plan.
        expect(await x("enterprise", 3), "enterprise").toEqual({ result: "invalid_plan" });
        expect(await x("gold", 3), "gold").toEqual({ result: "invalid_plan" });

        // seats_out_of_range, by the target version's range.
        expect(await x("clinic", 1), "x/3 asking clinic 1").toEqual({ result: "seats_out_of_range", min: 2, max: 10 });
        expect(await x("clinic", 11), "x/3 asking clinic 11").toEqual({ result: "seats_out_of_range", min: 2, max: 10 });
        expect(await x("individual", 2), "x/3 asking individual 2").toEqual({ result: "seats_out_of_range", min: 1, max: 1 });
        expect(await begin(db, "xv", own("xv"), "clinic", 7), "a clinic v1 subscriber asking clinic 7: its own version's range").toEqual({
          result: "seats_out_of_range",
          min: 2,
          max: 6,
        });

        // no_change.
        expect(await x("clinic", 3), "x/3 asking clinic 3").toEqual({ result: "no_change" });

        // ready.
        expect(await x("clinic", 5), "x/3 to clinic 5").toEqual({
          result: "ready",
          plan_version: 2,
          amount_halalas: 20323,
          description: "مقاعد إضافية حتى نهاية الفترة الحالية: العيادة",
          days_left: 21,
          period_days: 31,
        });
        expect(await begin(db, "xi", own("xi"), "clinic", 3), "individual/1 to clinic 3").toMatchObject({
          result: "ready",
          plan_version: 2,
          amount_halalas: 16936,
          description: "الانتقال إلى العيادة حتى نهاية الفترة الحالية، بعد خصم ما تبقى من الفردي",
          days_left: 21,
          period_days: 31,
        });
        expect(await begin(db, "xv", own("xv"), "clinic", 4), "clinic v1/3 to clinic 4").toMatchObject({
          result: "ready",
          plan_version: 1,
          amount_halalas: 8130,
        });

        // schedule.
        expect(await x("clinic", 2), "x/3 to clinic 2").toEqual({ result: "schedule", plan_version: 2, period_end: E_ISO_MS });
        expect(await x("individual", 1), "x/3 to individual 1").toEqual({ result: "schedule", plan_version: 1, period_end: E_ISO_MS });

        expect(changedTables(snap0, await snapshot(db)), "nothing is written by any call so far").toEqual({});

        // The period's edges, on x: the end is exclusive, the start inclusive.
        await setClock(db, E_ISO);
        expect(await x("clinic", 5), "the clock at E exactly").toEqual(notAllowed);
        await setClock(db, instant(Date.parse(S_ISO), -1));
        expect(await x("clinic", 5), "the clock a microsecond before S").toEqual(notAllowed);
        await setClock(db, S_ISO);
        expect(await x("clinic", 5), "the clock at S: the start is inclusive").toMatchObject({ result: "ready", days_left: 31, period_days: 31 });
        await setClock(db, instant(E_MS, -1));
        expect(await x("clinic", 5), "the clock a microsecond before E: the last day").toMatchObject({ result: "ready", days_left: 1, amount_halalas: 968 });
        expect(changedTables(snap0, await snapshot(db)), "nothing is written by any call").toEqual({});

        // D2's edges, each in its own copy with clinic v3 at a given price.
        const edge = async (tag: string, price: number, extra: Seed[] = []) => {
          const d = await planWorld(defer, tag, [indiv("i1"), ...extra], { v3: price });
          await setClock(d, T0);
          return d;
        };
        const d0 = await edge("t4a", 10000);
        expect(await begin(d0, "i1", own("i1"), "clinic", 2), "v3 at 10000: individual/1 to clinic 2, delta 0").toMatchObject({
          result: "schedule",
          plan_version: 3,
        });
        const d1 = await edge("t4b", 9000, [act("c3", { plan: "v3", seats: 2 })]);
        expect(await begin(d1, "i1", own("i1"), "clinic", 2), "v3 at 9000: individual/1 to clinic 2, delta < 0").toMatchObject({ result: "schedule" });
        expect(await begin(d1, "c3", own("c3"), "individual", 1), "v3 at 9000: clinic v3/2 to individual 1, fewer seats and delta +2000").toMatchObject({
          result: "schedule",
          plan_version: 1,
        });
        const d2 = await edge("t4c", 10001);
        expect(await begin(d2, "i1", own("i1"), "clinic", 2), "v3 at 10001: delta 2").toMatchObject({
          result: "ready",
          plan_version: 3,
          amount_halalas: 2,
        });
        const d3 = await edge("t4d", 1_000_000_000);
        expect((await pgError(() => begin(d3, "i1", own("i1"), "clinic", 3)))?.code, "v3 at 1000000000 with 3 seats: the amount doesn't fit").toBe("22003");
      }),
    ONE_SERVER_MS * 5,
  );

  it(
    "T5: plan_change_schedule writes one scheduled row and nothing else, a later request replaces it, undo ends it, and neither works for a therapist, at the period end or once a renewal row exists",
    () =>
      withCleanup(async (defer) => {
        // One template copy per case, no server. On main every call fails 42883.
        const db = await planWorld(defer, "t5", [act("x")]);
        await setClock(db, T0);
        const o = ownerOf("x");

        // schedule clinic 2: exactly one row.
        const snap = await snapshot(db);
        expect(await schedule(db, "x", o, "clinic", 2), "schedule clinic 2").toEqual({ result: "scheduled", period_end: E_ISO_MS });
        const changes = changedTables(snap, await snapshot(db));
        expect(Object.keys(changes), "only subscription_changes changes").toEqual(["subscription_changes"]);
        expect({ added: changes.subscription_changes.added.length, removed: changes.subscription_changes.removed.length }, "one row added").toEqual({
          added: 1,
          removed: 0,
        });
        expect(await changesOf(db, "x"), "the row").toEqual([
          {
            kind: "scheduled",
            from_plan_code: "clinic",
            from_plan_version: 2,
            from_seats: 3,
            to_plan_code: "clinic",
            to_plan_version: 2,
            to_seats: 2,
            period_end: E_ISO,
            invoice_number: null,
            requested_by: o,
          },
        ]);
        const s1 = await state(db, "x", o);
        expect(s1.result, "the state is ok").toBe("ok");
        expect(s1.scheduled, "the state shows the schedule").toEqual({
          plan_code: "clinic",
          plan_version: 2,
          name_ar: CLINIC_NAME_AR,
          seats: 2,
          price_per_seat_halalas: CLINIC_V2_PRICE,
        });

        // A second schedule replaces the first.
        expect(await schedule(db, "x", o, "individual", 1), "schedule individual 1").toEqual({ result: "scheduled", period_end: E_ISO_MS });
        expect((await changesOf(db, "x")).map((r) => r.kind), "a new row").toEqual(["scheduled", "scheduled"]);
        const s2 = await state(db, "x", o);
        expect(s2.result, "the state is ok after the replace").toBe("ok");
        expect(s2.scheduled, "the state shows individual").toEqual({
          plan_code: "individual",
          plan_version: 1,
          name_ar: INDIVIDUAL_NAME_AR,
          seats: 1,
          price_per_seat_halalas: INDIVIDUAL_PRICE,
        });

        // Undo.
        expect(await undo(db, "x", o), "undo").toEqual({ result: "undone" });
        const rows = await changesOf(db, "x");
        expect(rows.map((r) => r.kind), "one undo row").toEqual(["scheduled", "scheduled", "undo"]);
        expect(rows[2], "the undo row").toEqual({
          kind: "undo",
          from_plan_code: "clinic",
          from_plan_version: 2,
          from_seats: 3,
          to_plan_code: null,
          to_plan_version: null,
          to_seats: null,
          period_end: E_ISO,
          invoice_number: null,
          requested_by: o,
        });
        expect(await state(db, "x", o), "the state shows nothing scheduled").toMatchObject({ result: "ok", scheduled: null });
        expect(await noWrite(db, "a second undo", () => undo(db, "x", o)), "a second undo").toEqual({ result: "nothing_scheduled" });

        // An increase is not scheduled; the therapist and a deactivated owner can't undo.
        expect(await noWrite(db, "schedule clinic 5", () => schedule(db, "x", o, "clinic", 5)), "schedule clinic 5 (an increase)").toMatchObject({ result: "ready" });
        await schedule(db, "x", o, "clinic", 2);
        expect(await noWrite(db, "undo by the therapist", () => undo(db, "x", therapistOf("x"))), "undo by the therapist").toEqual({ result: "forbidden" });
        expect(await noWrite(db, "undo by a deactivated owner", () => undo(db, "x", deadOwnerOf("x"))), "undo by a deactivated owner").toEqual({
          result: "forbidden",
        });

        // At the period end both are refused.
        await setClock(db, E_ISO);
        expect(await noWrite(db, "undo at E", () => undo(db, "x", o)), "undo at E").toEqual({ result: "not_allowed" });
        expect(await noWrite(db, "schedule at E", () => schedule(db, "x", o, "clinic", 2)), "schedule at E").toEqual({ result: "not_allowed" });

        // A renewal row for (x, E) blocks them a microsecond before E.
        const r = await planWorld(defer, "t5r", [act("x")]);
        // #141 (PR 141a-0, tests review): a live schedule must exist before the renewal row, so the
        // renewal-row liveness test (D7) and step 4's refusals are both exercised.
        await setClock(r, T0);
        expect(await schedule(r, "x", o, "clinic", 2), "setup: x scheduled before the renewal row").toMatchObject({ result: "scheduled" });
        await r.query(`
          DO $$
          DECLARE n integer;
          BEGIN
            INSERT INTO subscription_invoices(clinic_id, period_start, period_end, subtotal_halalas, vat_rate_basis_points, vat_halalas, total_halalas, status)
            VALUES ('x', '${E_ISO}', public.billing_period_end('${E_ISO}'::timestamptz), 45000, 0, 0, 45000, 'open') RETURNING number INTO n;
            INSERT INTO subscription_invoice_lines(invoice_number, clinic_id, line_no, kind, description, quantity, unit_price_halalas, amount_halalas)
            VALUES (n, 'x', 1, 'seats', 'اشتراك مدى الشهري: العيادة', 3, 15000, 45000);
            INSERT INTO subscription_renewals(clinic_id, period_start, invoice_number, key_prefix, created_at)
            VALUES ('x', '${E_ISO}', n, 'rnw_' || md5(random()::text), now());
          END
          $$`);
        await setClock(r, instant(E_MS, -1));
        expect(await noWrite(r, "schedule with a renewal row", () => schedule(r, "x", o, "clinic", 2)), "schedule").toEqual({ result: "not_allowed" });
        expect(await noWrite(r, "undo with a renewal row", () => undo(r, "x", o)), "undo").toEqual({ result: "not_allowed" });
        expect(await noWrite(r, "state with a renewal row", () => state(r, "x", o)), "state").toEqual({ result: "not_allowed" });
        expect(await scheduledId(r, "x"), "plan_change_scheduled with a renewal row").toBeNull();
      }),
    ONE_SERVER_MS * 3,
  );

  it(
    "T6: a schedule is applied by renewal_begin when it issues the renewal invoice, not before, and deactivates nobody: the invoice, subscription, seat limit and events are at the new seats, and adds and reactivations are refused until enough are deactivated",
    () =>
      withCleanup(async (defer) => {
        // One template copy per case, no server. On main plan_change_schedule fails 42883.
        // x: 5 seats, 4 active memberships (the owner and 3 therapists) and a deactivated therapist.
        const db = await planWorld(defer, "t6", [act("x", { seats: 5, used: 4 })]);
        await addStaff(db, "t5_x", "x", "therapist", true);
        await setClock(db, T0);
        const o = ownerOf("x");
        expect(await schedule(db, "x", o, "clinic", 3), "setup: schedule clinic 3").toEqual({ result: "scheduled", period_end: E_ISO_MS });
        const changeId = (await db.query(`SELECT id::text AS id FROM subscription_changes ORDER BY id DESC LIMIT 1`))[0].id;

        // A microsecond before E: nothing is applied.
        await setClock(db, instant(E_MS, -1));
        expect(await dueR(db), "renewal_due excludes x").not.toContain("x");
        expect(await subRow(db, "x"), "still 5 seats").toMatchObject({ seats: 5, plan_code: "clinic", plan_version: 2 });
        expect(await seatLimit(db, "x"), "seat_limit 5").toBe(5);
        expect(String(await scheduledId(db, "x")), "plan_change_scheduled is the row").toBe(changeId);

        // E + 1 h: the renewal invoice is at the new seats.
        await setClock(db, instant(E_MS + HOUR));
        const memberships0 = await snapshot(db);
        const events0 = (await eventsOf(db, "x")).length;
        const seatEvents0 = (await seatEventsOf(db, "x")).length;
        expect(await dueR(db), "renewal_due lists x").toEqual(["x"]);
        const charge = await charged(db, "x");
        expect(charge.amount_halalas, "the charge is 3 x 15000").toBe(45000);
        expect(await renewalOf(db, "x"), "line 1: 3 x 15000").toMatchObject({
          total_halalas: 45000,
          quantity: 3,
          unit: 15000,
          description: "اشتراك مدى الشهري: العيادة",
        });
        expect(await subRow(db, "x"), "the subscription: 3 seats, clinic v2, active, the period untouched").toMatchObject({
          status: "active",
          plan_code: "clinic",
          plan_version: 2,
          seats: 3,
          current_period_start: S_ISO,
          current_period_end: E_ISO,
        });
        expect(await seatLimit(db, "x"), "seat_limit 3").toBe(3);
        expect((await eventsOf(db, "x")).slice(events0), "one event, payment, differing only in seats").toEqual([
          { cause: "payment", old_seats: "5", new_seats: "3", only_seats: true },
        ]);
        expect((await seatEventsOf(db, "x")).slice(seatEvents0), "one seat_limit_events row, 5 to 3, payment").toEqual([
          { old_limit: 5, new_limit: 3, source: "payment" },
        ]);
        const changes = changedTables(memberships0, await snapshot(db));
        expect(changes.memberships, "memberships byte for byte").toBeUndefined();
        expect(changes.staff, "staff byte for byte").toBeUndefined();
        expect(await activeIn(db, "x"), "4 active memberships").toBe(4);
        expect(await scheduledId(db, "x"), "plan_change_scheduled is NULL").toBeNull();

        // A repeat answers the same attempt and writes no event.
        expect(await beginR(db, "x"), "a repeat renewal_begin").toEqual(charge);
        expect((await eventsOf(db, "x")).length, "no new subscription event").toBe(events0 + 1);
        expect((await seatEventsOf(db, "x")).length, "no new seat event").toBe(seatEvents0 + 1);

        // Nobody was deactivated: adds and reactivations are refused until enough are deactivated.
        expect(await addTherapist(db, "x", "u_new1"), "staff_add at 4 of 3").toBe("seat_limit_reached");
        expect(await inClinic(db, "x", REACTIVATE, ["x", o, "t5_x"]), "staff_reactivate at 4 of 3").toBe("seat_limit_reached");
        expect(await inClinic(db, "x", DEACTIVATE, ["x", o, therapistOf("x", 1)]), "deactivate one").toBe("deactivated");
        expect(await activeIn(db, "x"), "3 used").toBe(3);
        expect(await addTherapist(db, "x", "u_new2"), "staff_add at 3 of 3").toBe("seat_limit_reached");
        expect(await inClinic(db, "x", DEACTIVATE, ["x", o, therapistOf("x", 2)]), "deactivate another").toBe("deactivated");
        expect(await addTherapist(db, "x", "u_new3"), "staff_add at 2 of 3").toBe("added");

        // The payment renews the period at 3 seats.
        expect(await paidR(db, charge.attempt_id, "pay_ok", 45000), "renewal_paid").toBe("renewed");
        const end2 = (await db.query(`SELECT ${ISO(`public.billing_period_end('${E_ISO}'::timestamptz)`)} AS e`))[0].e;
        expect(await subRow(db, "x"), "renewed: [E, billing_period_end(E)], 3 seats").toMatchObject({
          status: "active",
          seats: 3,
          current_period_start: E_ISO,
          current_period_end: end2,
        });

        // y: scheduled to individual 1, and z: scheduled and then undone, in one copy.
        const two = await planWorld(defer, "t6b", [act("y"), act("z")]);
        await setClock(two, T0);
        expect(await schedule(two, "y", ownerOf("y"), "individual", 1), "setup: y scheduled").toMatchObject({ result: "scheduled" });
        expect(await schedule(two, "z", ownerOf("z"), "clinic", 2), "setup: z scheduled").toMatchObject({ result: "scheduled" });
        expect(await undo(two, "z", ownerOf("z")), "setup: z undone").toEqual({ result: "undone" });
        await setClock(two, instant(E_MS + HOUR));
        expect(sorted(await dueR(two), (s) => s), "renewal_due lists y and z").toEqual(["y", "z"]);
        const y = await charged(two, "y");
        expect(y.amount_halalas, "y: one individual seat").toBe(20000);
        expect(await renewalOf(two, "y"), "y's line").toMatchObject({ quantity: 1, unit: 20000, description: "اشتراك مدى الشهري: الفردي" });
        expect(await subRow(two, "y"), "y: individual v1, 1 seat").toMatchObject({ plan_code: "individual", plan_version: 1, seats: 1, status: "active" });
        expect(await seatLimit(two, "y"), "y: seat_limit 1").toBe(1);
        const z = await charged(two, "z");
        expect(z.amount_halalas, "z: undone, so 3 x 15000").toBe(45000);
        expect(await subRow(two, "z"), "z: 3 seats").toMatchObject({ plan_code: "clinic", plan_version: 2, seats: 3 });
      }),
    ONE_SERVER_MS * 4,
  );

  it(
    "T7: a schedule that is no longer live (seats edited, an override set, the period moved, the target retired) never applies, and with no saved card it is applied and the clinic goes past_due",
    () =>
      withCleanup(async (defer) => {
        // One template copy per case, no server. On main plan_change_schedule fails 42883.
        const fixture = async (tag: string, extra: Partial<Seed> = {}) => {
          const db = await planWorld(defer, tag, [act("x", extra)]);
          await setClock(db, T0);
          return db;
        };
        const sched = async (db: Db, plan: string, seats: number) =>
          expect(await schedule(db, "x", ownerOf("x"), plan, seats), `setup: schedule ${plan} ${seats}`).toMatchObject({ result: "scheduled" });

        // (a) The founder sets seats 4 after scheduling.
        {
          const db = await fixture("t7a");
          await sched(db, "clinic", 2);
          await founder(db, "x", `seats = 4`);
          await setClock(db, instant(E_MS + HOUR));
          const c = await charged(db, "x");
          expect(c.amount_halalas, "(a) 4 x 15000").toBe(60000);
          expect(await subRow(db, "x"), "(a) 4 seats").toMatchObject({ seats: 4, plan_code: "clinic", plan_version: 2 });
        }

        // (b) The founder sets an override of 14000.
        {
          const db = await fixture("t7b");
          await sched(db, "clinic", 2);
          await founder(db, "x", `price_per_seat_override_halalas = 14000`);
          await setClock(db, instant(E_MS + HOUR));
          const c = await charged(db, "x");
          expect(c.amount_halalas, "(b) 3 x 14000").toBe(42000);
          expect(await subRow(db, "x"), "(b) 3 seats").toMatchObject({ seats: 3, price_per_seat_override_halalas: 14000 });
        }

        // (c) The founder moves the period end a day.
        {
          const db = await fixture("t7c");
          await sched(db, "clinic", 2);
          await founder(db, "x", `current_period_end = ${at(instant(E_MS + DAY))}`);
          await setClock(db, instant(E_MS + DAY + HOUR));
          const c = await charged(db, "x");
          expect(c.amount_halalas, "(c) 3 x 15000").toBe(45000);
          expect(await subRow(db, "x"), "(c) 3 seats").toMatchObject({ seats: 3 });
        }

        // (d) The target version is retired, and a new version created.
        {
          const db = await fixture("t7d");
          await sched(db, "individual", 1);
          expect(String(await scheduledId(db, "x")), "(d) setup: live before the retire").not.toBe("null");
          await db.query(`UPDATE plans SET active = false WHERE code = 'individual' AND version = 1`);
          await insertPlan(db, { code: "individual", version: 2, nameAr: INDIVIDUAL_NAME_AR, price: INDIVIDUAL_PRICE, min: 1, max: 1, allowance: 30, features: [], active: true, isPublic: true });
          expect(await scheduledId(db, "x"), "(d) plan_change_scheduled is NULL after the retire").toBeNull();
          expect(await state(db, "x", ownerOf("x")), "(d) the state shows no schedule").toMatchObject({ result: "ok", scheduled: null });
          await setClock(db, instant(E_MS + HOUR));
          const c = await charged(db, "x");
          expect(c.amount_halalas, "(d) 3 x 15000, not 55000").toBe(45000);
          expect(await subRow(db, "x"), "(d) clinic v2, 3 seats").toMatchObject({ plan_code: "clinic", plan_version: 2, seats: 3 });
        }

        // (e) No saved card: the schedule is applied, the invoice is open, the clinic goes past_due.
        {
          const db = await planWorld(defer, "t7e", [act("x", { token: false })]);
          await setClock(db, T0);
          await sched(db, "clinic", 2);
          await setClock(db, instant(E_MS + HOUR));
          expect(await beginR(db, "x"), "(e) no_card").toMatchObject({ result: "no_card" });
          expect(await renewalOf(db, "x"), "(e) the invoice is 2 x 15000 and open").toMatchObject({ status: "open", total_halalas: 30000, quantity: 2 });
          expect(await subRow(db, "x"), "(e) 2 seats, past_due").toMatchObject({ seats: 2, status: "past_due" });
        }
      }),
    ONE_SERVER_MS * 6,
  );

  it(
    "T8: schedules serialise on the subscription row, plan_change_state never waits, and renewal_begin waits for a plan row being retired and then doesn't apply a retired target",
    () =>
      withCleanup(async (defer) => {
        // One template copy per case, no server. On main plan_change_schedule fails 42883.
        const o = ownerOf("x");

        // (a) Two schedules: the second waits for the first.
        const a = await planWorld(defer, "t8a", [act("x")]);
        await setClock(a, T0);
        const ca = await clientOn(a.url, defer);
        const cb = await clientOn(a.url, defer);
        await ca.query("BEGIN");
        await ca.query(`SELECT set_config('app.clinic_id', 'x', true)`);
        expect((await ca.query(SCHEDULE_SQL, ["x", o, "clinic", 2])).rows[0].r, "A: scheduled").toMatchObject({ result: "scheduled" });
        await cb.query("BEGIN");
        await cb.query(`SELECT set_config('app.clinic_id', 'x', true)`);
        const pidB = await backendPid(cb);
        const pendingB = startOn(cb, SCHEDULE_SQL, ["x", o, "individual", 1]);
        expect(await lockWait(a, pidB), "B waits on A's lock").toMatchObject({ wait_event_type: "Lock" });
        await ca.query("COMMIT");
        const answerB = await pendingB;
        expect("rows" in answerB ? answerB.rows[0].r : answerB, "B after A commits").toMatchObject({ result: "scheduled" });
        await cb.query("COMMIT");
        const rows = await a.query(`SELECT id::text AS id, to_plan_code FROM subscription_changes ORDER BY id`);
        expect(rows.map((r) => r.to_plan_code), "A's row, then B's").toEqual(["clinic", "individual"]);
        expect(String(await scheduledId(a, "x")), "plan_change_scheduled is B's row").toBe(rows[1].id);

        // (b) plan_change_state doesn't wait for a held plan_change_begin.
        const b = await planWorld(defer, "t8b", [act("x")]);
        await setClock(b, T0);
        const holder = await clientOn(b.url, defer);
        await holder.query("BEGIN");
        await holder.query(`SELECT set_config('app.clinic_id', 'x', true)`);
        expect((await holder.query(BEGIN_SQL, ["x", o, "clinic", 5])).rows[0].r, "A: ready").toMatchObject({ result: "ready" });
        const started = Date.now();
        const stateCall = state(b, "x", o);
        const outcome = await Promise.race([stateCall, sleep(1000).then(() => "timeout" as const)]);
        const elapsed = Date.now() - started;
        await holder.query("COMMIT");
        await stateCall.catch(() => null);
        expect(outcome, `B's plan_change_state returned within 1 s (${elapsed} ms)`).toMatchObject({ result: "ok" });

        // (c) renewal_begin waits for a plan row being retired, then bills the current plan.
        const c = await planWorld(defer, "t8c", [act("x")]);
        await setClock(c, T0);
        expect(await schedule(c, "x", o, "individual", 1), "setup: schedule individual 1").toMatchObject({ result: "scheduled" });
        await setClock(c, instant(E_MS + HOUR));
        const admin = await clientOn(c.ownerUrl, defer);
        const renewer = await clientOn(c.url, defer);
        await admin.query("BEGIN");
        await admin.query(`UPDATE plans SET active = false WHERE code = 'individual' AND version = 1`);
        const pidR = await backendPid(renewer);
        const pendingR = startOn(renewer, `SELECT public.renewal_begin($1::text) AS r`, ["x"]);
        expect(await lockWait(c, pidR), "renewal_begin waits on the plan row").toMatchObject({ wait_event_type: "Lock" });
        await admin.query(
          `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats, report_allowance_per_seat, features, active, public, created_at)
           VALUES ('individual', 2, $1, 'Plan individual', $2, 1, 1, 30, '{}'::text[], true, true, $3)`,
          [INDIVIDUAL_NAME_AR, INDIVIDUAL_PRICE, CREATED_AT],
        );
        await admin.query("COMMIT");
        const answerR = await pendingR;
        expect("rows" in answerR ? answerR.rows[0].r : answerR, "renewal_begin after the commit").toMatchObject({ result: "charge", amount_halalas: 45000 });
        expect(await subRow(c, "x"), "clinic v2, 3 seats").toMatchObject({ plan_code: "clinic", plan_version: 2, seats: 3 });
      }),
    ONE_SERVER_MS * 4,
  );

  it(
    "T9: plan_change_state answers ok with the seats, the days, the options (current first, then the other active public plans by min seats and code) and the live schedule, and forbidden, not_allowed or 22023 as plan_change_begin does, writing nothing",
    () =>
      withCleanup(async (defer) => {
        // One template copy, no server. On main every call fails 42883.
        const db = await planWorld(defer, "t9", [act("x"), act("xv", { plan: "v1" }), indiv("xi"), act("tr", { status: "trialing" }), act("ov", { override: 14000 })]);
        await setClock(db, T0);
        const snap0 = await snapshot(db);
        const clinicV2 = { code: "clinic", version: 2, name_ar: CLINIC_NAME_AR, price_per_seat_halalas: CLINIC_V2_PRICE, min_seats: 2, max_seats: 10 };
        const clinicV1 = { code: "clinic", version: 1, name_ar: CLINIC_NAME_AR, price_per_seat_halalas: CLINIC_V1_PRICE, min_seats: 2, max_seats: 6 };
        const individual = { code: "individual", version: 1, name_ar: INDIVIDUAL_NAME_AR, price_per_seat_halalas: INDIVIDUAL_PRICE, min_seats: 1, max_seats: 1 };

        expect(await state(db, "x", ownerOf("x")), "x/3").toEqual({
          result: "ok",
          seats: 3,
          period_end: E_ISO_MS,
          days_left: 21,
          period_days: 31,
          options: [
            { ...clinicV2, current: true },
            { ...individual, current: false },
          ],
          scheduled: null,
        });
        expect((await state(db, "xv", ownerOf("xv"))).options, "a clinic v1 subscriber").toEqual([
          { ...clinicV1, current: true },
          { ...individual, current: false },
        ]);
        expect((await state(db, "xi", ownerOf("xi"))).options, "an individual subscriber").toEqual([
          { ...individual, current: true },
          { ...clinicV2, current: false },
        ]);

        // forbidden, not_allowed and 22023.
        expect(await state(db, "x", therapistOf("x")), "the therapist").toEqual({ result: "forbidden" });
        expect(await state(db, "x", deadOwnerOf("x")), "a deactivated owner").toEqual({ result: "forbidden" });
        expect(await state(db, "tr", ownerOf("tr")), "trialing").toEqual({ result: "not_allowed" });
        expect(await state(db, "ov", ownerOf("ov")), "an override").toEqual({ result: "not_allowed" });
        expect((await pgError(() => state(db, "x", null)))?.code, "NULL actor").toBe("22023");
        expect((await pgError(() => state(db, "x", ownerOf("x"), null)))?.code, "NULL clinic").toBe("22023");
        expect((await pgError(() => state(db, "x", ownerOf("x"), "  ")))?.code, "blank clinic").toBe("22023");
        expect(changedTables(snap0, await snapshot(db)), "nothing is written").toEqual({});
      }),
    ONE_SERVER_MS * 2,
  );
});
