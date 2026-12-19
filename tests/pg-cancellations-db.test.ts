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
// T1-T12 of #142 (Cancel a subscription), part 142a-0: the database half of
// cancel, undo and card removal (migrations/0029_cancellations.sql), written
// before the implementation, in a separate session, from the approved spec
// (v2). PR 142a-0 ships them with no migration, so every one is red on main by
// design, until 142a merges 0029. The four edits E1 to E3b are in
// pg-migrations (the ledger, the text "twenty-nine", the column map, the keys),
// pg-clinic-schema (S1, the ledger), pg-staff (M6, the six function
// signatures) and pg-subscriptions (SB6, the list of functions that write
// `subscriptions`), each marked "#142 (PR 142a-0)".
//
// What each does on main, where migrations/0029_cancellations.sql doesn't exist:
//  - T1: the 0001-0028 control passes, then reading 0029_cancellations.sql
//    gives ENOENT, not "applied" and not P0001.
//  - T2: the catalog read finds no subscription_cancellations (42P01 or an
//    empty catalog) and none of the seven cancellation_* functions.
//  - T3: the first INSERT into subscription_cancellations fails 42P01.
//  - T4 to T12: the first cancellation_* call fails 42883 (no such function).
//  - E1, E2, E3: the expectations list 0029, the table and the six functions
//    and find none. E3b (SB6) lists cancellation_request and cancellation_undo
//    among the functions that write `subscriptions` and finds only the four of
//    0023-0026.
//
// "Admin" is the harness's admin URL (`db.query`, `db.ownerUrl`), a superuser.
// "As mada_app" is `db.url`. The tests import no app code (the job script is
// loaded by a computed URL): every call goes through SQL. Every test runs in
// copies of one migrated template database, holding only the clinics that test
// names, the plan seed and the migration's comped c1. Plans are seeded as
// admin: individual v1 (20000, 1-1), clinic v1 (12000, 2-6, retired), clinic v2
// (15000, 2-10, active), enterprise v1 (50000, 2-50, not public). Subscription
// edits are made as admin with the cause `founder` and a reason. "Active
// clinic X/n" is a clinic in status active on clinic v2 with n seats, no
// override, the period [S, E], an active owner oX, a therapist tX, a
// deactivated owner dX, a token and a card. cancellation_state, _request and
// _undo run as mada_app in the clinic's context, as the owner's request would;
// the card functions and renewal_* run as mada_app with no context, as the
// renewals pass would. Cancellations are made through cancellation_request.
//
// The clock. `setClock(db, iso)` replaces public.billing_now() as admin in
// that test's own database copy with a function returning `iso`. It is never
// set after the real now. S = 2026-02-28T21:00:00Z (Riyadh 1 March) and
// E = 2026-03-31T21:00:00Z (Riyadh 1 April) = billing_period_end(S);
// T0 = 2026-03-11T07:00:00Z (Riyadh 11 March 10:00). The job takes its own
// `now` as a parameter.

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
const STATE_SQL = `SELECT public.plan_change_state($1::text, $2::text) AS r`;

async function schedule(db: Db, clinic: string, actor: string | null, plan: string | null, seats: number | null, as: string | null = clinic): Promise<Answer> {
  return norm((await inClinic(db, clinic, SCHEDULE_SQL, [as, actor, plan, seats])) as Answer);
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

/* ─── Hosted payments and change rows (copied from pg-plan-change-payment-db) ─── */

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

const cardOf = async (db: Db, clinic: string) =>
  (await db.query(`SELECT payment_id, brand, last4, exp_month, exp_year, saved_at::text AS saved_at FROM subscription_cards WHERE clinic_id = $1`, [clinic]))[0];
const tokenOf = async (db: Db, clinic: string) =>
  (await db.query(`SELECT token, saved_at::text AS saved_at FROM subscription_card_tokens WHERE clinic_id = $1`, [clinic]))[0];

const REC_SQL = `SELECT public.plan_change_record($1::text, $2::text, $3::text, $4::integer, $5::integer, $6::integer, $7::text, $8::text) AS r`;
const redirectOf = (pay: string) => `https://pay.example.test/h/${pay}`;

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

/* ─── The job (copied from pg-subscription-job) ────────────────────────── */

const JOB_URL = pathToFileURL(path.join(ROOT, "scripts", "subscription-job.mjs")).href;

type Step = { clinicId: string; from: string; to: string };
type Failure = { clinicId: string; code: string | null };
type JobResult = {
  target: { host: string; port: unknown; database: string; role: string };
  now: string;
  changed: Step[];
  failed: Failure[];
};
type ReportContext = { clinicId: string | null };
type Job = {
  runSubscriptionJob: (options: {
    connectionString: string;
    now: Date;
    report: (error: unknown, context: ReportContext) => void | Promise<void>;
  }) => Promise<JobResult>;
};

/** One run of the job as admin at `now`: its result; a rejection is rethrown. */
async function runJob(db: Db, now: Date): Promise<JobResult> {
  const job = (await import(JOB_URL)) as Job;
  const reports: unknown[] = [];
  const result = await job.runSubscriptionJob({
    connectionString: db.ownerUrl,
    now,
    report: (e) => {
      reports.push(e);
    },
  });
  expect(reports, "the job reported no failure").toEqual([]);
  expect(result.failed, "the job failed on no clinic").toEqual([]);
  return result;
}

/* ─── Cancellation helpers ─────────────────────────────────────────────── */

const MINUTE = 60_000;

/** A clinic's whole subscription row, as JSON. */
const subFull = async (db: Db, clinic: string) => (await db.query(`SELECT to_jsonb(s) AS j FROM subscriptions s WHERE clinic_id = $1`, [clinic]))[0].j as Record<string, unknown>;

const CSTATE_SQL = `SELECT public.cancellation_state($1::text, $2::text) AS r`;
const REQUEST_SQL = `SELECT public.cancellation_request($1::text, $2::text) AS r`;
const RESUME_SQL = `SELECT public.cancellation_undo($1::text, $2::text) AS r`;
const DUE_SQL = `SELECT public.cancellation_cards_due() AS r`;
const CARD_BEGIN_SQL = `SELECT public.cancellation_card_begin($1::text) AS r`;
const CARD_REMOVED_SQL = `SELECT public.cancellation_card_removed($1::text, $2::text) AS r`;

/** `cancellation_state` as mada_app in `clinic`'s context; `as` is the clinic argument when it differs. */
async function cState(db: Db, clinic: string, actor: string | null, as: string | null = clinic): Promise<Answer> {
  return norm((await inClinic(db, clinic, CSTATE_SQL, [as, actor])) as Answer);
}
/** `cancellation_request`, likewise. */
async function cRequest(db: Db, clinic: string, actor: string | null, as: string | null = clinic): Promise<Answer> {
  return norm((await inClinic(db, clinic, REQUEST_SQL, [as, actor])) as Answer);
}
/** `cancellation_undo`, likewise. */
async function cUndo(db: Db, clinic: string, actor: string | null, as: string | null = clinic): Promise<Answer> {
  return norm((await inClinic(db, clinic, RESUME_SQL, [as, actor])) as Answer);
}
/** `cancellation_cards_due` as mada_app with no context (as the pass has none). */
const cardsDue = (db: Db) => callApp(db, DUE_SQL) as Promise<string[]>;
const cardBegin = (db: Db, clinic: string) => callApp(db, CARD_BEGIN_SQL, [clinic]) as Promise<Answer & { token?: string }>;
const cardRemoved = (db: Db, clinic: string, token: string) => callApp(db, CARD_REMOVED_SQL, [clinic, token]) as Promise<string>;

/** The answers the owner's calls give at their boundaries. */
const CANCELLED = { result: "cancelled", period_end: E_ISO_MS };
const NOT_ALLOWED = { result: "not_allowed" };
const FORBIDDEN = { result: "forbidden" };
const NONE = { result: "ok", state: "none", period_end: null };

/** A clinic's subscription_cancellations rows, oldest first; `fresh` is true when created_at is the real now, within ten minutes. */
const cancellationsOf = (db: Db, clinic: string) =>
  db.query(
    `SELECT kind, ${ISO("period_end")} AS period_end, requested_by,
            (created_at <= now() AND created_at > now() - interval '10 minutes') AS fresh
     FROM subscription_cancellations WHERE clinic_id = $1 ORDER BY id`,
    [clinic],
  );
const kindsOf = async (db: Db, clinic: string) => (await cancellationsOf(db, clinic)).map((r) => r.kind);

/** A clinic's subscription_events with an id above `after`: the cause, the role and what differs. */
const eventsAfter = (db: Db, clinic: string, after: number) =>
  db.query(
    `SELECT cause, db_role, old_values->>'status' AS old_status, new_values->>'status' AS new_status,
            ((old_values - 'status') = (new_values - 'status')) AS only_status
     FROM subscription_events WHERE clinic_id = $1 AND id > $2 ORDER BY id`,
    [clinic, after],
  );
const lastEventId = async (db: Db) => Number((await db.query(`SELECT coalesce(max(id), 0) AS n FROM subscription_events`))[0].n);

/** The names of the tables whose rows differ, sorted. */
const names = (c: Changes) => Object.keys(c).sort();

/** One clinic "x" (active, 3 seats unless `extra` says otherwise) on a template copy, with the clock at `clock`. */
async function solo(defer: Defer, tag: string, extra: Partial<Seed> = {}, clock = T0): Promise<Db> {
  const db = await planWorld(defer, tag, [act("x", extra)]);
  await setClock(db, clock);
  return db;
}

/** The owner's request and state on "x" must refuse as not_allowed and none, writing nothing. */
async function refused(db: Db, label: string): Promise<void> {
  expect(await noWrite(db, `${label}: request`, () => cRequest(db, "x", ownerOf("x"))), `${label}: request`).toEqual(NOT_ALLOWED);
  expect(await noWrite(db, `${label}: state`, () => cState(db, "x", ownerOf("x"))), `${label}: state`).toEqual(NONE);
}

/** A mada_app transaction open in `clinic`'s context, to be committed by the caller. */
async function openApp(db: Db, defer: Defer, clinic: string | null): Promise<pg.Client> {
  const c = await clientOn(db.url, defer);
  await c.query("BEGIN");
  if (clinic !== null) await c.query(`SELECT set_config('app.clinic_id', $1, true)`, [clinic]);
  return c;
}

/** An admin transaction open with the founder cause, its UPDATE of "x" done and not committed. */
async function openFounder(db: Db, defer: Defer, set: string): Promise<pg.Client> {
  const c = await clientOn(db.ownerUrl, defer);
  await c.query("BEGIN");
  await c.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
  await c.query(`UPDATE subscriptions SET reason = $1, ${set} WHERE clinic_id = 'x'`, [REASON]);
  return c;
}

/* ─── The migration ────────────────────────────────────────────────────── */

const MIGRATION = "0029_cancellations.sql";
const BEFORE_0029 = [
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
];

const WRITERS = [
  "cancellation_card_begin",
  "cancellation_card_removed",
  "cancellation_cards_due",
  "cancellation_request",
  "cancellation_state",
  "cancellation_undo",
];
const SEVEN = [...WRITERS, "cancellation_latest"].sort();
const TABLE = "subscription_cancellations";

/** The clinical `invoices` table as a standalone word (as SI1 reads it). */
const CLINICAL_INVOICES = /(?<![A-Za-z0-9_])"?invoices(?![A-Za-z0-9_])/;
/** A name with price or halala in it, assigned a number on the same line (as PL8 reads it). */
const PRICE_ASSIGNED = /(price|halala)[A-Za-z_]*["'`]?\s*[:=]\s*[-+]?[0-9]/i;
/** A write to a table the cancellation functions must never write. */
const WRITES_FORBIDDEN =
  /(insert\s+into|update|delete\s+from|truncate)\s+(only\s+)?(public\.)?"?(clinics|seat_limit_events|invoices|subscription_invoices|subscription_invoice_lines|subscription_invoice_attempts|subscription_changes|plans)\b/i;

/** The tables `cancellation_card_removed` may delete from, and nothing else may be deleted from. */
const CARD_TABLES = ["public.subscription_card_tokens", "public.subscription_cards"];

/** The problems in one function body (the scope's traps); `allTables` is every table in public. */
function bodyProblems(name: string, src: string, allTables: string[]) {
  const bare = new RegExp(`\\b(?:from|join|into|update)\\s+"?(?:${allTables.join("|")})\\b`, "i");
  const deletes = [...src.matchAll(/\bdelete\s+from\s+(?:only\s+)?("?[A-Za-z_.]+"?)/gi)].map((m) => m[1].toLowerCase().replace(/"/g, "")).sort();
  return {
    bareTable: bare.test(src),
    truncate: /\btruncate\b/i.test(src),
    // `delete` is allowed only in cancellation_card_removed, and there only on the two card tables.
    deletes:
      name === "cancellation_card_removed"
        ? JSON.stringify(deletes) === JSON.stringify(CARD_TABLES) && (src.match(/\bdelete\b/gi) ?? []).length === 2
          ? "ok"
          : `unexpected: ${deletes.join(",")}`
        : /\bdelete\b/i.test(src)
          ? "delete outside cancellation_card_removed"
          : "ok",
    seatLimit: /seat_limit/i.test(src),
    writesForbidden: WRITES_FORBIDDEN.test(src),
    clinicalInvoices: CLINICAL_INVOICES.test(src),
    priceAssigned: src.split("\n").some((l) => PRICE_ASSIGNED.test(l)),
    comment: /--|\/\*/.test(src),
    exceptionHandler: /\bEXCEPTION\s+WHEN\b/i.test(src),
  };
}
const CLEAN_BODY = {
  bareTable: false,
  truncate: false,
  deletes: "ok",
  seatLimit: false,
  writesForbidden: false,
  clinicalInvoices: false,
  priceAssigned: false,
  comment: false,
  exceptionHandler: false,
};

/* ─── The tests ────────────────────────────────────────────────────────── */

describe("cancel a subscription (#142, 142a)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "T1: 0029_cancellations.sql under a NOSUPERUSER BYPASSRLS owner applies; under an owner without BYPASSRLS it fails P0001 naming the role and leaves neither the table nor any cancellation_* function",
    () =>
      withCleanup(async (defer) => {
        // The guard. No server. On main (a) gives ENOENT, not "applied", and
        // (c) gives ENOENT, not P0001.
        const stateOf = async (db: Db) => ({
          table: (await db.query(`SELECT to_regclass('public.${TABLE}')::text AS t`))[0].t,
          functions: (
            await db.query(`SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname LIKE 'cancellation\\_%' ORDER BY 1`)
          ).map((r) => r.proname),
        });

        // (a) A BYPASSRLS owner that isn't a superuser: 0001–0028, then 0029.
        const a = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(a.url, BEFORE_0029), `(a) control: 0001–0028 as ${a.role}`).toEqual(applied(BEFORE_0029));
        expect(await stateOf(a.db), "(a) control: no table and no function yet").toEqual({ table: null, functions: [] });
        expect(await applyEach(a.url, [MIGRATION]), `(a) ${MIGRATION} as ${a.role}`).toEqual(applied([MIGRATION]));
        expect(await stateOf(a.db), "(a) the table and the seven functions exist").toEqual({ table: TABLE, functions: SEVEN });

        // (b) The same files as an owner without BYPASSRLS.
        const b = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(b.url, BEFORE_0029), `(b) control: 0001–0028 as ${b.role}`).toEqual(applied(BEFORE_0029));
        const bBefore = await stateOf(b.db);
        await runOn(testDatabaseUrl(), `ALTER ROLE ${b.role} NOBYPASSRLS`);
        const err = await pgError(() => applyAs(b.url, readMigration(MIGRATION)));
        expect(err, `(c) ${MIGRATION} as ${b.role} without BYPASSRLS`).toMatchObject({
          code: "P0001",
          message: expect.stringContaining(b.role),
        });
        const bAfter = await stateOf(b.db);
        expect(bAfter, "(c) neither the table nor a function is left behind").toEqual({ table: null, functions: [] });
        expect(bAfter, "(c) and nothing differs from before").toEqual(bBefore);
      }),
    ONE_SERVER_MS * 2,
  );

  it(
    "T2: the subscription_cancellations table, its constraints, policy, triggers and (no) grants, the six writers and cancellation_latest have the specified shape, attributes, grants and clean bodies",
    () =>
      withCleanup(async (defer) => {
        // One template copy, no server. On main the table doesn't exist and the
        // seven functions are missing.
        const db = await planWorld(defer, "t2", [act("x")]);

        // The columns.
        const cols = await db.query(
          `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null, a.attidentity::text AS identity,
                  pg_get_expr(d.adbin, d.adrelid) AS dflt
           FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
           WHERE a.attrelid = 'public.subscription_cancellations'::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
        );
        const col = (name: string, type: string, notNull: boolean, identity = "") => ({ name, type, not_null: notNull, identity, dflt: null });
        expect(cols, "the columns, in order, no default besides the identity").toEqual([
          col("id", "bigint", true, "a"),
          col("clinic_id", "text", true),
          col("kind", "text", true),
          col("period_end", "timestamp with time zone", true),
          col("requested_by", "text", false),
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
           FROM pg_constraint k WHERE k.conrelid = 'public.subscription_cancellations'::regclass AND k.contype IN ('p', 'u', 'f', 'c')`,
        );
        const fk = (conname: string, c: string[], ref: string, refCols: string[]) => ({ conname, contype: "f", cols: c, ref, ref_cols: refCols });
        const check = (conname: string) => ({ conname, contype: "c", cols: expect.anything(), ref: null, ref_cols: null });
        expect(
          sorted(cons, (r) => String(r.conname)).map((r) => (r.contype === "c" ? { ...r, cols: expect.anything() } : r)),
          "the constraints, exactly these",
        ).toEqual(
          sorted(
            [
              { conname: "subscription_cancellations_pkey", contype: "p", cols: ["id"], ref: null, ref_cols: null },
              fk("subscription_cancellations_clinic_id_fkey", ["clinic_id"], "clinics", ["id"]),
              fk("subscription_cancellations_requested_by_fkey", ["requested_by"], "staff", ["id"]),
              check("subscription_cancellations_kind_check"),
              check("subscription_cancellations_requested_by_check"),
            ],
            (r) => String(r.conname),
          ),
        );

        // Row security and the policy.
        expect(
          await db.query(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.subscription_cancellations'::regclass`),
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
           WHERE NOT t.tgisinternal AND t.tgrelid = 'public.subscription_cancellations'::regclass`,
        );
        expect(sorted(triggers, (r) => String(r.tgname)), "exactly the two triggers").toEqual([
          { tgname: "subscription_cancellations_no_change", tgenabled: "O", proname: "payments_refuse", events: "UPDATE OR DELETE", timing: "BEFORE", level: "ROW" },
          { tgname: "subscription_cancellations_no_truncate", tgenabled: "O", proname: "payments_refuse", events: "TRUNCATE", timing: "BEFORE", level: "STATEMENT" },
        ]);

        // No privilege for mada_app.
        const privileges = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"];
        expect(
          (
            await db.query(
              `SELECT p AS priv FROM unnest($1::text[]) AS p WHERE has_table_privilege('mada_app', 'public.subscription_cancellations'::regclass, p) ORDER BY 1`,
              [privileges],
            )
          ).map((r) => r.priv),
          "has_table_privilege for mada_app",
        ).toEqual([]);

        // The functions: exactly the seven cancellation_* functions, one each.
        const fns = sorted(
          await db.query(
            `SELECT p.proname, p.oid::regprocedure::text AS signature, p.prosecdef, l.lanname AS lang, p.provolatile::text AS volatility,
                    p.proconfig, pg_get_function_result(p.oid) AS result,
                    has_function_privilege('mada_app', p.oid, 'EXECUTE') AS app_may,
                    (p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')) AS public_may,
                    (SELECT coalesce(json_agg(g.who ORDER BY g.who), '[]'::json) FROM (
                       SELECT coalesce(r.rolname, a.grantee::text) AS who FROM aclexplode(p.proacl) a
                         LEFT JOIN pg_roles r ON r.oid = a.grantee WHERE a.grantee <> p.proowner) g) AS non_owner_grantees,
                    (p.proowner = (SELECT relowner FROM pg_class WHERE oid = 'public.subscriptions'::regclass)) AS owned_by_table_owner,
                    p.prosrc
             FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
             WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'cancellation\\_%'`,
          ),
          (f) => String(f.proname),
        );
        expect(
          fns.map((f) => f.proname),
          "exactly the seven functions, one each",
        ).toEqual(SEVEN);
        const byName = Object.fromEntries(fns.map((f) => [f.proname as string, f]));
        expect(
          Object.fromEntries(fns.map((f) => [f.proname as string, f.signature])),
          "the signatures",
        ).toEqual({
          cancellation_card_begin: "cancellation_card_begin(text)",
          cancellation_card_removed: "cancellation_card_removed(text,text)",
          cancellation_cards_due: "cancellation_cards_due()",
          cancellation_latest: "cancellation_latest(text,timestamp with time zone)",
          cancellation_request: "cancellation_request(text,text)",
          cancellation_state: "cancellation_state(text,text)",
          cancellation_undo: "cancellation_undo(text,text)",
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
          owner: f.owned_by_table_owner,
        });
        const writer = (result: string, lang = "plpgsql") => ({
          prosecdef: true,
          lang,
          volatility: "v",
          result,
          app_may: true,
          public_may: false,
          grantees: ["mada_app"],
          config: ["search_path=public, pg_temp"],
          owner: true,
        });
        expect(attrs(byName.cancellation_state), "cancellation_state: definer, plpgsql, VOLATILE, search_path only, mada_app only").toEqual(writer("jsonb"));
        expect(attrs(byName.cancellation_request), "cancellation_request").toEqual(writer("jsonb"));
        expect(attrs(byName.cancellation_undo), "cancellation_undo").toEqual(writer("jsonb"));
        expect(attrs(byName.cancellation_card_begin), "cancellation_card_begin").toEqual(writer("jsonb"));
        expect(attrs(byName.cancellation_cards_due), "cancellation_cards_due").toEqual(writer("text[]"));
        expect(attrs(byName.cancellation_card_removed), "cancellation_card_removed").toEqual(writer("text"));
        const latest = attrs(byName.cancellation_latest);
        expect(
          { prosecdef: latest.prosecdef, volatility: latest.volatility, result: latest.result, app_may: latest.app_may, public_may: latest.public_may, grantees: latest.grantees, config: latest.config },
          "cancellation_latest: invoker, STABLE, search_path only, nobody may execute it",
        ).toEqual({ prosecdef: false, volatility: "s", result: "text", app_may: false, public_may: false, grantees: [], config: ["search_path=public, pg_temp"] });

        // Bodies, with planted controls proving each rule fires.
        const allTables = (await db.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`)).map((r) => r.tablename as string);
        expect(allTables, "setup: the table list includes the new table").toEqual(expect.arrayContaining([TABLE, "clinics", "seat_limit_events", "invoices"]));
        expect(
          Object.fromEntries(fns.map((f) => [f.proname as string, bodyProblems(String(f.proname), String(f.prosrc), allTables)])),
          "function bodies",
        ).toEqual(Object.fromEntries(SEVEN.map((n) => [n, CLEAN_BODY])));
        const problem = (name: string, src: string) => bodyProblems(name, src, allTables);
        const ok = "DELETE FROM public.subscription_cards WHERE clinic_id = p; DELETE FROM public.subscription_card_tokens WHERE clinic_id = p";
        expect(
          {
            "DELETE in another function": problem("cancellation_request", "DELETE FROM public.subscription_cards").deletes,
            "DELETE of a card table in cancellation_card_removed": problem("cancellation_card_removed", ok).deletes,
            "DELETE of another table in cancellation_card_removed": problem("cancellation_card_removed", "DELETE FROM public.subscription_cards; DELETE FROM public.subscriptions").deletes,
            "one DELETE only in cancellation_card_removed": problem("cancellation_card_removed", "DELETE FROM public.subscription_cards").deletes,
            TRUNCATE: problem("cancellation_card_removed", "TRUNCATE public.subscription_cards").truncate,
            "bare table after FROM": problem("x", "SELECT 1 FROM subscription_cancellations c").bareTable,
            qualified: problem("x", "SELECT 1 FROM public.subscription_cancellations c").bareTable,
            seat_limit: problem("x", "SELECT seat_limit").seatLimit,
            "write to clinics": problem("x", "UPDATE public.clinics SET name = 'x'").writesForbidden,
            "write to an invoice table": problem("x", "INSERT INTO public.subscription_invoices(x) VALUES (1)").writesForbidden,
            "write to plans": problem("x", "UPDATE public.plans SET x = 1").writesForbidden,
            "FOR NO KEY UPDATE": problem("x", "SELECT 1 FROM public.subscriptions FOR NO KEY UPDATE").writesForbidden,
            "the clinical table": problem("x", "SELECT 1 FROM public.invoices").clinicalInvoices,
            "a subscription invoice table": problem("x", "SELECT 1 FROM public.subscription_invoices").clinicalInvoices,
            "an amount": problem("x", "v_price_halalas := 15000").priceAssigned,
            comment: problem("x", "SELECT 1 -- note").comment,
            "exception handler": problem("x", "BEGIN PERFORM 1; EXCEPTION WHEN others THEN NULL; END").exceptionHandler,
            "raise exception": problem("x", "RAISE EXCEPTION 'x' USING ERRCODE = '22023'").exceptionHandler,
          },
          "control: the body checks flag planted text and allow what they should",
        ).toEqual({
          "DELETE in another function": "delete outside cancellation_card_removed",
          "DELETE of a card table in cancellation_card_removed": "ok",
          "DELETE of another table in cancellation_card_removed": expect.stringContaining("unexpected"),
          "one DELETE only in cancellation_card_removed": expect.stringContaining("unexpected"),
          TRUNCATE: true,
          "bare table after FROM": true,
          qualified: false,
          seat_limit: true,
          "write to clinics": true,
          "write to an invoice table": true,
          "write to plans": true,
          "FOR NO KEY UPDATE": false,
          "the clinical table": true,
          "a subscription invoice table": false,
          "an amount": true,
          comment: true,
          "exception handler": true,
          "raise exception": false,
        });
      }),
    ONE_SERVER_MS * 2,
  );

  it(
    "T3: the cancellation rows are immutable (UPDATE, DELETE and TRUNCATE fail 55000) and each broken CHECK names its constraint",
    () =>
      withCleanup(async (defer) => {
        // One template copy, no server. On main every statement fails 42P01.
        const db = await planWorld(defer, "t3", [act("x")]);
        const insertRow = (kind: string, by: string | null) =>
          db.query(`INSERT INTO subscription_cancellations(clinic_id, kind, period_end, requested_by, created_at) VALUES ('x', $1, $2, $3, now())`, [kind, E_ISO, by]);

        // Valid rows are stored (a control), then immutable.
        await insertRow("cancel", ownerOf("x"));
        await insertRow("undo", ownerOf("x"));
        await insertRow("card_removed", null);
        expect(
          (await db.query(`SELECT kind FROM subscription_cancellations ORDER BY id`)).map((r) => r.kind),
          "control: a cancel, an undo and a card_removed row are stored",
        ).toEqual(["cancel", "undo", "card_removed"]);
        expect((await pgError(() => db.query(`UPDATE subscription_cancellations SET kind = 'undo'`)))?.code, "UPDATE").toBe("55000");
        expect((await pgError(() => db.query(`DELETE FROM subscription_cancellations`)))?.code, "DELETE").toBe("55000");
        expect((await pgError(() => db.query(`TRUNCATE subscription_cancellations`)))?.code, "TRUNCATE").toBe("55000");
        expect(
          (await db.query(`SELECT kind FROM subscription_cancellations ORDER BY id`)).map((r) => r.kind),
          "the rows are untouched",
        ).toEqual(["cancel", "undo", "card_removed"]);

        // Each broken rule names its constraint; each value breaks only its own rule (checks run in name order).
        const kind = await pgError(() => insertRow("other", ownerOf("x")));
        expect({ code: kind?.code, constraint: kind?.constraint }, "an unknown kind").toEqual({
          code: "23514",
          constraint: "subscription_cancellations_kind_check",
        });
        const noRequester = await pgError(() => insertRow("cancel", null));
        expect({ code: noRequester?.code, constraint: noRequester?.constraint }, "a cancel with no requester").toEqual({
          code: "23514",
          constraint: "subscription_cancellations_requested_by_check",
        });
        const requester = await pgError(() => insertRow("card_removed", ownerOf("x")));
        expect({ code: requester?.code, constraint: requester?.constraint }, "a card_removed with a requester").toEqual({
          code: "23514",
          constraint: "subscription_cancellations_requested_by_check",
        });
      }),
    ONE_SERVER_MS * 2,
  );

  it(
    "T4: cancellation_request cancels an eligible clinic for its owner at once and changes only the status, answers forbidden, not_allowed or 22023 as specified, and cancellation_state tells cancellable, cancelled or none",
    () =>
      withCleanup(async (defer) => {
        // One template copy for the main fixture, one per refusal. On main every call fails 42883.
        const o = ownerOf("x");

        // The success: x/3 and y, as the owner of x at T0.
        const db = await planWorld(defer, "t4", [act("x"), act("y")]);
        await setClock(db, T0);
        expect(await cState(db, "x", o), "state before the cancel").toEqual({ result: "ok", state: "cancellable", period_end: E_ISO_MS });
        const before = await snapshot(db);
        const rowBefore = await subFull(db, "x");
        const eventsBefore = await lastEventId(db);
        const limitBefore = await seatLimit(db, "x");
        expect(await cRequest(db, "x", o), "the owner cancels").toEqual(CANCELLED);
        const rowAfter = await subFull(db, "x");
        expect(rowAfter, "only the status changed").toEqual({ ...rowBefore, status: "cancelled" });
        expect(rowAfter, "plan, version, seats 3, override NULL, the period and the reason as they were").toMatchObject({
          plan_code: "clinic",
          plan_version: 2,
          seats: 3,
          price_per_seat_override_halalas: null,
          reason: rowBefore.reason,
        });
        expect(await subRow(db, "x"), "the period [S, E]").toMatchObject({ current_period_start: S_ISO, current_period_end: E_ISO });
        expect(await seatLimit(db, "x"), "clinics.seat_limit unchanged").toBe(limitBefore);
        expect(await eventsAfter(db, "x", eventsBefore), "one event: cause owner, role mada_app, the status only").toEqual([
          { cause: "owner", db_role: "mada_app", old_status: "active", new_status: "cancelled", only_status: true },
        ]);
        expect(await cancellationsOf(db, "x"), "one cancel row: (x, cancel, E, oX, now())").toEqual([
          { kind: "cancel", period_end: E_ISO, requested_by: o, fresh: true },
        ]);
        expect(
          names(changedTables(before, await snapshot(db))),
          "only subscriptions, its events and the cancellation rows changed (invoices, lines, attempts, renewals, checkouts, cards, tokens and changes are as they were)",
        ).toEqual(["subscription_cancellations", "subscription_events", "subscriptions"]);
        expect(await cState(db, "x", o), "state after the cancel").toEqual({ result: "ok", state: "cancelled", period_end: E_ISO_MS });

        // forbidden, and nothing written: the therapist, a deactivated owner, y's owner on x, an unknown clinic.
        const fresh = await planWorld(defer, "t4f", [act("x"), act("y")]);
        await setClock(fresh, T0);
        for (const [label, clinic, actor] of [
          ["the therapist", "x", therapistOf("x")],
          ["a deactivated owner", "x", deadOwnerOf("x")],
          ["y's owner on x", "x", ownerOf("y")],
          ["an unknown clinic", "nope", o],
        ] as const) {
          expect(await noWrite(fresh, label, () => cRequest(fresh, "x", actor, clinic)), `${label}: request`).toEqual(FORBIDDEN);
        }
        for (const [label, actor] of [
          ["the therapist", therapistOf("x")],
          ["a deactivated owner", deadOwnerOf("x")],
          ["y's owner", ownerOf("y")],
        ] as const) {
          expect(await noWrite(fresh, label, () => cState(fresh, "x", actor)), `${label}: state`).toEqual(FORBIDDEN);
        }

        // not_allowed, nothing written, each on its own copy; the state there is none.
        for (const status of ["trialing", "comped", "past_due", "read_only"] as const) {
          await refused(await solo(defer, `t4s_${status}`, { status }), `status ${status}`);
        }
        await refused(await solo(defer, "t4ca", { status: "cancelled" }), "a founder-set cancelled");
        await refused(await solo(defer, "t4ov", { override: 14000 }), "an override of 14000");
        await refused(await solo(defer, "t4en", { plan: "ent", override: 40000 }), "enterprise with an override");
        await refused(await solo(defer, "t4e", {}, E_ISO), "clock = E");
        await refused(await solo(defer, "t4s", {}, instant(Date.parse(S_ISO), -1)), "clock = S - 1 µs");
        const renewed = await solo(defer, "t4rn");
        await setClock(renewed, E_ISO);
        expect((await charged(renewed, "x")).result, "setup: renewal_begin at E made the renewal row").toBe("charge");
        await setClock(renewed, T0);
        expect(await renewalOf(renewed, "x"), "setup: a renewal row for (x, E)").toMatchObject({ status: "open" });
        await refused(renewed, "a renewal row for (x, E)");

        // The boundary control: one microsecond before E.
        const edge = await solo(defer, "t4edge", {}, instant(E_MS, -1));
        expect(await cState(edge, "x", o), "E - 1 µs: cancellable").toEqual({ result: "ok", state: "cancellable", period_end: E_ISO_MS });
        expect(await cRequest(edge, "x", o), "E - 1 µs: cancelled").toEqual(CANCELLED);

        // A NULL or blank clinic or actor: 22023, nothing written.
        const codes: Record<string, string | undefined> = {};
        for (const [label, run] of [
          ["request NULL clinic", () => cRequest(fresh, "x", o, null)],
          ["request blank clinic", () => cRequest(fresh, "x", o, "  ")],
          ["request NULL actor", () => cRequest(fresh, "x", null)],
          ["request blank actor", () => cRequest(fresh, "x", "")],
          ["state NULL clinic", () => cState(fresh, "x", o, null)],
          ["state blank clinic", () => cState(fresh, "x", o, " ")],
          ["state NULL actor", () => cState(fresh, "x", null)],
          ["state blank actor", () => cState(fresh, "x", " ")],
        ] as const) {
          codes[label] = (await noWrite(fresh, label, () => pgError(run)))?.code;
        }
        expect(codes, "NULL and blank arguments").toEqual({
          "request NULL clinic": "22023",
          "request blank clinic": "22023",
          "request NULL actor": "22023",
          "request blank actor": "22023",
          "state NULL clinic": "22023",
          "state blank clinic": "22023",
          "state NULL actor": "22023",
          "state blank actor": "22023",
        });
      }),
    ONE_SERVER_MS * 10,
  );

  it(
    "T5: a hosted change payment started in the last 15 minutes on an open invoice of the clinic blocks the cancel (payment_in_progress); an older, voided, paid or another clinic's payment does not",
    () =>
      withCleanup(async (defer) => {
        // x/3 at T0, one copy per case. The attempt is made by plan_change_record as
        // mada_app with the clock at its start time; then the clock is set to T0.
        // On main the first call fails 42883.
        const o = ownerOf("x");
        const world = async (tag: string) => planWorld(defer, tag, [act("x"), act("y")]);
        const startedAt = async (db: Db, clinic: string, ms: number, pay: string) => {
          await setClock(db, instant(Date.parse(T0) + ms));
          const r = await recorded(db, clinic, "clinic", 4, pay);
          await setClock(db, T0);
          return r;
        };

        // Pending, started T0 - 14 min 59 s: payment_in_progress, nothing written.
        const inside = await world("t5a");
        await startedAt(inside, "x", -(14 * MINUTE + 59_000), "pay_a");
        expect(await noWrite(inside, "inside the window", () => cRequest(inside, "x", o)), "14 min 59 s").toEqual({ result: "payment_in_progress" });
        expect((await subRow(inside, "x")).status, "x is still active").toBe("active");

        // Started T0 - 15 min 1 s: cancelled.
        const outside = await world("t5b");
        await startedAt(outside, "x", -(15 * MINUTE + 1000), "pay_b");
        expect(await cRequest(outside, "x", o), "15 min 1 s").toEqual(CANCELLED);

        // The invoice voided by the founder: cancelled.
        const voided = await world("t5c");
        const v = await startedAt(voided, "x", -MINUTE, "pay_c");
        await voided.query(`UPDATE subscription_invoices SET status = 'void', voided_at = now(), void_reason = 'voided by the founder' WHERE number = $1`, [v.number]);
        expect(await cRequest(voided, "x", o), "a voided invoice").toEqual(CANCELLED);

        // The attempt succeeded (checkout_paid): cancelled.
        const done = await world("t5d");
        const d = await startedAt(done, "x", -(14 * MINUTE + 59_000), "pay_d");
        await setClock(done, instant(Date.parse(T0) - 10 * MINUTE));
        expect(await paid(done, "pay_d", Number(d.begin.amount_halalas)), "setup: the change payment is applied").toBe("activated");
        await setClock(done, T0);
        expect(await cRequest(done, "x", o), "a succeeded attempt").toEqual(CANCELLED);

        // A pending attempt of clinic y started T0 - 1 min, and none for x: x is cancelled.
        const other = await world("t5e");
        await startedAt(other, "y", -MINUTE, "pay_e");
        expect(await cRequest(other, "x", o), "another clinic's pending attempt").toEqual(CANCELLED);
        expect(await cRequest(other, "y", ownerOf("y")), "and y's own is refused").toEqual({ result: "payment_in_progress" });
      }),
    ONE_SERVER_MS * 8,
  );

  it(
    "T6: cancellation_undo restores the active status for the owner's live cancellation of the current period until E, never at or after E, never for a founder-made cancelled",
    () =>
      withCleanup(async (defer) => {
        // x/3 cancelled at T0. On main the first call fails 42883.
        const o = ownerOf("x");
        const world = async (tag: string) => {
          const db = await planWorld(defer, tag, [act("x"), act("y")]);
          await setClock(db, T0);
          expect(await cRequest(db, "x", o), "setup: cancelled at T0").toEqual(CANCELLED);
          return db;
        };

        // The undo at T0.
        const db = await planWorld(defer, "t6", [act("x"), act("y")]);
        await setClock(db, T0);
        const original = await subFull(db, "x");
        expect(await cRequest(db, "x", o), "setup: cancelled at T0").toEqual(CANCELLED);
        const events0 = await lastEventId(db);
        expect(await cUndo(db, "x", o), "undo at T0").toEqual({ result: "resumed" });
        expect(await subFull(db, "x"), "active again and nothing else changed").toEqual(original);
        expect(await eventsAfter(db, "x", events0), "one event: owner, status only").toEqual([
          { cause: "owner", db_role: "mada_app", old_status: "cancelled", new_status: "active", only_status: true },
        ]);
        expect(await kindsOf(db, "x"), "rows cancel, undo").toEqual(["cancel", "undo"]);
        expect(await noWrite(db, "a second undo", () => cUndo(db, "x", o)), "a second undo").toEqual(NOT_ALLOWED);

        // Cancel again: rows cancel, undo, cancel. An undo at E - 1 µs works.
        expect(await cRequest(db, "x", o), "cancel again").toEqual(CANCELLED);
        expect(await kindsOf(db, "x"), "rows cancel, undo, cancel").toEqual(["cancel", "undo", "cancel"]);
        await setClock(db, instant(E_MS, -1));
        expect(await cUndo(db, "x", o), "undo at E - 1 µs").toEqual({ result: "resumed" });
        expect((await subRow(db, "x")).status, "active").toBe("active");
        expect(await kindsOf(db, "x"), "rows cancel, undo, cancel, undo").toEqual(["cancel", "undo", "cancel", "undo"]);

        // not_allowed, nothing written, each on its own copy.
        const atE = await world("t6e");
        await setClock(atE, E_ISO);
        expect(await noWrite(atE, "undo at E", () => cUndo(atE, "x", o)), "undo at E").toEqual(NOT_ALLOWED);
        expect((await subRow(atE, "x")).status, "still cancelled at E").toBe("cancelled");

        const made = await solo(defer, "t6f", { status: "cancelled" });
        expect(await cancellationsOf(made, "x"), "setup: a founder-made cancelled has no row").toEqual([]);
        expect(await noWrite(made, "founder-made", () => cUndo(made, "x", o)), "a founder-set cancelled").toEqual(NOT_ALLOWED);

        const flipped = await world("t6g");
        await founder(flipped, "x", `status = 'active'`);
        expect(await noWrite(flipped, "flipped", () => cUndo(flipped, "x", o)), "the founder flipped the row to active").toEqual(NOT_ALLOWED);

        const closed = await world("t6h");
        await founder(closed, "x", `status = 'read_only'`);
        expect(await noWrite(closed, "read_only", () => cUndo(closed, "x", o)), "the founder set read_only").toEqual(NOT_ALLOWED);

        // forbidden: the therapist, a deactivated owner and y's owner. NULL or blank: 22023.
        const w = await world("t6i");
        for (const [label, actor] of [
          ["the therapist", therapistOf("x")],
          ["a deactivated owner", deadOwnerOf("x")],
          ["y's owner", ownerOf("y")],
        ] as const) {
          expect(await noWrite(w, label, () => cUndo(w, "x", actor)), label).toEqual(FORBIDDEN);
        }
        const codes: Record<string, string | undefined> = {};
        for (const [label, run] of [
          ["NULL clinic", () => cUndo(w, "x", o, null)],
          ["blank clinic", () => cUndo(w, "x", o, " ")],
          ["NULL actor", () => cUndo(w, "x", null)],
          ["blank actor", () => cUndo(w, "x", "  ")],
        ] as const) {
          codes[label] = (await noWrite(w, label, () => pgError(run)))?.code;
        }
        expect(codes, "NULL and blank arguments").toEqual({
          "NULL clinic": "22023",
          "blank clinic": "22023",
          "NULL actor": "22023",
          "blank actor": "22023",
        });
      }),
    ONE_SERVER_MS * 8,
  );

  it(
    "T7: a cancelled clinic is never listed by renewal_due, begun or billed at E and after, while an active control is; an undone clinic is billed again",
    () =>
      withCleanup(async (defer) => {
        // x/3 cancelled at T0; z/3 an active control with the same period and a token. On main
        // the first cancellation_request fails 42883.
        const db = await planWorld(defer, "t7", [act("x"), act("z")]);
        await setClock(db, T0);
        expect(await cRequest(db, "x", ownerOf("x")), "setup: x cancelled").toEqual(CANCELLED);
        for (const [label, ms] of [
          ["E", E_MS],
          ["E + 1 d", E_MS + DAY],
          ["E + 3 d", E_MS + 3 * DAY],
          ["E + 8 d", E_MS + 8 * DAY],
        ] as const) {
          await setClock(db, instant(ms));
          const snap = await snapshot(db);
          expect(await dueR(db), `${label}: renewal_due lists z and not x`).toEqual(["z"]);
          expect(await beginR(db, "x"), `${label}: renewal_begin('x')`).toEqual({ result: "not_due" });
          expect(changedTables(snap, await snapshot(db)), `${label}: x has no renewal row, no new invoice and no attempt`).toEqual({});
        }
        await setClock(db, E_ISO);
        expect((await charged(db, "z")).result, "z's first renewal_begin at E").toBe("charge");
        expect(
          (await db.query(`SELECT clinic_id FROM subscription_renewals ORDER BY 1`)).map((r) => r.clinic_id),
          "only z has a renewal row",
        ).toEqual(["z"]);

        // x cancelled and undone at T0: at E it is due.
        const undone = await planWorld(defer, "t7u", [act("x"), act("z")]);
        await setClock(undone, T0);
        expect(await cRequest(undone, "x", ownerOf("x")), "setup: cancelled").toEqual(CANCELLED);
        expect(await cUndo(undone, "x", ownerOf("x")), "setup: undone").toEqual({ result: "resumed" });
        await setClock(undone, E_ISO);
        expect(await dueR(undone), "an undone clinic is listed with the control").toEqual(["x", "z"]);
        expect((await charged(undone, "x")).result, "and billed").toBe("charge");
      }),
    ONE_SERVER_MS * 4,
  );

  it(
    "T8: a cancel keeps a scheduled plan change, which does nothing while cancelled and is live again after an undo",
    () =>
      withCleanup(async (defer) => {
        // x/5 (4 active members) schedules a reduction to 3, then cancels. On main
        // the first cancellation_request fails 42883 (the schedule is 0027's).
        const o = ownerOf("x");
        const world = async (tag: string) => {
          const db = await planWorld(defer, tag, [act("x", { seats: 5, used: 4 })]);
          await setClock(db, T0);
          expect(await schedule(db, "x", o, "clinic", 3), "setup: schedule clinic 3").toEqual({ result: "scheduled", period_end: E_ISO_MS });
          const id = String(await scheduledId(db, "x"));
          expect(await cRequest(db, "x", o), "setup: cancelled").toEqual(CANCELLED);
          return { db, id };
        };

        // While cancelled.
        const a = await world("t8a");
        expect(await state(a.db, "x", o), "plan_change_state").toEqual({ result: "not_allowed" });
        expect(await noWrite(a.db, "schedule", () => schedule(a.db, "x", o, "clinic", 2)), "plan_change_schedule").toEqual({ result: "not_allowed" });
        await setClock(a.db, E_ISO);
        expect(await noWrite(a.db, "renewal_begin", () => beginR(a.db, "x")), "renewal_begin at E").toEqual({ result: "not_due" });
        expect(
          (await changesOf(a.db, "x")).map((r) => r.kind),
          "the schedule's row is still the only one",
        ).toEqual(["scheduled"]);

        // On a copy undone at T0: the schedule is live again and the renewal bills 3 seats.
        const b = await world("t8b");
        expect(await cUndo(b.db, "x", o), "undo at T0").toEqual({ result: "resumed" });
        expect(String(await scheduledId(b.db, "x")), "plan_change_scheduled returns the schedule's id").toBe(b.id);
        await setClock(b.db, E_ISO);
        const c = await charged(b.db, "x");
        expect(c.amount_halalas, "the renewal is 3 x 15000").toBe(45000);
        expect(await renewalOf(b.db, "x"), "line 1: 3 x 15000").toMatchObject({ total_halalas: 45000, quantity: 3, unit: 15000 });
        expect(await subRow(b.db, "x"), "the subscription is at 3 seats").toMatchObject({ status: "active", seats: 3 });
      }),
    ONE_SERVER_MS * 4,
  );

  it(
    "T9: the job leaves a cancelled clinic alone before E and moves it to read_only at E, keeping the plan, seats and period",
    () =>
      withCleanup(async (defer) => {
        // x cancelled at T0. On main the first cancellation_request fails 42883.
        const db = await planWorld(defer, "t9", [act("x")]);
        await setClock(db, T0);
        expect(await cRequest(db, "x", ownerOf("x")), "setup: cancelled").toEqual(CANCELLED);
        const row0 = await subFull(db, "x");
        const events0 = await lastEventId(db);

        const early = await runJob(db, new Date(E_MS - 1));
        expect(early.changed.filter((c) => c.clinicId === "x"), "E - 1 ms: no change for x").toEqual([]);
        expect(await subFull(db, "x"), "E - 1 ms: x is as it was").toEqual(row0);
        expect(await eventsAfter(db, "x", events0), "E - 1 ms: no event").toEqual([]);

        const atE = await runJob(db, new Date(E_ISO));
        expect(atE.changed.filter((c) => c.clinicId === "x"), "E: x goes from cancelled to read_only").toEqual([
          { clinicId: "x", from: "cancelled", to: "read_only" },
        ]);
        expect(await subFull(db, "x"), "plan, seats and period are kept").toEqual({ ...row0, status: "read_only" });
        const events = await eventsAfter(db, "x", events0);
        expect(events, "one event: the scheduled job, status only").toEqual([
          { cause: "scheduled_job", db_role: expect.any(String), old_status: "cancelled", new_status: "read_only", only_status: true },
        ]);
      }),
    ONE_SERVER_MS * 3,
  );

  it(
    "T10: the card of a clinic whose cancellation has taken effect is due, and only that one; begin holds the row without writing; removal needs the same token and deletes only that clinic's card rows; the removal row does not change liveness",
    () =>
      withCleanup(async (defer) => {
        // x and w cancelled at T0 with tokens; v cancelled and undone; u founder-set cancelled;
        // r read_only through past_due; q cancelled with no token. On main the first call fails 42883.
        const db = await planWorld(defer, "t10", [
          act("x"),
          act("w"),
          act("v"),
          act("u", { status: "cancelled" }),
          act("r", { status: "past_due" }),
          act("q", { token: false }),
        ]);
        await founder(db, "r", `status = 'read_only'`);
        await setClock(db, T0);
        for (const id of ["x", "w", "v", "q"]) expect(await cRequest(db, id, ownerOf(id)), `setup: ${id} cancelled`).toEqual(CANCELLED);
        expect(await cUndo(db, "v", ownerOf("v")), "setup: v undone").toEqual({ result: "resumed" });
        const tokenX = String((await tokenOf(db, "x")).token);

        // Clock T0: nothing is due.
        expect(await cardsDue(db), "T0: nothing is due").toEqual([]);
        expect(await noWrite(db, "begin at T0", () => cardBegin(db, "x")), "T0: begin").toEqual({ result: "not_due" });
        expect(await noWrite(db, "removed at T0", () => cardRemoved(db, "x", tokenX)), "T0: removed").toBe("not_due");

        // Clock E: exactly w and x. The job moves x to read_only, and it is still due.
        await setClock(db, E_ISO);
        expect(await cardsDue(db), "E: due is w and x (not v, u, r or q)").toEqual(["w", "x"]);
        await runJob(db, new Date(E_ISO));
        expect((await subRow(db, "x")).status, "setup: the job moved x").toBe("read_only");
        expect(await cardsDue(db), "after the job: x is still due").toEqual(["w", "x"]);

        // begin answers remove with the token, writes nothing, and holds x's row until the transaction ends.
        const idle = await snapshot(db);
        const holder = await openApp(db, defer, null);
        expect((await holder.query(CARD_BEGIN_SQL, ["x"])).rows[0].r, "begin at E").toEqual({ result: "remove", token: tokenX });
        const waiter = await clientOn(db.ownerUrl, defer);
        await waiter.query("BEGIN");
        await waiter.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
        const pid = await backendPid(waiter);
        const pending = startOn(waiter, `UPDATE subscriptions SET reason = $1, seats = seats WHERE clinic_id = 'x'`, [REASON]);
        expect(await lockWait(db, pid), "a founder UPDATE of x's row waits for begin's lock").toMatchObject({ wait_event_type: "Lock" });
        const other = await Promise.race([founder(db, "w", `seats = seats`).then(() => "done" as const), sleep(2000).then(() => "waited" as const)]);
        expect(other, "a founder update of w does not wait").toBe("done");
        await holder.query("COMMIT");
        const waited = await pending;
        expect("err" in waited ? waited.err : null, "the waiting UPDATE ran after the commit").toBeNull();
        await waiter.query("COMMIT");
        expect(
          names(changedTables(idle, await snapshot(db))).filter((t) => t !== "subscription_events" && t !== "subscriptions"),
          "begin wrote nothing besides the founder's own two edits",
        ).toEqual([]);

        // A token other than the held one: changed, nothing written.
        expect(await noWrite(db, "tok_other", () => cardRemoved(db, "x", "tok_other")), "a different token").toBe("changed");

        // The removal.
        const beforeRemoval = await snapshot(db);
        expect(await cardRemoved(db, "x", tokenX), "removed").toBe("removed");
        const changes = changedTables(beforeRemoval, await snapshot(db));
        expect(names(changes), "only the card, the token and the cancellation rows changed (x's subscription row and events are as they were)").toEqual([
          "subscription_cancellations",
          "subscription_card_tokens",
          "subscription_cards",
        ]);
        expect(
          { tokens: changes.subscription_card_tokens.removed.length + changes.subscription_card_tokens.added.length, cards: changes.subscription_cards.removed.length + changes.subscription_cards.added.length },
          "one row each went",
        ).toEqual({ tokens: 1, cards: 1 });
        expect(changes.subscription_card_tokens.removed[0], "x's token row went").toContain(tokenX);
        expect(changes.subscription_cards.removed[0].startsWith("(x,"), "x's card row went").toBe(true);
        expect([await tokenOf(db, "x"), await cardOf(db, "x")], "x has neither").toEqual([undefined, undefined]);
        expect([(await tokenOf(db, "w")).token, (await cardOf(db, "w")).payment_id], "w keeps both").toEqual(["tok_test_w", "pay_old_w"]);
        expect(await cancellationsOf(db, "x"), "a card_removed row (x, card_removed, E, NULL, now())").toEqual([
          { kind: "cancel", period_end: E_ISO, requested_by: ownerOf("x"), fresh: true },
          { kind: "card_removed", period_end: E_ISO, requested_by: null, fresh: true },
        ]);
        expect(await noWrite(db, "again", () => cardRemoved(db, "x", tokenX)), "calling it again").toBe("not_due");
        expect(await cardsDue(db), "due is now w").toEqual(["w"]);

        // After removal the founder re-subscribes x (active, a new period, a new token): x is not due.
        await founder(
          db,
          "x",
          `status = 'active', current_period_start = ${at(E_ISO)}, current_period_end = public.billing_period_end(${at(E_ISO)})`,
        );
        await db.query(`INSERT INTO subscription_card_tokens(clinic_id, token, saved_at) VALUES ('x', 'tok_new_x', now())`);
        expect(await cardsDue(db), "a re-subscribed x is not due").toEqual(["w"]);

        // The card_removed row doesn't change liveness: the clock back at T0 with x still cancelled.
        const live = await planWorld(defer, "t10l", [act("x")]);
        await setClock(live, T0);
        expect(await cRequest(live, "x", ownerOf("x")), "setup: cancelled").toEqual(CANCELLED);
        await setClock(live, E_ISO);
        const t = String((await tokenOf(live, "x")).token);
        expect(await cardRemoved(live, "x", t), "setup: removed at E while cancelled").toBe("removed");
        await setClock(live, T0);
        expect(await cState(live, "x", ownerOf("x")), "T0: x is still cancelled").toEqual({ result: "ok", state: "cancelled", period_end: E_ISO_MS });
      }),
    ONE_SERVER_MS * 8,
  );

  it(
    "T11: cancelling, removing the card and the job delete nothing: only the subscription status, its events, the cancellation rows and the card and token rows differ",
    () =>
      withCleanup(async (defer) => {
        // x/3 with 2 patients, 2 sessions, 1 clinical invoice and 2 subscription invoices.
        // On main the first cancellation_request fails 42883.
        const db = await planWorld(defer, "t11", [act("x")]);
        await db.query(`INSERT INTO patients(id, name, "caseKey", "createdAt", clinic_id) VALUES ('xp1', 'مريض أول', 'back', $1, 'x'), ('xp2', 'مريض ثان', 'back', $1, 'x')`, [CREATED_AT]);
        await db.query(
          `INSERT INTO sessions(id, "patientId", status, date, "handoutToken", "createdAt", "updatedAt", clinic_id)
           VALUES ('xs1', 'xp1', 'draft', '2026-12-02', 'ht_x_1', $1, $1, 'x'), ('xs2', 'xp2', 'draft', '2026-12-03', 'ht_x_2', $1, $1, 'x')`,
          [CREATED_AT],
        );
        await db.query(`INSERT INTO invoices(id, "patientId", date, items, total, paid, clinic_id) VALUES ('xinv1', 'xp1', '2026-12-01', '[]', 100.5, 0, 'x')`);
        await db.query(`
          DO $$
          DECLARE n integer;
          BEGIN
            INSERT INTO subscription_invoices(clinic_id, period_start, period_end, subtotal_halalas, vat_rate_basis_points, vat_halalas, total_halalas, status)
            VALUES ('x', '2025-12-28T21:00:00Z', '2026-01-28T21:00:00Z', ${OLD_TOTAL}, 0, 0, ${OLD_TOTAL}, 'open')
            RETURNING number INTO n;
            INSERT INTO subscription_invoice_lines(invoice_number, clinic_id, line_no, kind, description, quantity, unit_price_halalas, amount_halalas)
            VALUES (n, 'x', 1, 'seats', 'اشتراك مدى الشهري: العيادة', 3, 15000, ${OLD_TOTAL});
          END
          $$`);
        expect(
          Number((await db.query(`SELECT count(*)::int AS n FROM subscription_invoices WHERE clinic_id = 'x'`))[0].n),
          "setup: 2 subscription invoices",
        ).toBe(2);

        const before = await snapshot(db);
        await setClock(db, T0);
        expect(await cRequest(db, "x", ownerOf("x")), "cancel at T0").toEqual(CANCELLED);
        await setClock(db, E_ISO);
        expect(await cardsDue(db), "the card is due").toEqual(["x"]);
        const token = String((await tokenOf(db, "x")).token);
        expect(await cardBegin(db, "x"), "begin").toEqual({ result: "remove", token });
        expect(await cardRemoved(db, "x", token), "removed").toBe("removed");
        const ran = await runJob(db, new Date(E_ISO));
        expect(ran.changed.filter((c) => c.clinicId === "x"), "the job moved x").toEqual([{ clinicId: "x", from: "cancelled", to: "read_only" }]);

        const changes = changedTables(before, await snapshot(db));
        expect(names(changes), "the only tables that differ").toEqual([
          "subscription_card_tokens",
          "subscription_cancellations",
          "subscription_cards",
          "subscription_events",
          "subscriptions",
        ].sort());
        expect(
          {
            subscriptionsAdded: changes.subscriptions.added.length,
            subscriptionsRemoved: changes.subscriptions.removed.length,
            events: changes.subscription_events.added.length - changes.subscription_events.removed.length,
            eventsRemoved: changes.subscription_events.removed.length,
            cancellations: changes.subscription_cancellations.added.length - changes.subscription_cancellations.removed.length,
            cancellationsRemoved: changes.subscription_cancellations.removed.length,
            cards: changes.subscription_cards.removed.length - changes.subscription_cards.added.length,
            cardsAdded: changes.subscription_cards.added.length,
            tokens: changes.subscription_card_tokens.removed.length - changes.subscription_card_tokens.added.length,
            tokensAdded: changes.subscription_card_tokens.added.length,
          },
          "counts: the row changed status, +2 events, +2 cancellation rows, -1 card, -1 token",
        ).toEqual({
          subscriptionsAdded: 1,
          subscriptionsRemoved: 1,
          events: 2,
          eventsRemoved: 0,
          cancellations: 2,
          cancellationsRemoved: 0,
          cards: 1,
          cardsAdded: 0,
          tokens: 1,
          tokensAdded: 0,
        });
        expect(changes.subscriptions.added[0], "the subscription row is now read_only").toContain("read_only");
        expect((await subRow(db, "x")).status, "read_only").toBe("read_only");
      }),
    ONE_SERVER_MS * 3,
  );

  it(
    "T12: cancellation_request waits for a founder transaction holding the row and then decides from the row it finds",
    () =>
      withCleanup(async (defer) => {
        // x/3 at T0. On main the first call fails 42883.
        const o = ownerOf("x");

        // The founder sets past_due and holds the row; the request waits, then answers not_allowed.
        const a = await planWorld(defer, "t12a", [act("x")]);
        await setClock(a, T0);
        const before = await snapshot(a);
        const f = await openFounder(a, defer, `status = 'past_due'`);
        const app = await openApp(a, defer, "x");
        const pid = await backendPid(app);
        const pending = startOn(app, REQUEST_SQL, ["x", o]);
        expect(await lockWait(a, pid), "the request waits on x's row").toMatchObject({ wait_event_type: "Lock" });
        await f.query("COMMIT");
        const answer = await pending;
        await app.query("COMMIT");
        expect("rows" in answer ? answer.rows[0].r : answer, "after the founder's commit").toEqual(NOT_ALLOWED);
        expect(await cancellationsOf(a, "x"), "no cancellation row").toEqual([]);
        expect((await subRow(a, "x")).status, "x is past_due").toBe("past_due");
        expect(names(changedTables(before, await snapshot(a))), "only the founder's own change").toEqual(["subscription_events", "subscriptions"]);

        // Control: the founder changes only the reason; the request then cancels.
        const b = await planWorld(defer, "t12b", [act("x")]);
        await setClock(b, T0);
        const f2 = await openFounder(b, defer, `seats = seats`);
        const app2 = await openApp(b, defer, "x");
        const pid2 = await backendPid(app2);
        const pending2 = startOn(app2, REQUEST_SQL, ["x", o]);
        expect(await lockWait(b, pid2), "control: the request waits on x's row").toMatchObject({ wait_event_type: "Lock" });
        await f2.query("COMMIT");
        const answer2 = await pending2;
        await app2.query("COMMIT");
        expect("rows" in answer2 ? norm(answer2.rows[0].r as Answer) : answer2, "control: after a reason-only change").toEqual(CANCELLED);
        expect((await subRow(b, "x")).status, "control: cancelled").toBe("cancelled");
        expect(await kindsOf(b, "x"), "control: one cancel row").toEqual(["cancel"]);
      }),
    ONE_SERVER_MS * 3,
  );
});
