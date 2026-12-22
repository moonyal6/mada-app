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
// T1–T6 of #199 (Count only card attempts as renewal charge attempts), part
// 199-0: the database half of the fix, written before the implementation, in a
// separate session, from the approved spec (v2). PR 199-0 ships them with no
// migration, so every one is red on main by design, until 199a merges
// migrations/0030_charge_attempt_method.sql. The two ledger edits are E1 in
// pg-migrations (T1: the ledger and the text "thirty") and E2 in
// pg-clinic-schema (S1: the ledger), each marked "#199 (PR 199-0)".
//
// The rule under test: a renewal invoice's charge attempt is a card attempt
// that no subscription_checkouts row names. In 0025, 0026 and 0027 the rule
// never checks `method`, so a pending bank_transfer attempt would be charged
// to the saved card, hold retries, answer in_progress and refuse a checkout.
// 0030 replaces renewal_due, renewal_begin, renewal_pay_begin and
// checkout_begin, each a verbatim copy of its latest text, with nine inserted
// lines `AND a.method = 'card'`.
//
// What each does on main, where migrations/0030_charge_attempt_method.sql
// doesn't exist and the four bodies are still 0025's, 0027's and 0026's:
//  - T1: the 0001–0029 control passes (the four bodies are the latest
//    sources'), then reading 0030_charge_attempt_method.sql gives ENOENT, not
//    "applied" in (a) and not P0001 in (c).
//  - T2: the site counts are all 0, not 4, 3, 1 and 1.
//  - T3: a pending bank_transfer makes renewal_due list the clinics (not []),
//    and renewal_begin answers charge with the bank attempt's id.
//  - T4: a failed bank_transfer counts as the last retry window, so
//    renewal_due answers [] where the spec wants [rf], and renewal_begin
//    answers already_failed.
//  - T5: a pending bank_transfer makes renewal_due list rp (not []) and
//    renewal_pay_begin answers in_progress, not ready.
//  - T6: checkout_begin answers not_allowed for a comped clinic whose only
//    pending attempt is a bank_transfer, where the spec wants ready.
// The control inside each of T3 to T6 seeds the same row with method `card`;
// it is green on main and runs first.
//
// "Admin" is the harness's admin URL (`db.query`, `db.ownerUrl`), a superuser.
// "As mada_app" is `db.url`. The tests import no app code: every call goes
// through SQL. Every case runs in its own copy of one migrated template
// database, holding only the clinics that case names, the plan seed and the
// migration's comped c1. Each payable clinic has an active owner, a therapist,
// a deactivated owner, a saved token and a saved card, 3 seats at an override
// of 14000 halalas (an invoice of 42000), due at E. `renewal_*` run as
// mada_app with no clinic context, as the pass would; `renewal_pay_*` and
// `checkout_begin` run in the clinic's context, as the owner's request would.
// The provider is charged only after renewal_begin answers `charge`, so an
// answer other than `charge` proves the card is never charged: there is no API
// test.
//
// `seedAttempt` inserts one attempt on a clinic's renewal invoice as admin
// (a superuser, so RLS doesn't apply): the invoice's total as its amount, a
// pending one with no finish and no failure code, a failed one finished when
// it started, with failure code `bank_rejected` for a bank_transfer and
// `card_declined` for a card.
//
// The clock. `setClock(db, iso)` replaces public.billing_now() as admin in
// that case's own database copy. The renewal date is E = 2026-02-28T21:00:00Z;
// D(n, extra) is E + n x 24 h plus `extra`. Instants carry six fractional
// digits.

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

const DECLINED_SQL = `SELECT public.renewal_declined($1::bigint, $2::text, $3::text) AS r`;

const declinedR = (db: Db, attempt: number | null, pay: string | null, code: string | null) =>
  callApp(db, DECLINED_SQL, [attempt, pay, code]) as Promise<string>;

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

/** `checkout_begin` as mada_app in the clinic's context. */
async function coBegin(db: Db, clinic: string, actor: string, plan = "clinic", seats = SEATS): Promise<Answer> {
  const rows = await runTx(db.url, { clinic }, [
    { sql: `SELECT public.checkout_begin($1, $2, $3, $4) AS r`, params: [clinic, actor, plan, seats] },
  ]);
  return rows[0].r as Answer;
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

/* ─── The tests ────────────────────────────────────────────────────────── */

/* ─── The migration ────────────────────────────────────────────────────── */

const MIGRATION = "0030_charge_attempt_method.sql";
const BEFORE_0030 = [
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
];

/** The file that holds each function's latest definition before 0030. */
const SOURCES = {
  renewal_due: "0025_renewal_retries.sql",
  renewal_begin: "0027_plan_changes.sql",
  renewal_pay_begin: "0026_renewal_payment.sql",
  checkout_begin: "0026_renewal_payment.sql",
} as const;
/** How many `AND a.method = 'card'` lines 0030 inserts in each. */
const SITES = { renewal_due: 4, renewal_begin: 3, renewal_pay_begin: 1, checkout_begin: 1 };
const NAMES = Object.keys(SOURCES) as (keyof typeof SOURCES)[];

/** The four functions' bodies, as the catalog holds them. */
async function bodiesOf(db: Db): Promise<Record<string, string>> {
  const rows = await db.query(
    `SELECT proname, prosrc FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = ANY($1::text[]) ORDER BY 1`,
    [NAMES],
  );
  return Object.fromEntries(rows.map((r) => [r.proname as string, r.prosrc as string]));
}

/** What each body must be: the function's text in `file(name)`, with the newline before `$$`. */
const expectedBodies = (file: (name: keyof typeof SOURCES) => string) =>
  Object.fromEntries(NAMES.map((n) => [n, functionBody(file(n), n) + "\n"]));

/* ─── Seeding an attempt ───────────────────────────────────────────────── */

type SeededAttempt = {
  method: "card" | "bank_transfer";
  reference: string | null;
  status: "pending" | "failed";
  startedAt: string;
};

/** One attempt on the clinic's renewal invoice, as admin; its id. */
async function seedAttempt(db: Db, clinic: string, a: SeededAttempt): Promise<number> {
  const invoice = (await renewalOf(db, clinic)).number;
  const failure = a.status === "failed" ? (a.method === "bank_transfer" ? "bank_rejected" : "card_declined") : null;
  const rows = await db.query(
    `INSERT INTO subscription_invoice_attempts(invoice_number, clinic_id, method, reference, amount_halalas, status, failure_code, started_at, finished_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9::timestamptz) RETURNING id::int AS id`,
    [invoice, clinic, a.method, a.reference, TOTAL, a.status, failure, a.startedAt, a.status === "pending" ? null : a.startedAt],
  );
  return Number(rows[0].id);
}

/** The renewal's random key prefix, which renewal_begin's idempotency key starts with. */
const keyPrefixOf = async (db: Db, clinic: string) =>
  String((await db.query(`SELECT key_prefix FROM subscription_renewals WHERE clinic_id = $1`, [clinic]))[0].key_prefix);

/** `renewal_begin`, which must answer charge: the charge, and the attempt's row. */
async function chargedWithRow(db: Db, clinic: string, label: string) {
  const answer = await beginR(db, clinic);
  expect(answer, `${label}: renewal_begin(${clinic})`).toMatchObject({ result: "charge" });
  const charge = answer as unknown as Charge;
  const row = (await attemptsOf(db, clinic)).find((r) => r.id === charge.attempt_id);
  return { charge, row };
}

/** One check that renewal_begin answered with a new card attempt, pending, no reference, started at `startedAt`. */
async function expectNewCardAttempt(db: Db, clinic: string, startedAt: string, notId: number | null, label: string): Promise<void> {
  const { charge, row } = await chargedWithRow(db, clinic, label);
  expect(charge.attempt_id, `${label}: a new attempt, not the bank attempt`).not.toBe(notId);
  expect(row, `${label}: the new attempt`).toMatchObject({
    method: "card",
    reference: null,
    status: "pending",
    started_at: startedAt,
    amount_halalas: TOTAL,
  });
  expect(charge.idempotency_key, `${label}: the key`).toBe(`${await keyPrefixOf(db, clinic)}-${charge.attempt_id}`);
  expect(charge.amount_halalas, `${label}: the amount`).toBe(TOTAL);
}

/* ─── The tests ────────────────────────────────────────────────────────── */

describe("charge attempts are card attempts (#199, 199-0)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "T1: 0030_charge_attempt_method.sql under a NOSUPERUSER BYPASSRLS owner applies and replaces the four bodies with its own; under an owner without BYPASSRLS it fails P0001 naming the role and leaves the four bodies as they were",
    () =>
      withCleanup(async (defer) => {
        // The guard. No server. On main (a) gives ENOENT, not "applied", and
        // (c) gives ENOENT, not P0001.
        const latest = expectedBodies((n) => SOURCES[n]);

        // (a) A BYPASSRLS owner that isn't a superuser: 0001–0029, then 0030.
        const a = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(a.url, BEFORE_0030), `(a) control: 0001–0029 as ${a.role}`).toEqual(applied(BEFORE_0030));
        expect(await bodiesOf(a.db), "(a) control: the four bodies are the latest sources'").toEqual(latest);
        expect(await applyEach(a.url, [MIGRATION]), `(a) ${MIGRATION} as ${a.role}`).toEqual(applied([MIGRATION]));
        expect(await bodiesOf(a.db), "(b) the four bodies are 0030's").toEqual(expectedBodies(() => MIGRATION));

        // (c) The same files as an owner without BYPASSRLS.
        const c = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(c.url, BEFORE_0030), `(c) control: 0001–0029 as ${c.role}`).toEqual(applied(BEFORE_0030));
        const cBefore = await bodiesOf(c.db);
        expect(cBefore, "(c) control: the four bodies are the latest sources'").toEqual(latest);
        await runOn(testDatabaseUrl(), `ALTER ROLE ${c.role} NOBYPASSRLS`);
        const err = await pgError(() => applyAs(c.url, readMigration(MIGRATION)));
        expect(err, `(c) ${MIGRATION} as ${c.role} without BYPASSRLS`).toMatchObject({
          code: "P0001",
          message: expect.stringContaining(c.role),
        });
        expect(await bodiesOf(c.db), "(c) the four bodies are unchanged").toEqual(cBefore);
      }),
    ONE_SERVER_MS * 2,
  );

  it(
    "T2: each body is its latest source plus exactly the inserted `AND a.method = 'card'` lines (4, 3, 1, 1, each before a checkout-row NOT EXISTS), and the four functions keep their attributes, grants and clean bodies",
    () =>
      withCleanup(async (defer) => {
        // #143 (PR 143b-0): the catalog of a database with 0001–0030 applied
        // (as T1(a) builds it), not the fully migrated template, because
        // 0032 replaces three of these four bodies. No server. On 0030 every
        // count is as listed.
        const owned = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(owned.url, [...BEFORE_0030, MIGRATION]), `control: 0001–0030 as ${owned.role}`).toEqual(applied([...BEFORE_0030, MIGRATION]));
        const db = owned.db;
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
            [NAMES],
          ),
          (f) => String(f.proname),
        );
        expect(
          fns.map((f) => f.proname),
          "control: exactly the four functions, one each",
        ).toEqual([...NAMES].sort());
        const byName = Object.fromEntries(fns.map((f) => [f.proname as string, f]));

        // (a) The inserted lines.
        const SITE_LINE = /^ *AND a\.method = 'card'\n/gm;
        const counts = Object.fromEntries(NAMES.map((n) => [n, (String(byName[n].prosrc).match(SITE_LINE) ?? []).length]));
        expect(counts, "(a) the number of `AND a.method = 'card'` lines in each body").toEqual(SITES);
        const misplaced: string[] = [];
        for (const n of NAMES) {
          const lines = String(byName[n].prosrc).split("\n");
          lines.forEach((line, i) => {
            const m = /^( *)AND a\.method = 'card'$/.exec(line);
            if (m === null) return;
            if (lines[i + 1] !== `${m[1]}AND NOT EXISTS (` || lines[i + 2]?.trim() !== "SELECT 1 FROM public.subscription_checkouts c") {
              misplaced.push(`${n}:${i + 1}`);
            }
          });
        }
        expect(misplaced, "(a) each inserted line is directly before `AND NOT EXISTS (` and the checkout-row subquery").toEqual([]);
        const stripped = Object.fromEntries(NAMES.map((n) => [n, String(byName[n].prosrc).replace(SITE_LINE, "")]));
        expect(stripped, "(a) with the inserted lines removed, each body is its latest source's").toEqual(expectedBodies((n) => SOURCES[n]));

        // (b) Attributes, grants and clean bodies.
        const attrs = (f: Row) => ({
          prosecdef: f.prosecdef,
          lang: f.lang,
          volatility: f.volatility,
          result: f.result,
          app_may: f.app_may,
          public_may: f.public_may,
          grantees: f.non_owner_grantees,
        });
        const writer = (result: string) => ({
          prosecdef: true,
          lang: "plpgsql",
          volatility: "v",
          result,
          app_may: true,
          public_may: false,
          grantees: ["mada_app"],
        });
        expect(attrs(byName.renewal_due), "renewal_due: SECURITY DEFINER, plpgsql, VOLATILE, text[]").toEqual(writer("text[]"));
        expect(attrs(byName.renewal_begin), "renewal_begin").toEqual(writer("jsonb"));
        expect(attrs(byName.renewal_pay_begin), "renewal_pay_begin").toEqual(writer("jsonb"));
        expect(attrs(byName.checkout_begin), "checkout_begin").toEqual(writer("jsonb"));
        for (const n of NAMES) expect(byName[n].proconfig, `${n}: search_path and nothing else`).toEqual(["search_path=public, pg_temp"]);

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
        ).toEqual(Object.fromEntries([...NAMES].sort().map((n) => [n, clean])));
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
    ONE_SERVER_MS,
  );

  it(
    "T3: a pending bank_transfer on a renewal invoice is never charged to the card and doesn't hold retries: renewal_due leaves it out and renewal_begin answers already_failed; at the next window the card is charged with a new attempt",
    () =>
      withCleanup(async (defer) => {
        // Two template copies, no server. On main (a) renewal_due is
        // [rb1, rb2], not [], and renewal_begin answers charge with the bank
        // attempt's id.

        // (c) Control: a pending card attempt, the same row with method `card`, is charged again.
        {
          const db = await payWorld(defer, "t3c", [dueAtE("rc")]);
          await setClock(db, D(0, { h: 1 }));
          await chargeAndDecline(db, "rc");
          const seeded = await seedAttempt(db, "rc", { method: "card", reference: null, status: "pending", startedAt: D(0, { h: 2 }) });
          await setClock(db, D(0, { h: 3 }));
          expect(await dueR(db), "(c) control: renewal_due lists the clinic with a pending card attempt").toContain("rc");
          expect(await beginR(db, "rc"), "(c) control: renewal_begin charges the pending card attempt").toMatchObject({
            result: "charge",
            attempt_id: seeded,
            idempotency_key: `${await keyPrefixOf(db, "rc")}-${seeded}`,
          });
        }

        const db = await payWorld(defer, "t3ab", [dueAtE("rb1"), dueAtE("rb2")]);
        await setClock(db, D(0, { h: 1 }));
        await chargeAndDecline(db, "rb1");
        await chargeAndDecline(db, "rb2");
        const bank = {
          rb1: await seedAttempt(db, "rb1", { method: "bank_transfer", reference: null, status: "pending", startedAt: D(0, { h: 2 }) }),
          rb2: await seedAttempt(db, "rb2", { method: "bank_transfer", reference: "bt_ref_rb2", status: "pending", startedAt: D(0, { h: 2 }) }),
        };
        const bankRow = async (clinic: "rb1" | "rb2") => (await attemptsOf(db, clinic)).find((r) => r.id === bank[clinic]);
        const bankBefore = { rb1: await bankRow("rb1"), rb2: await bankRow("rb2") };

        // (a) D(0,+3h): nothing is due and nothing is charged.
        await setClock(db, D(0, { h: 3 }));
        expect(await dueR(db), "(a) renewal_due with a pending bank_transfer").toEqual([]);
        for (const clinic of ["rb1", "rb2"] as const) {
          expect(
            await noWrite(db, `(a) ${clinic}: renewal_begin`, () => beginR(db, clinic)),
            `(a) ${clinic}: renewal_begin`,
          ).toEqual({ result: "already_failed" });
        }

        // (b) D(1,+1h): the next window charges the card with a new attempt.
        await setClock(db, D(1, { h: 1 }));
        expect([...(await dueR(db))].sort(), "(b) renewal_due at the next window").toEqual(["rb1", "rb2"]);
        for (const clinic of ["rb1", "rb2"] as const) {
          await expectNewCardAttempt(db, clinic, D(1, { h: 1 }), bank[clinic], `(b) ${clinic}`);
          expect(await bankRow(clinic), `(b) ${clinic}: the bank attempt is still pending, as it was`).toEqual(bankBefore[clinic]);
        }
      }),
    ONE_SERVER_MS * 2,
  );

  it(
    "T4: a bank_transfer never counts toward the retry windows: a failed one doesn't make the last window, and with no card attempt at all the card is charged",
    () =>
      withCleanup(async (defer) => {
        // Three template copies, no server. On main (a) renewal_due is [] and
        // renewal_begin answers already_failed (the bank attempt's window 1
        // counts as the last window); (b) renewal_begin answers already_failed.

        // (c) Control: a failed card attempt at D(1,+1h) is the last window, so nothing is due.
        {
          const db = await payWorld(defer, "t4c", [dueAtE("rk")]);
          await setClock(db, D(0, { h: 1 }));
          await chargeAndDecline(db, "rk");
          await seedAttempt(db, "rk", { method: "card", reference: null, status: "failed", startedAt: D(1, { h: 1 }) });
          await setClock(db, D(1, { h: 2 }));
          expect(await dueR(db), "(c) control: renewal_due after a failed card attempt in window 1").toEqual([]);
          expect(await noWrite(db, "(c) rk: renewal_begin", () => beginR(db, "rk")), "(c) control: renewal_begin").toEqual({ result: "already_failed" });
        }

        // (a) The same with a failed bank_transfer: window 1 hasn't been charged.
        {
          const db = await payWorld(defer, "t4a", [dueAtE("rf")]);
          await setClock(db, D(0, { h: 1 }));
          await chargeAndDecline(db, "rf");
          const bank = await seedAttempt(db, "rf", { method: "bank_transfer", reference: "bt_ref_rf", status: "failed", startedAt: D(1, { h: 1 }) });
          await setClock(db, D(1, { h: 2 }));
          expect(await dueR(db), "(a) renewal_due after a failed bank_transfer in window 1").toEqual(["rf"]);
          await expectNewCardAttempt(db, "rf", D(1, { h: 2 }), bank, "(a) rf");
        }

        // (b) No card attempt at all: only a failed bank_transfer on the invoice.
        {
          const db = await payWorld(defer, "t4b", [dueAtE("rn", { token: false })]);
          await setClock(db, D(0, { h: 1 }));
          expect(await beginR(db, "rn"), "(b) control: no saved token").toMatchObject({ result: "no_card" });
          await db.query(`INSERT INTO subscription_card_tokens(clinic_id, token, saved_at) VALUES ($1, $2, now())`, ["rn", "tok_test_rn"]);
          const bank = await seedAttempt(db, "rn", { method: "bank_transfer", reference: "bt_ref_rn", status: "failed", startedAt: D(0, { h: 2 }) });
          await setClock(db, D(0, { h: 3 }));
          expect(await dueR(db), "(b) renewal_due: there is no failed card attempt").toEqual([]);
          await expectNewCardAttempt(db, "rn", D(0, { h: 3 }), bank, "(b) rn");
        }
      }),
    ONE_SERVER_MS * 3,
  );

  it(
    "T5: a pending bank_transfer doesn't block the hosted renewal payment: renewal_due leaves the clinic out and renewal_pay_begin answers ready, then renewal_pay_record records the hosted attempt beside the bank attempt",
    () =>
      withCleanup(async (defer) => {
        // Two template copies, no server. On main renewal_due is [rp] and
        // renewal_pay_begin answers in_progress.

        // (c) Control: a pending card attempt on the same invoice, no checkout row, is a charge in flight.
        {
          const db = await payWorld(defer, "t5c", [dueAtE("rq")]);
          await makePastDue(db, "rq");
          await seedAttempt(db, "rq", { method: "card", reference: null, status: "pending", startedAt: D(2) });
          expect(await dueR(db), "(c) control: renewal_due lists the clinic with a pending card attempt").toContain("rq");
          expect(await noWrite(db, "(c) rq: renewal_pay_begin", () => payBegin(db, "rq", ownerOf("rq"))), "(c) control: renewal_pay_begin").toEqual({
            result: "in_progress",
            invoice_number: (await renewalOf(db, "rq")).number,
          });
        }

        const db = await payWorld(defer, "t5p", [dueAtE("rp")]);
        await makePastDue(db, "rp");
        const invoice = (await renewalOf(db, "rp")).number;
        const bankId = await seedAttempt(db, "rp", { method: "bank_transfer", reference: "bt_ref_rp", status: "pending", startedAt: D(2) });
        const bankBefore = (await attemptsOf(db, "rp")).find((r) => r.id === bankId);
        expect(await dueR(db), "renewal_due with a pending bank_transfer").toEqual([]);
        expect(await noWrite(db, "rp: renewal_pay_begin", () => payBegin(db, "rp", ownerOf("rp"))), "renewal_pay_begin").toMatchObject({
          result: "ready",
          invoice_number: invoice,
          amount_halalas: TOTAL,
        });
        expect(await payRecord(db, "rp", ownerOf("rp"), invoice, "pay_rp_1", payUrl("pay_rp_1")), "renewal_pay_record").toMatchObject({ result: "recorded" });
        const attempts = await attemptsOf(db, "rp");
        expect(
          attempts.map((r) => ({ method: r.method, reference: r.reference, status: r.status })),
          "the invoice's attempts: two failed cards, the bank_transfer, the hosted card",
        ).toEqual([
          { method: "card", reference: expect.any(String), status: "failed" },
          { method: "card", reference: expect.any(String), status: "failed" },
          { method: "bank_transfer", reference: "bt_ref_rp", status: "pending" },
          { method: "card", reference: "pay_rp_1", status: "pending" },
        ]);
        expect(attempts.find((r) => r.id === bankId), "the bank attempt is unchanged").toEqual(bankBefore);
      }),
    ONE_SERVER_MS * 2,
  );

  it(
    "T6: a pending bank_transfer doesn't block checkout_begin for a comped clinic (clause b): it answers ready, where a pending card attempt answers not_allowed",
    () =>
      withCleanup(async (defer) => {
        // Two template copies, no server. On main the bank_transfer case
        // answers not_allowed.

        // (c) Control: a pending card attempt, no checkout row, refuses.
        {
          const db = await payWorld(defer, "t6c", [dueAtE("rc2")]);
          await makePastDue(db, "rc2");
          await seedAttempt(db, "rc2", { method: "card", reference: null, status: "pending", startedAt: D(2) });
          await founder(db, "rc2", `status = 'comped'`);
          expect(await noWrite(db, "(c) rc2: checkout_begin", () => coBegin(db, "rc2", ownerOf("rc2"))), "(c) control: checkout_begin").toEqual({
            result: "not_allowed",
          });
        }

        const db = await payWorld(defer, "t6x", [dueAtE("rx")]);
        await makePastDue(db, "rx");
        await seedAttempt(db, "rx", { method: "bank_transfer", reference: "bt_ref_rx", status: "pending", startedAt: D(2) });
        await founder(db, "rx", `status = 'comped'`);
        expect(await noWrite(db, "rx: checkout_begin", () => coBegin(db, "rx", ownerOf("rx"))), "checkout_begin").toMatchObject({
          result: "ready",
          plan_version: 2,
          amount_halalas: CLINIC_V2_PRICE * SEATS,
        });
      }),
    ONE_SERVER_MS * 2,
  );
});
