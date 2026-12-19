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

// T1–T11 of #138 (Start a paid plan), part 138a-0: the database half, written
// before the implementation, in a separate session, from the approved spec
// (v3). PR 138a-0 ships them with no migration, so every one is red on main by
// design, until 138a merges 0023_checkout.sql. The six edits E1–E6 are in
// pg-staff (M6), pg-subscriptions (SB6), pg-subscription-invoices (SI10),
// pg-rls (R4), pg-migrations (T1) and pg-clinic-schema (S1), each marked
// "#138 (PR 138a-0)". SL4 in pg-seats.test.ts is not edited and must stay
// green.
//
// What each does on main, where migrations/0023_checkout.sql doesn't exist,
// and so none of the three tables and none of the six functions does:
//  - T1: the 0001–0022 control passes, then reading
//    migrations/0023_checkout.sql gives ENOENT, not "applied" and not P0001.
//  - T2, T3, T4, T5, T6, T7, T8, T9, T10, T11: the first catalog read is
//    empty, or the first call fails 42883 (no such function) or 42P01 (no such
//    table).
//
// "Admin" is the harness's admin URL (`db.query`, `db.ownerUrl`), a
// superuser. "As mada_app" is `db.url`. The tests import no app code: every
// call goes through SQL. Plans are seeded as admin: individual v1 (1 seat,
// allowance), clinic v1 retired plus clinic v2 active (2–10 seats, impact
// dashboard), enterprise v1 (active, not public). Status edits are as admin
// with the cause `founder` and a reason. The retired-only code `legacy` is
// seeded on its own database (plans_code_check is dropped there, as admin, so
// the code can exist). `checkout_begin` and `checkout_record` run in a clinic
// context, as the owner's request would; `checkout_paid` and
// `checkout_declined` run with no clinic context, as the return route and the
// webhook would (they have no session). "Unchanged" means the `row::text` of
// every table in public is the same before and after. The helpers are copied
// from pg-subscription-invoices.test.ts. Nothing is shared.

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** One server on a template copy: the first test in a run also pays for the migrating server start. */
const ONE_SERVER_MS = 2 * SERVER_START_MS + 120_000;
/** A test with no server. */
const NO_SERVER_MS = 120_000;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const MIGRATION = "0023_checkout.sql";
const REASON = "تعديل المؤسس للاختبار";

/** The migrations before 0023, in the runner's order. */
const BEFORE_0023 = [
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
];

const CHECKOUTS = "subscription_checkouts";
const CARDS = "subscription_cards";
const TOKENS = "subscription_card_tokens";
const NEW_TABLES = [CHECKOUTS, CARDS, TOKENS];
const WRITERS = ["checkout_begin", "checkout_declined", "checkout_paid", "checkout_record"];
const SIX_FUNCTIONS = ["billing_period_end", "checkout_begin", "checkout_declined", "checkout_paid", "checkout_record", "checkout_refuse"];

/** The plan versions every fixture database has. */
const INDIVIDUAL_PRICE = 20000;
const CLINIC_V1_PRICE = 12000;
const CLINIC_V2_PRICE = 15000;
const ENTERPRISE_PRICE = 50000;
const DESC_PREFIX = "اشتراك مدى الشهري: ";
const CLINIC_NAME_AR = "العيادة";
const INDIVIDUAL_NAME_AR = "الفردي";
const ENTERPRISE_NAME_AR = "المؤسسات";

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

const C2_NAME = "عيادة الاختبار الثانية";
const C3_NAME = "عيادة الاختبار الثالثة";

/**
 * A template copy with the three plan families, clinics c1 (the seed), c2 and
 * c3, and the accounts: own_c1, own_c2 and own_c3 (owners), th_c1 (a
 * therapist of c1) and dead_c1 (a deactivated owner of c1). c1's subscription
 * is `comped` with 5 seats (the seed); c2 and c3 start `trialing` with 3 seats,
 * as the database creates new clinics.
 */
async function fixtureDb(defer: Defer, tag: string, opts: { plans?: boolean } = {}): Promise<Db> {
  const db = await templateCopy(defer, tag);
  if (opts.plans !== false) {
    await insertPlan(db, {
      code: "individual",
      version: 1,
      nameAr: INDIVIDUAL_NAME_AR,
      price: INDIVIDUAL_PRICE,
      min: 1,
      max: 1,
      allowance: 30,
      features: [],
      active: true,
      isPublic: true,
    });
    await insertPlan(db, {
      code: "clinic",
      version: 1,
      nameAr: CLINIC_NAME_AR,
      price: CLINIC_V1_PRICE,
      min: 2,
      max: 10,
      allowance: null,
      features: ["impact_dashboard"],
      active: false,
      isPublic: true,
    });
    await insertPlan(db, {
      code: "clinic",
      version: 2,
      nameAr: CLINIC_NAME_AR,
      price: CLINIC_V2_PRICE,
      min: 2,
      max: 10,
      allowance: null,
      features: ["impact_dashboard"],
      active: true,
      isPublic: true,
    });
    await insertPlan(db, {
      code: "enterprise",
      version: 1,
      nameAr: ENTERPRISE_NAME_AR,
      price: ENTERPRISE_PRICE,
      min: 1,
      max: 9999,
      allowance: null,
      features: [],
      active: true,
      isPublic: false,
    });
  }
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('c2', $1, $3), ('c3', $2, $3)`, [C2_NAME, C3_NAME, CREATED_AT]);
  await addStaff(db, "own_c1", "c1", "owner");
  await addStaff(db, "th_c1", "c1", "therapist");
  await addStaff(db, "dead_c1", "c1", "owner", true);
  await addStaff(db, "own_c2", "c2", "owner");
  await addStaff(db, "own_c3", "c3", "owner");
  return db;
}

/** The founder's hand edit, as admin, in one transaction, with a reason: `set` is the SET list after the reason. */
async function founder(db: Db, clinic: string, set: string): Promise<void> {
  await runTx(db.ownerUrl, {}, [
    `SELECT set_config('mada.subscription_cause', 'founder', true)`,
    { sql: `UPDATE subscriptions SET reason = $1, ${set} WHERE clinic_id = $2`, params: [REASON, clinic] },
  ]);
}

/** The statuses a checkout may start from, and the ones it may not, as a founder SET list. */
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

/** The founder's edit to a status, with the reason cleared again when the status needs none. */
async function setStatus(db: Db, clinic: string, status: keyof typeof STATUS_SET): Promise<void> {
  await founder(db, clinic, STATUS_SET[status]);
}

/* ─── Calling the functions ────────────────────────────────────────────── */

const newPayment = () => `pay_${randomBytes(6).toString("hex")}`;
const urlOf = (pay: string) => `https://pay.example.test/h/${pay}`;
const newToken = () => `tok_test_${randomBytes(6).toString("hex")}`;

type Begin = Record<string, unknown> & { result: string };

/** `checkout_begin` as mada_app in the clinic's context (one transaction). */
async function begin(db: Db, clinic: string, actor: string | null, plan: string | null, seats: number | null): Promise<Begin> {
  const rows = await runTx(db.url, { clinic }, [
    { sql: `SELECT public.checkout_begin($1, $2, $3, $4) AS r`, params: [clinic, actor, plan, seats] },
  ]);
  return rows[0].r as Begin;
}

/** `checkout_record` as mada_app in the clinic's context (one transaction). */
async function record(
  db: Db,
  a: { clinic: string; actor: string; plan: string; version: number; seats: number; pay: string; url?: string },
): Promise<Begin> {
  const rows = await runTx(db.url, { clinic: a.clinic }, [
    {
      sql: `SELECT public.checkout_record($1, $2, $3, $4, $5, $6, $7) AS r`,
      params: [a.clinic, a.actor, a.plan, a.version, a.seats, a.pay, a.url ?? urlOf(a.pay)],
    },
  ]);
  return rows[0].r as Begin;
}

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

type CardFields = { token?: string; brand?: string; last4?: string; month?: number; year?: number };

const paidArgs = (pay: string, amount: number, c: CardFields = {}) => [
  pay,
  amount,
  c.token ?? newToken(),
  c.brand ?? "visa",
  c.last4 ?? "1111",
  c.month ?? 12,
  c.year ?? 2030,
];

const PAID_SQL = `SELECT public.checkout_paid($1, $2, $3, $4, $5, $6, $7) AS r`;

/** `checkout_paid` as mada_app with no clinic context (as the return route has none): its text answer. */
async function paid(db: Db, pay: string | null, amount: number | null, c: CardFields = {}): Promise<string> {
  const [, , token, brand, last4, month, year] = paidArgs("", 0, c);
  return (await runTx(db.url, {}, [{ sql: PAID_SQL, params: [pay, amount, token, brand, last4, month, year] }]))[0].r as string;
}

/** `checkout_declined` as mada_app with no clinic context: its text answer. */
async function declined(db: Db, pay: string, code: string | null = "card_declined"): Promise<string> {
  return (await runTx(db.url, {}, [{ sql: `SELECT public.checkout_declined($1, $2) AS r`, params: [pay, code] }]))[0].r as string;
}

/** One attempt, by payment id. */
const attemptOf = async (db: Db, pay: string) =>
  (
    await db.query(
      `SELECT status, failure_code, finished_at IS NOT NULL AS finished, (finished_at >= started_at) AS in_order, amount_halalas
       FROM subscription_invoice_attempts WHERE method = 'card' AND reference = $1`,
      [pay],
    )
  )[0];

/** One invoice, by number. */
const invoiceOf = async (db: Db, number: number) =>
  (
    await db.query(
      `SELECT status, paid_at IS NOT NULL AS has_paid_at, voided_at IS NOT NULL AS has_voided_at, void_reason, subtotal_halalas, vat_rate_basis_points,
              vat_halalas, total_halalas
       FROM subscription_invoices WHERE number = $1`,
      [number],
    )
  )[0];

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

/* ─── The tests ────────────────────────────────────────────────────────── */

describe("checkout (#138, 138a)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "T1: 0023_checkout.sql under a NOSUPERUSER BYPASSRLS owner applies; under an owner without BYPASSRLS it fails P0001 naming the role and leaves no table or function behind",
    () =>
      withCleanup(async (defer) => {
        // The guard (done-when "RLS can't blind the definer functions"). No
        // server. On main (b) gives ENOENT, not "applied", and (c) gives
        // ENOENT, not P0001.
        const tablesAndFunctions = async (db: Db) => ({
          tables: await Promise.all(NEW_TABLES.map(async (t) => (await db.query(`SELECT to_regclass($1)::text AS t`, [`public.${t}`]))[0].t)),
          functions: (
            await db.query(`SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = ANY($1::text[]) ORDER BY 1`, [SIX_FUNCTIONS])
          ).map((r) => r.proname),
        });

        // (a) A BYPASSRLS owner that isn't a superuser: 0001–0022, then 0023.
        const a = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(a.url, BEFORE_0023), `(a) control: 0001–0022 as ${a.role}`).toEqual(applied(BEFORE_0023));
        expect(await tablesAndFunctions(a.db), "(a) control: nothing of 0023 exists yet").toEqual({ tables: [null, null, null], functions: [] });
        expect(await applyEach(a.url, [MIGRATION]), `(a) ${MIGRATION} as ${a.role}`).toEqual(applied([MIGRATION]));
        expect(await tablesAndFunctions(a.db), "(a) the three tables and six functions exist").toEqual({
          tables: NEW_TABLES.map((t) => `${t}`),
          functions: [...SIX_FUNCTIONS],
        });

        // (b) The same files as an owner without BYPASSRLS.
        const b = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(b.url, BEFORE_0023), `(b) control: 0001–0022 as ${b.role}`).toEqual(applied(BEFORE_0023));
        await runOn(testDatabaseUrl(), `ALTER ROLE ${b.role} NOBYPASSRLS`);
        const err = await pgError(() => applyAs(b.url, readMigration(MIGRATION)));
        expect(err, `(c) ${MIGRATION} as ${b.role} without BYPASSRLS`).toMatchObject({
          code: "P0001",
          message: expect.stringContaining(b.role),
        });
        expect(await tablesAndFunctions(b.db), "(c) nothing is left behind").toEqual({ tables: [null, null, null], functions: [] });
      }),
    NO_SERVER_MS,
  );

  it(
    "T2: the catalog is exactly as specified: columns, named constraints, composite keys, policies, two refusal triggers, six functions with their attributes and grants, schema-qualified bodies, and the grants on the three tables",
    () =>
      withCleanup(async (defer) => {
        // A template copy with a recorded checkout for the control, no
        // server. On main the catalog reads are empty, so the first
        // assertion, the column list, fails.
        const db = await fixtureDb(defer, "t2");
        const tables = NEW_TABLES;

        // Columns: names, types, NOT NULL, no default, no identity.
        const columns = await db.query(
          `SELECT c.relname AS tbl, a.attname AS col, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null,
                  pg_get_expr(d.adbin, d.adrelid) AS dflt, a.attidentity::text AS identity
           FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
             LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
           WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[]) AND a.attnum > 0 AND NOT a.attisdropped`,
          [tables],
        );
        const col = (tbl: string, name: string, type: string) => ({ tbl, col: name, type, not_null: true, dflt: null, identity: "" });
        const tz = "timestamp with time zone";
        const byTblCol = (r: Row) => `${String(r.tbl)} ${String(r.col)}`;
        expect(sorted(columns, byTblCol), "columns, in all three tables").toEqual(
          sorted(
            [
              col(CHECKOUTS, "payment_id", "text"),
              col(CHECKOUTS, "clinic_id", "text"),
              col(CHECKOUTS, "invoice_number", "integer"),
              col(CHECKOUTS, "plan_code", "text"),
              col(CHECKOUTS, "plan_version", "integer"),
              col(CHECKOUTS, "seats", "integer"),
              col(CHECKOUTS, "started_by", "text"),
              col(CHECKOUTS, "redirect_url", "text"),
              col(CHECKOUTS, "created_at", tz),
              col(CARDS, "clinic_id", "text"),
              col(CARDS, "payment_id", "text"),
              col(CARDS, "brand", "text"),
              col(CARDS, "last4", "text"),
              col(CARDS, "exp_month", "integer"),
              col(CARDS, "exp_year", "integer"),
              col(CARDS, "saved_at", tz),
              col(TOKENS, "clinic_id", "text"),
              col(TOKENS, "token", "text"),
              col(TOKENS, "saved_at", tz),
            ],
            byTblCol,
          ),
        );
        expect(
          columns.filter((c) => c.col === "attempt_id"),
          "no attempt_id column anywhere (D21)",
        ).toEqual([]);

        // Constraints by kind. Names the spec gives are pinned; the others are
        // matched by what they cover.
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
            "checkouts p": names(CHECKOUTS, "p"),
            "checkouts f": names(CHECKOUTS, "f"),
            "checkouts u": names(CHECKOUTS, "u"),
            "checkouts c": names(CHECKOUTS, "c"),
            "cards p": names(CARDS, "p").length,
            "cards f": names(CARDS, "f").length,
            "cards u": names(CARDS, "u"),
            "tokens p": names(TOKENS, "p").length,
            "tokens f": names(TOKENS, "f").length,
            "tokens u": names(TOKENS, "u"),
          },
          "constraint names",
        ).toEqual({
          "checkouts p": ["subscription_checkouts_pkey"],
          "checkouts f": [
            "subscription_checkouts_clinic_id_fkey",
            "subscription_checkouts_invoice_fkey",
            "subscription_checkouts_plan_fkey",
            "subscription_checkouts_started_by_fkey",
          ],
          "checkouts u": ["subscription_checkouts_payment_id_clinic_id_key"],
          "checkouts c": ["subscription_checkouts_payment_id_check", "subscription_checkouts_redirect_url_check", "subscription_checkouts_seats_check"],
          "cards p": 1,
          "cards f": 2,
          "cards u": [],
          "tokens p": 1,
          "tokens f": 1,
          "tokens u": [],
        });
        expect(names(CARDS, "f"), "cards: the composite checkout key is named").toContain("subscription_cards_checkout_fkey");
        expect(names(CARDS, "c"), "cards: the last4 check is named").toContain("subscription_cards_last4_check");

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
        expect(sorted(foreignKeys, fkKey), "foreign keys, all NO ACTION, the card's composite").toEqual(
          sorted(
            [
              fk(CHECKOUTS, ["clinic_id"], "clinics", ["id"]),
              fk(CHECKOUTS, ["invoice_number", "clinic_id"], "subscription_invoices", ["number", "clinic_id"]),
              fk(CHECKOUTS, ["plan_code", "plan_version"], "plans", ["code", "version"]),
              fk(CHECKOUTS, ["started_by"], "staff", ["id"]),
              fk(CARDS, ["clinic_id"], "clinics", ["id"]),
              fk(CARDS, ["payment_id", "clinic_id"], CHECKOUTS, ["payment_id", "clinic_id"]),
              fk(TOKENS, ["clinic_id"], "clinics", ["id"]),
            ],
            fkKey,
          ),
        );
        const compositeName = await db.query(
          `SELECT conname FROM pg_constraint WHERE conrelid = 'public.subscription_cards'::regclass AND contype = 'f' AND array_length(conkey, 1) = 2`,
        );
        expect(compositeName, "the composite card key is subscription_cards_checkout_fkey").toEqual([{ conname: "subscription_cards_checkout_fkey" }]);
        const keyColumns = await db.query(
          `SELECT c.relname AS tbl, k.contype::text AS contype, (SELECT array_agg(a.attname::text ORDER BY n.i) FROM unnest(k.conkey) WITH ORDINALITY AS n(attnum, i)
              JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = n.attnum) AS cols
           FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
           WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[]) AND k.contype IN ('p', 'u')`,
          [tables],
        );
        const keyOf = (r: Row) => `${String(r.tbl)} ${String(r.contype)}`;
        expect(sorted(keyColumns, keyOf), "primary and unique keys' columns").toEqual(
          sorted(
            [
              { tbl: TOKENS, contype: "p", cols: ["clinic_id"] },
              { tbl: CARDS, contype: "p", cols: ["clinic_id"] },
              { tbl: CHECKOUTS, contype: "p", cols: ["payment_id"] },
              { tbl: CHECKOUTS, contype: "u", cols: ["payment_id", "clinic_id"] },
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
          "row security on all three",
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

        // Triggers: exactly the two refusal triggers on the checkouts.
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
        expect(sorted(triggers, (r) => String(r.tgname)), "the two refusal triggers, and no other trigger on the three tables").toEqual([
          {
            tbl: CHECKOUTS,
            tgname: "subscription_checkouts_no_change",
            tgenabled: "O",
            proname: "checkout_refuse",
            events: "UPDATE OR DELETE",
            timing: "BEFORE",
            level: "ROW",
          },
          {
            tbl: CHECKOUTS,
            tgname: "subscription_checkouts_no_truncate",
            tgenabled: "O",
            proname: "checkout_refuse",
            events: "TRUNCATE",
            timing: "BEFORE",
            level: "STATEMENT",
          },
        ]);

        // Functions.
        const fns = await db.query(
          `SELECT p.proname, p.prosecdef, l.lanname AS lang, p.provolatile::text AS volatility, p.proconfig, pg_get_function_result(p.oid) AS result,
                  has_function_privilege('mada_app', p.oid, 'EXECUTE') AS app_may,
                  (p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')) AS public_may,
                  (SELECT coalesce(json_agg(g.who ORDER BY g.who), '[]'::json) FROM (
                     SELECT coalesce(r.rolname, a.grantee::text) AS who FROM aclexplode(p.proacl) a
                       LEFT JOIN pg_roles r ON r.oid = a.grantee WHERE a.grantee <> p.proowner) g) AS non_owner_grantees,
                  p.prosrc
           FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
           WHERE p.pronamespace = 'public'::regnamespace AND p.proname = ANY($1::text[]) ORDER BY p.proname`,
          [SIX_FUNCTIONS],
        );
        expect(
          fns.map((f) => f.proname),
          "exactly the six functions, one each",
        ).toEqual(SIX_FUNCTIONS);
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
        expect(attrs(byName.checkout_begin), "checkout_begin").toEqual(writer("jsonb"));
        expect(attrs(byName.checkout_record), "checkout_record").toEqual(writer("jsonb"));
        expect(attrs(byName.checkout_paid), "checkout_paid").toEqual(writer("text"));
        expect(attrs(byName.checkout_declined), "checkout_declined").toEqual(writer("text"));
        for (const w of WRITERS) expect(byName[w].proconfig, `${w}: proconfig is search_path and nothing else`).toEqual(["search_path=public, pg_temp"]);
        expect(attrs(byName.checkout_refuse), "checkout_refuse: invoker, nobody may execute it").toEqual({
          prosecdef: false,
          lang: "plpgsql",
          volatility: "v",
          result: "trigger",
          app_may: false,
          public_may: false,
          grantees: [],
        });
        expect(attrs(byName.billing_period_end), "billing_period_end: invoker, STABLE, sql, nobody may execute it").toEqual({
          prosecdef: false,
          lang: "sql",
          volatility: "s",
          result: "timestamp with time zone",
          app_may: false,
          public_may: false,
          grantees: [],
        });

        // Bodies: no bare table name after FROM, JOIN, INTO or UPDATE, no
        // DELETE or TRUNCATE, no seat_limit, no write to clinics or
        // seat_limit_events.
        const allTables = (await db.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`)).map((r) => r.tablename as string);
        expect(allTables, "setup: the table list includes the new tables and clinics").toEqual(expect.arrayContaining([...NEW_TABLES, "clinics", "seat_limit_events"]));
        const BARE_TABLE = new RegExp(`\\b(?:from|join|into|update)\\s+"?(?:${allTables.join("|")})\\b`, "i");
        const WRITES_FORBIDDEN = /(insert\s+into|update|delete\s+from|truncate)\s+(only\s+)?(public\.)?"?(clinics|seat_limit_events)\b/i;
        const bodyProblems = (src: string) => ({
          bareTable: BARE_TABLE.test(src),
          deleteOrTruncate: /\b(delete|truncate)\b/i.test(src),
          seatLimit: /seat_limit/i.test(src),
          writesClinics: WRITES_FORBIDDEN.test(src),
        });
        const clean = { bareTable: false, deleteOrTruncate: false, seatLimit: false, writesClinics: false };
        expect(
          Object.fromEntries(fns.map((f) => [f.proname as string, bodyProblems(String(f.prosrc))])),
          "function bodies",
        ).toEqual(Object.fromEntries(SIX_FUNCTIONS.map((n) => [n, clean])));
        expect(
          {
            "bare table after FROM": bodyProblems("SELECT 1 FROM subscriptions s").bareTable,
            "bare table after UPDATE": bodyProblems("UPDATE subscription_cards SET brand = 'x'").bareTable,
            "bare table after INTO": bodyProblems("INSERT INTO subscription_card_tokens VALUES (1)").bareTable,
            "bare table after JOIN": bodyProblems("SELECT 1 FROM public.plans p JOIN staff s ON true").bareTable,
            "qualified": bodyProblems("SELECT 1 FROM public.subscriptions s JOIN public.plans p ON true").bareTable,
            "DELETE": bodyProblems("DELETE FROM public.subscription_cards").deleteOrTruncate,
            "seat_limit": bodyProblems("SELECT seat_limit").seatLimit,
            "write to clinics": bodyProblems("UPDATE public.clinics SET name = 'x'").writesClinics,
            "write to seat_limit_events": bodyProblems("INSERT INTO public.seat_limit_events VALUES (1)").writesClinics,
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
          "write to clinics": true,
          "write to seat_limit_events": true,
        });

        // The grants on the three tables: SELECT on the cards only, and no
        // column grants.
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
        expect(matrix, "has_table_privilege for mada_app").toEqual({ [CHECKOUTS]: [], [CARDS]: ["SELECT"], [TOKENS]: [] });
        expect(
          await db.query(
            `SELECT c.relname, a.attname FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
             WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[]) AND a.attacl IS NOT NULL`,
            [tables],
          ),
          "no column grants on the three tables",
        ).toEqual([]);
        expect(
          await db.query(
            `SELECT c.relname, coalesce(r.rolname, a.grantee::text) AS grantee, a.privilege_type FROM pg_class c
               CROSS JOIN LATERAL aclexplode(c.relacl) a LEFT JOIN pg_roles r ON r.oid = a.grantee
             WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[]) AND a.grantee <> c.relowner ORDER BY 1, 2, 3`,
            [tables],
          ),
          "table ACLs: one grant, SELECT on the cards to mada_app, and nothing to PUBLIC",
        ).toEqual([{ relname: CARDS, grantee: "mada_app", privilege_type: "SELECT" }]);

        // Control: a card whose (payment_id, clinic_id) names another clinic's
        // checkout fails 23503 on the composite key; the same card in the
        // checkout's own clinic is stored.
        const s = await start(db, "c1", 3);
        const card = (clinic: string) =>
          `INSERT INTO subscription_cards(clinic_id, payment_id, brand, last4, exp_month, exp_year, saved_at) VALUES ('${clinic}', '${s.pay}', 'visa', '1111', 12, 2030, now())`;
        expect(
          saidWith(await pgError(() => runTx(db.ownerUrl, {}, [card("c2")]))),
          "control: a card in c2 naming c1's checkout",
        ).toBe("23503 subscription_cards_checkout_fkey");
        expect(saidWith(await pgError(() => runTx(db.ownerUrl, {}, [card("c1")]))), "control: the same card in c1").toBe("ok");
      }),
    ONE_SERVER_MS,
  );

  it(
    "T3: billing_period_end is midnight in Riyadh one calendar month on, with the day clamped, whatever the session time zone",
    () =>
      withCleanup(async (defer) => {
        // A template copy, no server. On main every call fails 42883.
        const db = await templateCopy(defer, "t3");
        const utc = (from: string, zone?: string) =>
          runTx(db.ownerUrl, {}, [
            { sql: `SELECT set_config('TimeZone', $1, true)`, params: [zone ?? "UTC"] },
            {
              sql: `SELECT to_char(public.billing_period_end($1::timestamptz) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS t`,
              params: [from],
            },
          ]).then((rows) => rows[0].t);
        const cases: Record<string, string> = {
          "2026-12-18T10:00:00Z": "2027-01-17T21:00:00Z",
          // Riyadh Jan 31 (23:59) goes to Feb 28, so midnight is Feb 27 21:00Z.
          "2027-01-31T20:59:00Z": "2027-02-27T21:00:00Z",
          // Riyadh Feb 1 goes to Mar 1, so midnight is Feb 28 21:00Z.
          "2027-01-31T21:00:00Z": "2027-02-28T21:00:00Z",
          // A leap year: Jan 30 to Feb 29.
          "2028-01-30T09:00:00Z": "2028-02-28T21:00:00Z",
          "2026-12-31T12:00:00Z": "2027-01-30T21:00:00Z",
        };
        const got: Record<string, unknown> = {};
        for (const from of Object.keys(cases)) got[from] = await utc(from);
        expect(got, "billing_period_end, session time zone UTC").toEqual(cases);

        // The answer doesn't depend on the session's time zone.
        const other: Record<string, unknown> = {};
        for (const from of Object.keys(cases)) other[from] = await utc(from, "Pacific/Auckland");
        expect(other, "billing_period_end, session time zone Pacific/Auckland").toEqual(cases);
        const west: Record<string, unknown> = {};
        for (const from of Object.keys(cases)) west[from] = await utc(from, "America/Los_Angeles");
        expect(west, "billing_period_end, session time zone America/Los_Angeles").toEqual(cases);
      }),
    ONE_SERVER_MS,
  );

  it(
    "T4: checkout_begin answers forbidden, not_allowed, invalid_plan, seats_out_of_range and ready, refuses a NULL or empty argument, and writes nothing",
    () =>
      withCleanup(async (defer) => {
        // Done-when "min and max seats" (min−1 and max+1 refused, min and max
        // accepted). A template copy, no server. On main every call fails
        // 42883.
        const db = await fixtureDb(defer, "t4");
        let before = await snapshot(db);
        /** Runs each case in turn and reports its answer and whether any table changed. */
        async function answers(cases: Record<string, () => Promise<unknown>>) {
          const out: Record<string, unknown> = {};
          const unchanged: Record<string, boolean> = {};
          for (const [name, run] of Object.entries(cases)) {
            out[name] = await run();
            const after = await snapshot(db);
            unchanged[name] = Object.keys(changedTables(before, after)).length === 0;
            before = after;
          }
          return { out, unchanged, allUnchanged: Object.fromEntries(Object.keys(cases).map((n) => [n, true])) };
        }
        await setStatus(db, "c1", "trialing");
        before = await snapshot(db);

        // forbidden: a therapist, a deactivated owner, another clinic's owner.
        const forbidden = await answers({
          therapist: () => begin(db, "c1", "th_c1", "clinic", 3),
          "deactivated owner": () => begin(db, "c1", "dead_c1", "clinic", 3),
          "another clinic's owner": () => begin(db, "c1", "own_c2", "clinic", 3),
          "an account that doesn't exist": () => begin(db, "c1", "nobody", "clinic", 3),
        });
        expect(forbidden.out, "forbidden").toEqual({
          therapist: { result: "forbidden" },
          "deactivated owner": { result: "forbidden" },
          "another clinic's owner": { result: "forbidden" },
          "an account that doesn't exist": { result: "forbidden" },
        });
        expect(forbidden.unchanged, "forbidden writes nothing").toEqual(forbidden.allUnchanged);

        // ready at min and at max, with the exact amount, version and description.
        const readyClinic = (seats: number) => ({
          result: "ready",
          plan_version: 2,
          amount_halalas: CLINIC_V2_PRICE * seats,
          description: DESC_PREFIX + CLINIC_NAME_AR,
        });
        const ready = await answers({
          "clinic at min": () => begin(db, "c1", "own_c1", "clinic", 2),
          "clinic at max": () => begin(db, "c1", "own_c1", "clinic", 10),
          "clinic in between": () => begin(db, "c1", "own_c1", "clinic", 7),
          "individual at 1": () => begin(db, "c1", "own_c1", "individual", 1),
        });
        expect(ready.out, "ready").toEqual({
          "clinic at min": readyClinic(2),
          "clinic at max": readyClinic(10),
          "clinic in between": readyClinic(7),
          "individual at 1": {
            result: "ready",
            plan_version: 1,
            amount_halalas: INDIVIDUAL_PRICE,
            description: DESC_PREFIX + INDIVIDUAL_NAME_AR,
          },
        });
        expect(ready.unchanged, "ready writes nothing").toEqual(ready.allUnchanged);

        // seats_out_of_range with min and max, for both plans.
        const range2 = (min: number, max: number) => ({ result: "seats_out_of_range", min, max });
        const outOfRange = await answers({
          "clinic at 0": () => begin(db, "c1", "own_c1", "clinic", 0),
          "clinic at min-1": () => begin(db, "c1", "own_c1", "clinic", 1),
          "clinic at max+1": () => begin(db, "c1", "own_c1", "clinic", 11),
          "individual at 0": () => begin(db, "c1", "own_c1", "individual", 0),
          "individual at max+1": () => begin(db, "c1", "own_c1", "individual", 2),
        });
        expect(outOfRange.out, "seats_out_of_range").toEqual({
          "clinic at 0": range2(2, 10),
          "clinic at min-1": range2(2, 10),
          "clinic at max+1": range2(2, 10),
          "individual at 0": range2(1, 1),
          "individual at max+1": range2(1, 1),
        });
        expect(outOfRange.unchanged, "seats_out_of_range writes nothing").toEqual(outOfRange.allUnchanged);

        // invalid_plan: an unknown code, a not-public plan.
        const invalid = await answers({
          nope: () => begin(db, "c1", "own_c1", "nope", 3),
          enterprise: () => begin(db, "c1", "own_c1", "enterprise", 3),
        });
        expect(invalid.out, "invalid_plan").toEqual({ nope: { result: "invalid_plan" }, enterprise: { result: "invalid_plan" } });
        expect(invalid.unchanged, "invalid_plan writes nothing").toEqual(invalid.allUnchanged);

        // not_allowed: active, past_due and cancelled. A refused status is
        // answered before the plan is looked at.
        const notAllowed: Record<string, unknown> = {};
        const notAllowedUnchanged: Record<string, boolean> = {};
        for (const status of ["active", "past_due", "cancelled"] as const) {
          await setStatus(db, "c1", status);
          before = await snapshot(db);
          notAllowed[status] = await begin(db, "c1", "own_c1", "clinic", 3);
          notAllowedUnchanged[`${status} writes nothing`] = Object.keys(changedTables(before, await snapshot(db))).length === 0;
        }
        expect(notAllowed, "not_allowed").toEqual({
          active: { result: "not_allowed" },
          past_due: { result: "not_allowed" },
          cancelled: { result: "not_allowed" },
        });
        expect(notAllowedUnchanged).toEqual({ "active writes nothing": true, "past_due writes nothing": true, "cancelled writes nothing": true });

        // Every allowed status gives ready (comped and read_only).
        await setStatus(db, "c2", "comped");
        await setStatus(db, "c3", "read_only");
        expect(
          {
            comped: (await begin(db, "c2", "own_c2", "clinic", 2)).result,
            read_only: (await begin(db, "c3", "own_c3", "clinic", 2)).result,
          },
          "comped and read_only may start",
        ).toEqual({ comped: "ready", read_only: "ready" });

        // The contract's first step: a NULL or empty argument is 22023.
        const nullArg = async (args: [string | null, string | null, string | null, number | null]) =>
          said(
            await pgError(() =>
              runTx(db.url, { clinic: "c2" }, [{ sql: `SELECT public.checkout_begin($1, $2, $3, $4) AS r`, params: args }]),
            ),
          );
        expect(
          {
            "NULL clinic": await nullArg([null, "own_c2", "clinic", 2]),
            "NULL actor": await nullArg(["c2", null, "clinic", 2]),
            "NULL plan": await nullArg(["c2", "own_c2", null, 2]),
            "NULL seats": await nullArg(["c2", "own_c2", "clinic", null]),
            "empty clinic": await nullArg(["", "own_c2", "clinic", 2]),
            "empty actor": await nullArg(["c2", "", "clinic", 2]),
            "empty plan": await nullArg(["c2", "own_c2", "", 2]),
          },
          "22023 for a NULL or empty argument",
        ).toEqual({
          "NULL clinic": "22023",
          "NULL actor": "22023",
          "NULL plan": "22023",
          "NULL seats": "22023",
          "empty clinic": "22023",
          "empty actor": "22023",
          "empty plan": "22023",
        });

        // An active but not public version is invalid: with the clinic
        // plan's version 2 made private, no clinic version is both.
        await db.query(`UPDATE plans SET public = false WHERE code = 'clinic' AND version = 2`);
        expect(await begin(db, "c2", "own_c2", "clinic", 3), "an active non-public version").toEqual({ result: "invalid_plan" });
        await db.query(`UPDATE plans SET public = true WHERE code = 'clinic' AND version = 2`);
        expect((await begin(db, "c2", "own_c2", "clinic", 3)).result, "control: public again").toBe("ready");

        // A retired version is never offered: retire v2 with v1 (retired,
        // public) the only one left.
        await db.query(`UPDATE plans SET active = false WHERE code = 'clinic' AND version = 2`);
        expect(await begin(db, "c2", "own_c2", "clinic", 3), "a code whose versions are all retired").toEqual({ result: "invalid_plan" });

        // `legacy`: a retired-only code, on its own database. plans_code_check
        // lists the three tiers, so it is dropped there, as admin.
        const legacy = await fixtureDb(defer, "t4l");
        await legacy.query(`ALTER TABLE plans DROP CONSTRAINT plans_code_check`);
        await insertPlan(legacy, {
          code: "legacy",
          version: 1,
          nameAr: "قديمة",
          price: 10000,
          min: 1,
          max: 5,
          allowance: null,
          features: [],
          active: false,
          isPublic: true,
        });
        const legacyBefore = await snapshot(legacy);
        expect(await begin(legacy, "c1", "own_c1", "legacy", 2), "legacy (retired, no other version)").toEqual({ result: "invalid_plan" });
        expect(Object.keys(changedTables(legacyBefore, await snapshot(legacy))), "legacy writes nothing").toEqual([]);
        expect((await begin(legacy, "c1", "own_c1", "clinic", 2)).result, "control: the same database offers the clinic plan").toBe("ready");
      }),
    ONE_SERVER_MS,
  );

  it(
    "T5: begin and record in one transaction, from trialing, comped and read_only, issue exactly one open invoice with its line, one pending card attempt and one checkout, and change nothing else; record alone refuses and writes nothing",
    () =>
      withCleanup(async (defer) => {
        // Done-when "start a checkout". A template copy, no server. On main
        // the first call fails 42883.
        const db = await fixtureDb(defer, "t5");
        await setStatus(db, "c1", "trialing");
        await setStatus(db, "c2", "comped");
        await setStatus(db, "c3", "read_only");
        const cases: [string, string, number][] = [
          ["trialing", "c1", 3],
          ["comped", "c2", 5],
          ["read_only", "c3", 4],
        ];
        for (const [status, clinic, seats] of cases) {
          const before = await snapshot(db);
          const s = await start(db, clinic, seats);
          const changes = changedTables(before, await snapshot(db));
          expect(changedNames(changes), `${status}: only the five new rows' tables changed`).toEqual([
            CHECKOUTS,
            "subscription_invoice_attempts",
            "subscription_invoice_lines",
            "subscription_invoices",
          ]);
          for (const t of Object.keys(changes)) expect(changes[t].removed, `${status}: ${t} lost no row`).toEqual([]);

          const invoices = await db.query(
            `SELECT i.number, i.status, i.subtotal_halalas, i.total_halalas, i.vat_rate_basis_points, i.vat_halalas, i.paid_at IS NULL AS unpaid,
                    i.voided_at IS NULL AS not_void, (i.period_start = $2::timestamptz) AS start_is_now,
                    (i.period_end = public.billing_period_end(i.period_start)) AS end_is_month
             FROM subscription_invoices i WHERE i.clinic_id = $1 ORDER BY i.number`,
            [clinic, s.now],
          );
          expect(invoices, `${status}: one open invoice, one month from now`).toEqual([
            {
              number: s.invoice,
              status: "open",
              subtotal_halalas: CLINIC_V2_PRICE * seats,
              total_halalas: CLINIC_V2_PRICE * seats,
              vat_rate_basis_points: 0,
              vat_halalas: 0,
              unpaid: true,
              not_void: true,
              start_is_now: true,
              end_is_month: true,
            },
          ]);
          expect(
            await db.query(
              `SELECT invoice_number, line_no, kind, description, quantity, unit_price_halalas, amount_halalas
               FROM subscription_invoice_lines WHERE clinic_id = $1`,
              [clinic],
            ),
            `${status}: one seats line`,
          ).toEqual([
            {
              invoice_number: s.invoice,
              line_no: 1,
              kind: "seats",
              description: DESC_PREFIX + CLINIC_NAME_AR,
              quantity: seats,
              unit_price_halalas: CLINIC_V2_PRICE,
              amount_halalas: CLINIC_V2_PRICE * seats,
            },
          ]);
          expect(
            await db.query(
              `SELECT invoice_number, method, reference, amount_halalas, status, failure_code, finished_at IS NULL AS open_ended,
                      (started_at = $2::timestamptz) AS started_now
               FROM subscription_invoice_attempts WHERE clinic_id = $1`,
              [clinic, s.now],
            ),
            `${status}: one pending card attempt`,
          ).toEqual([
            {
              invoice_number: s.invoice,
              method: "card",
              reference: s.pay,
              amount_halalas: CLINIC_V2_PRICE * seats,
              status: "pending",
              failure_code: null,
              open_ended: true,
              started_now: true,
            },
          ]);
          expect(
            await db.query(
              `SELECT payment_id, invoice_number, plan_code, plan_version, seats, started_by, redirect_url, (created_at = $2::timestamptz) AS created_now
               FROM subscription_checkouts WHERE clinic_id = $1`,
              [clinic, s.now],
            ),
            `${status}: one checkout`,
          ).toEqual([
            {
              payment_id: s.pay,
              invoice_number: s.invoice,
              plan_code: "clinic",
              plan_version: 2,
              seats,
              started_by: ownerOf(clinic),
              redirect_url: s.url,
              created_now: true,
            },
          ]);
        }

        // Called alone, record refuses and writes nothing.
        await setStatus(db, "c3", "trialing");
        const refused: Record<string, unknown> = {};
        const unchanged: Record<string, boolean> = {};
        const alone = async (name: string, run: () => Promise<unknown>) => {
          const before = await snapshot(db);
          refused[name] = await run();
          unchanged[name] = Object.keys(changedTables(before, await snapshot(db))).length === 0;
        };
        const base = { clinic: "c3", actor: "own_c3", plan: "clinic", version: 2, seats: 3, pay: newPayment() };
        await alone("forbidden: a therapist", () => record(db, { ...base, clinic: "c1", actor: "th_c1" }));
        await alone("forbidden: another clinic's owner", () => record(db, { ...base, actor: "own_c2", pay: newPayment() }));
        await alone("seats_out_of_range", () => record(db, { ...base, seats: 11, pay: newPayment() }));
        await alone("plan_changed", () => record(db, { ...base, version: 1, pay: newPayment() }));
        await alone("invalid_plan", () => record(db, { ...base, plan: "enterprise", version: 1, pay: newPayment() }));
        await setStatus(db, "c3", "cancelled");
        await alone("not_allowed", () => record(db, { ...base, pay: newPayment() }));
        await setStatus(db, "c3", "trialing");
        await alone("a redirect that isn't http(s)", () =>
          pgError(() => record(db, { ...base, pay: newPayment(), url: "ftp://pay.example.test/x" })).then(said),
        );
        await alone("an empty payment id", () => pgError(() => record(db, { ...base, pay: "" })).then(said));
        expect(refused, "record alone").toEqual({
          "forbidden: a therapist": { result: "forbidden" },
          "forbidden: another clinic's owner": { result: "forbidden" },
          seats_out_of_range: { result: "seats_out_of_range", min: 2, max: 10 },
          plan_changed: { result: "plan_changed" },
          invalid_plan: { result: "invalid_plan" },
          not_allowed: { result: "not_allowed" },
          "a redirect that isn't http(s)": "22023",
          "an empty payment id": "22023",
        });
        expect(unchanged, "record alone writes nothing").toEqual(Object.fromEntries(Object.keys(refused).map((n) => [n, true])));
      }),
    ONE_SERVER_MS,
  );

  it(
    "T6: a second begin for the same choice waits for the first and then reuses its hosted payment; another choice supersedes it; an aged or failed checkout is not reused",
    () =>
      withCleanup(async (defer) => {
        // Done-when "once" (one hosted payment for a double click). A
        // template copy, no server. On main the first call fails 42883.
        const db = await fixtureDb(defer, "t6");
        await setStatus(db, "c1", "trialing");
        const p1 = newPayment();
        const choice = (seats: number) => ["c1", "own_c1", "clinic", seats];

        // A holds begin's lock inside its transaction; B's begin for the same
        // choice waits on it.
        const a = await clientOn(db.url, defer);
        const b = await clientOn(db.url, defer);
        await a.query("BEGIN");
        await a.query(`SELECT set_config('app.clinic_id', 'c1', true)`);
        expect(
          (await a.query(`SELECT public.checkout_begin($1, $2, $3, $4) AS r`, choice(3))).rows[0].r.result,
          "A: begin is ready",
        ).toBe("ready");
        await b.query("BEGIN");
        await b.query(`SELECT set_config('app.clinic_id', 'c1', true)`);
        const pidB = await backendPid(b);
        const pendingB = startOn(b, `SELECT public.checkout_begin($1, $2, $3, $4) AS r`, choice(3));
        expect(await lockWait(db, pidB), "B waits on A's lock").toMatchObject({ wait_event_type: "Lock" });
        const recorded = (
          await a.query(`SELECT public.checkout_record($1, $2, $3, $4, $5, $6, $7) AS r`, ["c1", "own_c1", "clinic", 2, 3, p1, urlOf(p1)])
        ).rows[0].r;
        expect(recorded.result, "A: record").toBe("recorded");
        await a.query("COMMIT");
        const answerB = await pendingB;
        await b.query("COMMIT");
        expect("rows" in answerB ? answerB.rows[0].r : answerB, "B after A commits").toEqual({
          result: "existing",
          payment_id: p1,
          redirect_url: urlOf(p1),
        });
        expect(
          Number((await db.query(`SELECT count(*)::int AS n FROM subscription_checkouts`))[0].n),
          "still one checkout",
        ).toBe(1);

        // A different seat count gets ready, and its record voids A's invoice
        // and leaves A's attempt pending.
        expect(await begin(db, "c1", "own_c1", "clinic", 4), "another seat count").toMatchObject({ result: "ready" });
        const second = await start(db, "c1", 4);
        expect(await invoiceOf(db, Number(recorded.invoice_number)), "A's invoice is void").toMatchObject({
          status: "void",
          void_reason: "superseded by a new checkout",
          has_voided_at: true,
          has_paid_at: false,
        });
        expect(await attemptOf(db, p1), "A's attempt stays pending").toMatchObject({ status: "pending", finished: false });
        expect(await invoiceOf(db, second.invoice), "the new invoice is open").toMatchObject({ status: "open" });
        expect(
          (await db.query(`SELECT count(*)::int AS n FROM subscription_invoices WHERE clinic_id = 'c1' AND status = 'open'`))[0].n,
          "one open checkout invoice",
        ).toBe(1);

        // Aging: 14 minutes is still inside the window, 16 is outside. The
        // edit is by admin with the immutability trigger disabled.
        const age = (pay: string, minutes: number) =>
          runTx(db.ownerUrl, {}, [
            `ALTER TABLE subscription_checkouts DISABLE TRIGGER subscription_checkouts_no_change`,
            { sql: `UPDATE subscription_checkouts SET created_at = now() - make_interval(mins => $2) WHERE payment_id = $1`, params: [pay, minutes] },
            `ALTER TABLE subscription_checkouts ENABLE TRIGGER subscription_checkouts_no_change`,
          ]);
        await age(second.pay, 14);
        expect(await begin(db, "c1", "own_c1", "clinic", 4), "aged 14 minutes").toEqual({
          result: "existing",
          payment_id: second.pay,
          redirect_url: second.url,
        });
        await age(second.pay, 16);
        expect(await begin(db, "c1", "own_c1", "clinic", 4), "aged 16 minutes").toMatchObject({ result: "ready" });

        // A checkout whose attempt failed is not reused.
        const third = await start(db, "c1", 4);
        expect(await begin(db, "c1", "own_c1", "clinic", 4), "control: the new one is reused").toMatchObject({
          result: "existing",
          payment_id: third.pay,
        });
        expect(await declined(db, third.pay, "card_declined"), "the attempt fails").toBe("declined");
        expect(await begin(db, "c1", "own_c1", "clinic", 4), "a failed attempt").toMatchObject({ result: "ready" });
      }),
    ONE_SERVER_MS,
  );

  it(
    "T7: checkout_paid from trialing, comped and read_only activates the subscription, pays the invoice, saves the card and token and moves the seat limit in one call; a bad card number rolls everything back",
    () =>
      withCleanup(async (defer) => {
        // Done-when "one change". A template copy, no server. On main the
        // first call fails 42883.
        const db = await fixtureDb(defer, "t7");
        await setStatus(db, "c1", "trialing");
        await setStatus(db, "c2", "comped");
        await setStatus(db, "c3", "read_only");
        // c1 (limit 5) and c3 (limit 3) change the seat limit (to 3 and to 4);
        // c2's limit of 3 stays.
        const cases: [string, string, number][] = [
          ["trialing", "c1", 3],
          ["comped", "c2", 3],
          ["read_only", "c3", 4],
        ];
        const limits: Record<string, number> = { c1: 5, c2: 3, c3: 3 };
        for (const [status, clinic, seats] of cases) {
          expect(
            Number((await db.query(`SELECT seat_limit FROM clinics WHERE id = $1`, [clinic]))[0].seat_limit),
            `${status}: setup: the seat limit before`,
          ).toBe(limits[clinic]);
          const s = await start(db, clinic, seats);
          const card: CardFields = { token: newToken(), brand: "visa", last4: "4242", month: 7, year: 2031 };

          // Negative: a bad last4 fails the card CHECK, and nothing changed.
          const beforeBad = await snapshot(db);
          const bad = await pgError(() => paid(db, s.pay, s.amount, { ...card, last4: "12a4" }));
          expect(saidWith(bad), `${status}: last4 12a4`).toBe("23514 subscription_cards_last4_check");
          expect(changedTables(beforeBad, await snapshot(db)), `${status}: every table as it was`).toEqual({});
          expect(await attemptOf(db, s.pay), `${status}: the attempt is still pending`).toMatchObject({ status: "pending", finished: false });

          // The good call.
          const before = await snapshot(db);
          expect(await paid(db, s.pay, s.amount, card), `${status}: checkout_paid`).toBe("activated");
          const after = await snapshot(db);
          const changes = changedTables(before, after);
          const moved = seats !== limits[clinic];
          expect(changedNames(changes), `${status}: the tables that changed`).toEqual(
            [
              ...(moved ? ["clinics", "seat_limit_events"] : []),
              TOKENS,
              CARDS,
              "subscription_events",
              "subscription_invoice_attempts",
              "subscription_invoices",
              "subscriptions",
            ].sort(),
          );
          expect(changes.subscription_events.added.length, `${status}: exactly one new subscription event`).toBe(1);
          expect(changes.subscription_events.removed, `${status}: no event lost`).toEqual([]);
          expect(
            (await db.query(`SELECT cause, new_values->>'status' AS status, old_values->>'status' AS was FROM subscription_events WHERE clinic_id = $1 ORDER BY id DESC LIMIT 1`, [clinic]))[0],
            `${status}: the event`,
          ).toEqual({ cause: "payment", status: "active", was: status });
          expect(await attemptOf(db, s.pay), `${status}: attempt`).toMatchObject({ status: "succeeded", finished: true, in_order: true });
          expect(await invoiceOf(db, s.invoice), `${status}: invoice`).toMatchObject({ status: "paid", has_paid_at: true, has_voided_at: false });
          expect(
            (
              await db.query(
                `SELECT s.status, s.plan_code, s.plan_version, s.seats, s.price_per_seat_override_halalas AS override, s.reason,
                        (s.current_period_start = i.period_start) AS start_is_period, (s.current_period_end = i.period_end) AS end_is_period,
                        c.seat_limit
                 FROM subscriptions s JOIN clinics c ON c.id = s.clinic_id JOIN subscription_invoices i ON i.number = $2
                 WHERE s.clinic_id = $1`,
                [clinic, s.invoice],
              )
            )[0],
            `${status}: subscription`,
          ).toEqual({
            status: "active",
            plan_code: "clinic",
            plan_version: 2,
            seats,
            override: null,
            reason: null,
            start_is_period: true,
            end_is_period: true,
            seat_limit: seats,
          });
          const limitEvents = await db.query(`SELECT source, old_limit, new_limit FROM seat_limit_events WHERE clinic_id = $1 ORDER BY id DESC LIMIT 1`, [clinic]);
          if (moved) {
            expect(changes.seat_limit_events.added.length, `${status}: one seat_limit event`).toBe(1);
            expect(limitEvents[0], `${status}: the seat_limit event`).toEqual({ source: "payment", old_limit: limits[clinic], new_limit: seats });
          } else {
            expect(changes.seat_limit_events, `${status}: seats unchanged, no seat_limit event`).toBeUndefined();
          }
          expect(
            await db.query(`SELECT clinic_id, payment_id, brand, last4, exp_month, exp_year, saved_at IS NOT NULL AS saved FROM subscription_cards WHERE clinic_id = $1`, [clinic]),
            `${status}: the card`,
          ).toEqual([{ clinic_id: clinic, payment_id: s.pay, brand: "visa", last4: "4242", exp_month: 7, exp_year: 2031, saved: true }]);
          expect(
            await db.query(`SELECT clinic_id, token, saved_at IS NOT NULL AS saved FROM subscription_card_tokens WHERE clinic_id = $1`, [clinic]),
            `${status}: the token`,
          ).toEqual([{ clinic_id: clinic, token: card.token, saved: true }]);
        }
      }),
    ONE_SERVER_MS,
  );

  it(
    "T8: a repeat is a no-op, two concurrent calls activate once, a wrong amount or unknown id changes nothing, a declined payment conflicts, and the plan row is locked before the attempt",
    () =>
      withCleanup(async (defer) => {
        // Done-when "once". A template copy, no server. On main the first
        // call fails 42883.
        const db = await fixtureDb(defer, "t8");
        const reset = () => setStatus(db, "c1", "trialing");
        await reset();

        // (1) A second call is already_activated and changes nothing.
        const one = await start(db, "c1", 3);
        const card = { token: newToken() };
        expect(await paid(db, one.pay, one.amount, card), "(1) first call").toBe("activated");
        const beforeRepeat = await snapshot(db);
        expect(await paid(db, one.pay, one.amount, card), "(1) second call").toBe("already_activated");
        expect(await paid(db, one.pay, one.amount, { token: newToken(), brand: "mastercard", last4: "9999" }), "(1) third call, other card").toBe(
          "already_activated",
        );
        expect(changedTables(beforeRepeat, await snapshot(db)), "(1) nothing changes").toEqual({});

        // (2) Two concurrent calls: the second waits for the first, then
        // reports already_activated; one payment event in all.
        await reset();
        const two = await start(db, "c1", 3);
        const eventsBefore = Number((await db.query(`SELECT count(*)::int AS n FROM subscription_events WHERE clinic_id = 'c1' AND cause = 'payment'`))[0].n);
        const first = await clientOn(db.url, defer);
        const second = await clientOn(db.url, defer);
        await first.query("BEGIN");
        const args = paidArgs(two.pay, two.amount);
        expect((await first.query(PAID_SQL, args)).rows[0].r, "(2) first connection").toBe("activated");
        const pidSecond = await backendPid(second);
        const pendingSecond = startOn(second, PAID_SQL, args);
        expect(await lockWait(db, pidSecond), "(2) the second waits").toMatchObject({ wait_event_type: "Lock" });
        await first.query("COMMIT");
        const secondAnswer = await pendingSecond;
        expect("rows" in secondAnswer ? secondAnswer.rows[0].r : secondAnswer, "(2) second connection").toBe("already_activated");
        expect(
          Number((await db.query(`SELECT count(*)::int AS n FROM subscription_events WHERE clinic_id = 'c1' AND cause = 'payment'`))[0].n) - eventsBefore,
          "(2) one payment event",
        ).toBe(1);

        // (3) A wrong amount, an unknown id, and a payment declined first.
        await reset();
        const three = await start(db, "c1", 3);
        let before = await snapshot(db);
        expect(await paid(db, three.pay, three.amount + 1), "(3) amount + 1").toBe("amount_mismatch");
        expect(await paid(db, three.pay, three.amount - 1), "(3) amount - 1").toBe("amount_mismatch");
        expect(await paid(db, "pay_unknown_id", three.amount), "(3) unknown id").toBe("unknown_payment");
        expect(changedTables(before, await snapshot(db)), "(3) nothing changes").toEqual({});
        expect(await declined(db, three.pay, "card_declined"), "(3) declined").toBe("declined");
        before = await snapshot(db);
        expect(await paid(db, three.pay, three.amount), "(3) paid after declined").toBe("conflict");
        expect(changedTables(before, await snapshot(db)), "(3) conflict changes nothing").toEqual({});
        for (const empty of [null, ""]) {
          expect(
            said(await pgError(() => paid(db, empty, three.amount))),
            `(3) payment id ${JSON.stringify(empty)}`,
          ).toBe("22023");
        }
        expect(said(await pgError(() => paid(db, three.pay, three.amount, { token: "" }))), "(3) empty token").toBe("22023");

        // (4) Lock order. Connection B holds the checkout's plan row FOR
        // UPDATE. A calls checkout_paid and waits on it, having locked the
        // subscription row but not the attempt: connection C locks the
        // attempt with NOWAIT and succeeds. With the attempt locked before
        // the plan row, C fails 55P03. No connection waits while holding a
        // lock the others need, so this can't deadlock.
        await reset();
        const four = await start(db, "c1", 3);
        const holder = await clientOn(db.ownerUrl, defer);
        const caller = await clientOn(db.url, defer);
        const prober = await clientOn(db.ownerUrl, defer);
        await holder.query("BEGIN");
        await holder.query(`SELECT 1 FROM plans WHERE code = 'clinic' AND version = 2 FOR UPDATE`);
        const pidCaller = await backendPid(caller);
        const pendingCaller = startOn(caller, PAID_SQL, paidArgs(four.pay, four.amount));
        expect(await lockWait(db, pidCaller), "(4) A waits for the plan row").toMatchObject({ wait_event_type: "Lock" });
        await prober.query("BEGIN");
        const probe = await pgError(() =>
          prober.query(`SELECT 1 FROM subscription_invoice_attempts WHERE method = 'card' AND reference = $1 FOR UPDATE NOWAIT`, [four.pay]),
        );
        expect(saidWith(probe), "(4) C locks the attempt while A waits").toBe("ok");
        await prober.query("COMMIT");
        await holder.query("COMMIT");
        const callerAnswer = await pendingCaller;
        expect("rows" in callerAnswer ? callerAnswer.rows[0].r : callerAnswer, "(4) A returns").toBe("activated");
      }),
    ONE_SERVER_MS,
  );

  it(
    "T9: a payment on a superseded invoice, on a subscription the founder set active in between, or on a plan retired in between records the attempt and nothing else; a repeat is already_not_applied",
    () =>
      withCleanup(async (defer) => {
        // Done-when "decline or abandon changes no row but the attempt"
        // (D8). A template copy, no server. On main the first call fails
        // 42883.
        const db = await fixtureDb(defer, "t9");
        await setStatus(db, "c1", "trialing");
        await setStatus(db, "c3", "trialing");

        const onlyTheAttempt = async (label: string, pay: string, before: Snap) => {
          const changes = changedTables(before, await snapshot(db));
          expect(changedNames(changes), `${label}: only the attempts changed`).toEqual(["subscription_invoice_attempts"]);
          expect(
            { added: changes.subscription_invoice_attempts.added.length, removed: changes.subscription_invoice_attempts.removed.length },
            `${label}: one attempt row replaced`,
          ).toEqual({ added: 1, removed: 1 });
          expect(await attemptOf(db, pay), `${label}: the attempt`).toMatchObject({ status: "succeeded", finished: true, in_order: true });
        };
        const repeat = async (label: string, pay: string, amount: number) => {
          const before = await snapshot(db);
          expect(await paid(db, pay, amount), `${label}: a repeat`).toBe("already_not_applied");
          expect(changedTables(before, await snapshot(db)), `${label}: the repeat changes nothing`).toEqual({});
        };

        // (a) A superseded invoice: start A, start B (A's invoice goes void), pay A.
        const a = await start(db, "c1", 3);
        const b = await start(db, "c1", 4);
        expect(await invoiceOf(db, a.invoice), "(a) setup: A's invoice is void").toMatchObject({ status: "void" });
        let before = await snapshot(db);
        expect(await paid(db, a.pay, a.amount), "(a) pay the superseded payment").toBe("not_applied");
        await onlyTheAttempt("(a)", a.pay, before);
        expect(await invoiceOf(db, a.invoice), "(a) the invoice stays void").toMatchObject({ status: "void" });
        await repeat("(a)", a.pay, a.amount);
        expect(await attemptOf(db, b.pay), "(a) B's attempt is untouched").toMatchObject({ status: "pending" });

        // (b) The founder sets the subscription active in between.
        const c = await start(db, "c2", 3);
        await setStatus(db, "c2", "active");
        before = await snapshot(db);
        expect(await paid(db, c.pay, c.amount), "(b) pay after the founder's edit").toBe("not_applied");
        await onlyTheAttempt("(b)", c.pay, before);
        expect(await invoiceOf(db, c.invoice), "(b) the invoice stays open").toMatchObject({ status: "open" });
        await repeat("(b)", c.pay, c.amount);

        // (c) The plan version is retired in between.
        const d = await start(db, "c3", 3);
        await db.query(`UPDATE plans SET active = false WHERE code = 'clinic' AND version = 2`);
        before = await snapshot(db);
        expect(await paid(db, d.pay, d.amount), "(c) pay after the plan is retired").toBe("not_applied");
        await onlyTheAttempt("(c)", d.pay, before);
        expect(await invoiceOf(db, d.invoice), "(c) the invoice stays open").toMatchObject({ status: "open" });
        await repeat("(c)", d.pay, d.amount);
        expect(
          await db.query(`SELECT clinic_id FROM subscription_cards ORDER BY 1`),
          "no card is saved by any not-applied payment",
        ).toEqual([]);
      }),
    ONE_SERVER_MS,
  );

  it(
    "T10: checkout_declined fails exactly the attempt, once; after a paid payment it says conflict_paid, after a not-applied one conflict, and an unknown id unknown_payment",
    () =>
      withCleanup(async (defer) => {
        // Done-when "decline or abandon changes no row but the attempt". A
        // template copy, no server. On main the first call fails 42883.
        const db = await fixtureDb(defer, "t10");
        await setStatus(db, "c1", "trialing");
        await setStatus(db, "c3", "trialing");

        // (a) A pending payment: the diff is exactly the attempt row.
        const a = await start(db, "c1", 3);
        let before = await snapshot(db);
        expect(await declined(db, a.pay, "card_declined"), "(a) declined").toBe("declined");
        const changes = changedTables(before, await snapshot(db));
        expect(changedNames(changes), "(a) only the attempts changed").toEqual(["subscription_invoice_attempts"]);
        expect(
          { added: changes.subscription_invoice_attempts.added.length, removed: changes.subscription_invoice_attempts.removed.length },
          "(a) one row replaced",
        ).toEqual({ added: 1, removed: 1 });
        expect(await attemptOf(db, a.pay), "(a) the attempt").toMatchObject({ status: "failed", failure_code: "card_declined", finished: true, in_order: true });
        expect(await invoiceOf(db, a.invoice), "(a) the invoice is still open").toMatchObject({ status: "open" });
        before = await snapshot(db);
        expect(await declined(db, a.pay, "other_code"), "(a) a repeat").toBe("already");
        expect(changedTables(before, await snapshot(db)), "(a) the repeat changes nothing").toEqual({});
        expect(await attemptOf(db, a.pay), "(a) the first code is kept").toMatchObject({ failure_code: "card_declined" });

        // (a2) A blank or NULL code is recorded as `declined`.
        const blank = await start(db, "c1", 3);
        expect(await declined(db, blank.pay, "   "), "(a2) blank code").toBe("declined");
        expect(await attemptOf(db, blank.pay), "(a2) blank code is `declined`").toMatchObject({ status: "failed", failure_code: "declined" });
        const nil = await start(db, "c1", 3);
        expect(await declined(db, nil.pay, null), "(a2) NULL code").toBe("declined");
        expect(await attemptOf(db, nil.pay), "(a2) NULL code is `declined`").toMatchObject({ status: "failed", failure_code: "declined" });

        // (b) After a paid payment: conflict_paid, nothing changes.
        const b = await start(db, "c2", 3);
        expect(await paid(db, b.pay, b.amount), "(b) setup: paid").toBe("activated");
        before = await snapshot(db);
        expect(await declined(db, b.pay, "card_declined"), "(b) declined after paid").toBe("conflict_paid");
        expect(changedTables(before, await snapshot(db)), "(b) nothing changes").toEqual({});

        // (c) After a not-applied payment: the invoice void, then the invoice open.
        const c1 = await start(db, "c3", 3);
        await start(db, "c3", 4);
        expect(await paid(db, c1.pay, c1.amount), "(c) setup: a superseded payment").toBe("not_applied");
        expect(await invoiceOf(db, c1.invoice), "(c) setup: its invoice is void").toMatchObject({ status: "void" });
        before = await snapshot(db);
        expect(await declined(db, c1.pay, "card_declined"), "(c) declined after a not-applied payment (void invoice)").toBe("conflict");
        expect(changedTables(before, await snapshot(db)), "(c) nothing changes (void)").toEqual({});

        await setStatus(db, "c1", "trialing");
        const d = await start(db, "c1", 3);
        await setStatus(db, "c1", "active");
        expect(await paid(db, d.pay, d.amount), "(c) setup: the founder set it active in between").toBe("not_applied");
        expect(await invoiceOf(db, d.invoice), "(c) setup: its invoice is open").toMatchObject({ status: "open" });
        before = await snapshot(db);
        expect(await declined(db, d.pay, "card_declined"), "(c) declined after a not-applied payment (open invoice)").toBe("conflict");
        expect(changedTables(before, await snapshot(db)), "(c) nothing changes (open)").toEqual({});

        // (d) Unknown, and a NULL or empty id.
        before = await snapshot(db);
        expect(await declined(db, "pay_unknown_id", "card_declined"), "(d) unknown id").toBe("unknown_payment");
        expect(changedTables(before, await snapshot(db)), "(d) nothing changes").toEqual({});
        expect(
          {
            "empty id": said(await pgError(() => declined(db, "", "card_declined"))),
            "NULL id": said(await pgError(() => runTx(db.url, {}, [{ sql: `SELECT public.checkout_declined($1, $2) AS r`, params: [null, "x"] }]))),
          },
          "(d) 22023 for a NULL or empty id",
        ).toEqual({ "empty id": "22023", "NULL id": "22023" });
      }),
    ONE_SERVER_MS,
  );

  it(
    "T11: mada_app can read only its own clinic's card row and nothing else on the three tables, and can write none of them; with the cards policy open it would see c2's",
    () =>
      withCleanup(async (defer) => {
        // Done-when "the token is unreadable by mada_app" (D9). A template
        // copy, no server. On main the first call fails 42883.
        const db = await fixtureDb(defer, "t11");
        await setStatus(db, "c1", "trialing");
        const p1 = await start(db, "c1", 3);
        const p2 = await start(db, "c2", 4);
        expect(await paid(db, p1.pay, p1.amount, { brand: "visa", last4: "1111" }), "setup: c1 pays").toBe("activated");
        expect(await paid(db, p2.pay, p2.amount, { brand: "mastercard", last4: "2222" }), "setup: c2 pays").toBe("activated");

        const asC1 = (sql: string) => asApp(db, { clinic: "c1" }, [sql]);
        const code = async (sql: string) => {
          const out = await asC1(sql);
          return "code" in out ? out.code : "ok";
        };
        expect(
          {
            "SELECT checkouts": await code(`SELECT payment_id FROM subscription_checkouts`),
            "SELECT tokens": await code(`SELECT token FROM subscription_card_tokens`),
            "SELECT * checkouts": await code(`SELECT * FROM subscription_checkouts`),
            "SELECT * tokens": await code(`SELECT * FROM subscription_card_tokens`),
            "INSERT checkouts": await code(
              `INSERT INTO subscription_checkouts(payment_id, clinic_id, invoice_number, plan_code, plan_version, seats, started_by, redirect_url, created_at)
               VALUES ('pay_x', 'c1', 1, 'clinic', 2, 3, 'own_c1', 'https://x.test', now())`,
            ),
            "UPDATE checkouts": await code(`UPDATE subscription_checkouts SET seats = 4`),
            "DELETE checkouts": await code(`DELETE FROM subscription_checkouts`),
            "INSERT cards": await code(
              `INSERT INTO subscription_cards(clinic_id, payment_id, brand, last4, exp_month, exp_year, saved_at) VALUES ('c1', 'pay_x', 'visa', '1111', 1, 2030, now())`,
            ),
            "UPDATE cards": await code(`UPDATE subscription_cards SET brand = 'x'`),
            "DELETE cards": await code(`DELETE FROM subscription_cards`),
            "INSERT tokens": await code(`INSERT INTO subscription_card_tokens(clinic_id, token, saved_at) VALUES ('c1', 'tok', now())`),
            "UPDATE tokens": await code(`UPDATE subscription_card_tokens SET token = 'x'`),
            "DELETE tokens": await code(`DELETE FROM subscription_card_tokens`),
          },
          "mada_app in c1",
        ).toEqual({
          "SELECT checkouts": "42501",
          "SELECT tokens": "42501",
          "SELECT * checkouts": "42501",
          "SELECT * tokens": "42501",
          "INSERT checkouts": "42501",
          "UPDATE checkouts": "42501",
          "DELETE checkouts": "42501",
          "INSERT cards": "42501",
          "UPDATE cards": "42501",
          "DELETE cards": "42501",
          "INSERT tokens": "42501",
          "UPDATE tokens": "42501",
          "DELETE tokens": "42501",
        });

        // The cards: c1's row only; c2's by name or by number is hidden; no
        // context shows nothing.
        const cardsSql = `SELECT clinic_id, payment_id, brand, last4, exp_month, exp_year FROM subscription_cards ORDER BY 1`;
        expect(await asApp(db, { clinic: "c1" }, [cardsSql]), "c1 sees its own card").toEqual({
          rows: [{ clinic_id: "c1", payment_id: p1.pay, brand: "visa", last4: "1111", exp_month: 12, exp_year: 2030 }],
        });
        expect(
          await asApp(db, { clinic: "c1" }, [`SELECT clinic_id FROM subscription_cards WHERE clinic_id = 'c2'`]),
          "c1 asking for c2's card",
        ).toEqual({ rows: [] });
        expect(await asApp(db, {}, [cardsSql]), "no clinic context").toEqual({ rows: [] });
        expect(await asApp(db, { clinic: "c2" }, [cardsSql]), "c2 sees its own card").toEqual({
          rows: [{ clinic_id: "c2", payment_id: p2.pay, brand: "mastercard", last4: "2222", exp_month: 12, exp_year: 2030 }],
        });

        // Control: with the cards policy replaced by USING (true), c1 sees c2's row too.
        await db.query(`DROP POLICY clinic_isolation ON subscription_cards`);
        await db.query(`CREATE POLICY clinic_isolation ON subscription_cards FOR ALL USING (true) WITH CHECK (true)`);
        expect(
          await asApp(db, { clinic: "c1" }, [`SELECT clinic_id FROM subscription_cards ORDER BY 1`]),
          "control: policy USING (true), c1 context",
        ).toEqual({ rows: [{ clinic_id: "c1" }, { clinic_id: "c2" }] });
      }),
    ONE_SERVER_MS,
  );
});
