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

// SI1–SI10 of #136 (subscription invoices), written before the
// implementation, in a separate session, from the approved spec (v3) and the
// two clarifications approved with it (SI6's control deletes the highest
// invoice's lines and then the invoice in one transaction; SI6 also proves
// that TRUNCATE ... CASCADE reaches the invoices trigger on its own). PR 136-0
// ships them with no migration, so every one is red on main by design, until
// 136a merges. The edits E1–E3 are in pg-migrations (T1), pg-clinic-schema
// (S1) and pg-rls (R4), each marked "#136 (PR 136-0): red on main until 136a
// merges, by design".
//
// What each does on main, where migrations/0022_subscription_invoices.sql
// doesn't exist and none of the three tables does:
//  - SI1, SI2: the 0001–0021 control passes, then reading
//    migrations/0022_subscription_invoices.sql gives ENOENT, not "applied" (SI1)
//    and not P0001 (SI2).
//  - SI3: the catalog reads are empty, so the first table assertion (the
//    constraint list) fails.
//  - SI4, SI5, SI6, SI7, SI8, SI9, SI10: the first statement on a new table
//    fails 42P01.
//
// "Admin" is the harness's admin URL (`db.query`, `db.ownerUrl`), a
// superuser. "As mada_app" is `db.url`, through `runTx` with
// set_config('app.clinic_id', ..., true). c1 comes from the seed, c2 is
// inserted as admin. `issue` inserts an invoice and all its lines in one
// admin transaction. The standard invoice is one seats line: quantity 3, unit
// 29900, amount 89700; subtotal 89700, rate 0, VAT 0, total 89700; the period
// starts at the database's now() and ends a month later. "Unchanged" means the
// `row::text` of all three tables is the same before and after, and it is
// checked after every refused write. Every time comes from the database
// clock, and every value is a bound parameter.
//
// The tests import no app code: everything goes through SQL or the migration
// file as text. The helpers are copied from pg-subscriptions.test.ts.
// Nothing is shared.

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** One server on a template copy: the first test in a run also pays for the migrating server start. */
const ONE_SERVER_MS = 2 * SERVER_START_MS + 120_000;
/** A test with no server. */
const NO_SERVER_MS = 120_000;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const MIGRATION = "0022_subscription_invoices.sql";
const VOID_REASON = "خطأ في المقاعد";

/** The migrations before 0022, in the runner's order. */
const BEFORE_0022 = [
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
];

const INVOICES = "subscription_invoices";
const LINES = "subscription_invoice_lines";
const ATTEMPTS = "subscription_invoice_attempts";
const INVOICE_TABLES = [INVOICES, LINES, ATTEMPTS];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Row = Record<string, unknown>;
type Vals = Record<string, unknown>;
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

const C2_NAME = "عيادة الاختبار الثانية";

/** A template copy (c1 from the seed) plus clinic c2, inserted as admin. */
async function fixtureDb(defer: Defer, tag: string): Promise<Db> {
  const db = await templateCopy(defer, tag);
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, ["c2", C2_NAME, CREATED_AT]);
  return db;
}

/** A connected admin client on `db`, ended by `defer`. */
async function adminClient(db: Db, defer: Defer): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  defer(() => client.end().catch(() => {}));
  return client;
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

/** One statement as admin in its own transaction; the Postgres error, or null. */
const asAdmin = (db: Db, sql: string, params?: unknown[]) => pgError(() => runTx(db.ownerUrl, {}, [{ sql, params }]));
/** `asAdmin`, as "ok" or the SQLSTATE with the constraint's name. */
const adminSW = async (db: Db, sql: string, params?: unknown[]) => saidWith(await asAdmin(db, sql, params));
/** `asAdmin`, as "ok" or the SQLSTATE. */
const adminS = async (db: Db, sql: string, params?: unknown[]) => said(await asAdmin(db, sql, params));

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

/** All three new tables, as text: "unchanged" compares this before and after. */
const invoiceState = (db: Db) => tablesText(db, INVOICE_TABLES);

/** The database clock, as text (compared in SQL, never as a JS Date). */
const dbClock = async (db: Db) => (await db.query(`SELECT clock_timestamp()::text AS t`))[0].t as string;

/** One invoice, as text. */
const invoiceText = async (db: Db, number: number) =>
  (await db.query(`SELECT i::text AS r FROM subscription_invoices i WHERE i.number = $1`, [number])).map((r) => r.r as string);

/** Every invoice number, in order. */
const numbersOf = async (db: Db) =>
  (await db.query(`SELECT number FROM subscription_invoices ORDER BY number`)).map((r) => Number(r.number));

/** The integers from..to. */
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/**
 * Runs each refused write in turn, and reports what each said and whether
 * all three tables are as they were before the first one. A case returns
 * the SQLSTATE (with the constraint's name where the test names one).
 */
async function refusals(db: Db, cases: Record<string, () => Promise<string>>) {
  const before = await invoiceState(db);
  const codes: Record<string, string> = {};
  for (const [name, run] of Object.entries(cases)) codes[name] = await run();
  const unchanged = JSON.stringify(await invoiceState(db)) === JSON.stringify(before);
  return { codes, unchanged };
}

/** The expectation `refusals` should give: every case says `says`, and nothing changed. */
const allRefused = (cases: Record<string, string>) => ({ codes: cases, unchanged: true });

/* ─── Building invoices ────────────────────────────────────────────────── */

/**
 * An INSERT with bound values, plus SQL expressions (`raw`) that are written
 * into the statement as they are. A key in `values` replaces the same key in
 * `raw`.
 */
function insertSql(table: string, values: Vals, raw: Record<string, string>, returning?: string) {
  const keys = Object.keys(values);
  const rawKeys = Object.keys(raw).filter((k) => !(k in values));
  const cols = [...keys, ...rawKeys];
  const places = [...keys.map((_, i) => `$${i + 1}`), ...rawKeys.map((k) => raw[k])];
  return {
    sql: `INSERT INTO ${table}(${cols.join(", ")}) VALUES (${places.join(", ")})${returning ? ` RETURNING ${returning}` : ""}`,
    params: keys.map((k) => values[k]),
  };
}

/** The amount columns of an invoice; the total defaults to subtotal + VAT. */
const money = (subtotal: number, rate = 0, vat = 0, total = subtotal + vat): Vals => ({
  subtotal_halalas: subtotal,
  vat_rate_basis_points: rate,
  vat_halalas: vat,
  total_halalas: total,
});

/** The invoice INSERT: c1, the standard amounts, open, a period of one month from now(). */
const invoiceSql = (values: Vals = {}, raw: Record<string, string> = {}, returning?: string) =>
  insertSql(
    INVOICES,
    { clinic_id: "c1", ...money(89700), status: "open", ...values },
    { period_start: "now()", period_end: "now() + interval '1 month'", ...raw },
    returning,
  );

/** A seats line's amount columns (amount defaults to quantity × unit). */
const seats = (quantity: number, unit: number, amount = quantity * unit): Vals => ({
  kind: "seats",
  quantity,
  unit_price_halalas: unit,
  amount_halalas: amount,
});

/** A proration line's amount columns. */
const proration = (quantity: number, unit: number, amount: number): Vals => ({
  kind: "proration",
  quantity,
  unit_price_halalas: unit,
  amount_halalas: amount,
});

/** The line INSERT: a seats line of 3 × 29900 unless the values say otherwise. */
const lineSql = (values: Vals) =>
  insertSql(LINES, { clinic_id: "c1", line_no: 1, description: "مقاعد العيادة", ...seats(3, 29900), ...values }, {});

/** The attempt INSERT: a pending card attempt of 89700 on invoice 1 of c1, with no reference. */
const attemptSql = (values: Vals = {}, raw: Record<string, string> = {}) =>
  insertSql(
    ATTEMPTS,
    {
      invoice_number: 1,
      clinic_id: "c1",
      method: "card",
      reference: null,
      amount_halalas: 89700,
      status: "pending",
      failure_code: null,
      ...values,
    },
    { started_at: "now()", finished_at: "NULL", ...raw },
    "id",
  );

/** A succeeded attempt's raw columns: finished now. */
const FINISHED = { finished_at: "now()" };

/** Records one attempt as admin (a failure throws). */
async function addAttempt(db: Db, values: Vals = {}, raw: Record<string, string> = {}): Promise<number> {
  const q = attemptSql(values, raw);
  return Number((await db.query(q.sql, q.params))[0].id);
}

/**
 * Inserts an invoice and its lines on `client` (inside the caller's
 * transaction) and returns its number. The invoice is c1's, with the standard
 * amounts, unless `inv` says otherwise. Line `i` is numbered i + 1 unless the
 * line says otherwise.
 */
async function issueOn(client: pg.Client, lines: Vals[], inv: Vals = {}, raw: Record<string, string> = {}): Promise<number> {
  const q = invoiceSql(inv, raw, "number");
  const number = Number((await client.query(q.sql, q.params)).rows[0].number);
  for (let i = 0; i < lines.length; i++) {
    const l = lineSql({ invoice_number: number, clinic_id: inv.clinic_id ?? "c1", line_no: i + 1, ...lines[i] });
    await client.query(l.sql, l.params);
  }
  return number;
}

/**
 * Issues an invoice for `clinic` as admin, in one READ COMMITTED transaction:
 * the invoice, then its lines, then COMMIT. The amounts default to the sum of
 * the lines at rate 0. A failure (COMMIT's included) throws.
 */
async function issue(db: Db, clinic: string, lines: Vals[], inv: Vals = {}): Promise<number> {
  const sum = lines.reduce((s, l) => s + Number(l.amount_halalas), 0);
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    const n = await issueOn(client, lines, { clinic_id: clinic, ...(lines.length > 0 ? money(sum) : {}), ...inv });
    await client.query("COMMIT");
    return n;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/** The standard invoice for `clinic`: one seats line, 3 × 29900. */
const issueStandard = (db: Db, clinic = "c1") => issue(db, clinic, [seats(3, 29900)], money(89700));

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

/* ─── Catalog reads ────────────────────────────────────────────────────── */

/** Rows sorted by a key, in code-unit order (never by the database's collation). */
const sorted = <T>(rows: T[], key: (r: T) => string): T[] =>
  [...rows].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));

/** `invoices` (the clinical table) and every other table's rows, as they stand. */
async function clinicalSnapshot(db: Db) {
  const tables = (
    await db.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename NOT LIKE 'subscription\\_invoice%' ORDER BY 1`,
    )
  ).map((r) => r.tablename as string);
  return {
    columns: await db.query(
      `SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull, pg_get_expr(d.adbin, d.adrelid) AS dflt
       FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attrelid = 'public.invoices'::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
    ),
    constraints: await db.query(
      `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'public.invoices'::regclass ORDER BY conname COLLATE "C"`,
    ),
    indexes: await db.query(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'invoices' ORDER BY indexname COLLATE "C"`),
    triggers: await db.query(
      `SELECT tgname, pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgrelid = 'public.invoices'::regclass AND NOT tgisinternal ORDER BY tgname COLLATE "C"`,
    ),
    policies: await db.query(
      `SELECT policyname, cmd, roles::text AS roles, qual, with_check FROM pg_policies WHERE schemaname = 'public' AND tablename = 'invoices' ORDER BY policyname COLLATE "C"`,
    ),
    table: await db.query(
      `SELECT relacl::text AS acl, relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.invoices'::regclass`,
    ),
    tables,
    rows: await tablesText(db, tables),
  };
}

/** The source text of a migration with its `--` comments removed. */
const stripComments = (sql: string) => sql.replace(/--[^\n]*/g, "");
/** A standalone word `invoices` (the clinical table), optionally quoted or schema-qualified. */
const CLINICAL_INVOICES = /(?<![A-Za-z0-9_])"?invoices(?![A-Za-z0-9_])/;
const namesClinicalInvoices = (sql: string) => CLINICAL_INVOICES.test(stripComments(sql));

/** What a function that writes to a subscription-invoice table has in its source (case-insensitive). */
const WRITES_INVOICES =
  /(insert\s+into|update|delete\s+from|truncate)\s+(only\s+)?(public\.)?"?subscription_invoice(s|_lines|_attempts)\b/i;

/** The public functions `mada_app` may execute whose source writes to a subscription-invoice table. */
async function appWriters(db: Db): Promise<string[]> {
  const rows = await db.query(
    `SELECT proname, prosrc FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND has_function_privilege('mada_app', oid, 'EXECUTE') ORDER BY 1`,
  );
  return rows.filter((r) => WRITES_INVOICES.test(r.prosrc as string)).map((r) => r.proname as string);
}

/* ─── Waiting for a lock ───────────────────────────────────────────────── */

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

const backendPid = async (client: pg.Client) => Number((await client.query(`SELECT pg_backend_pid() AS p`)).rows[0].p);

/** Starts a statement on `client` without waiting: its outcome is the rows, or the error. */
const startOn = (client: pg.Client, sql: string, params: unknown[]) =>
  client.query(sql, params).then(
    (r) => ({ rows: r.rows as Row[] }),
    (err: PgErr) => ({ err }),
  );

/* ─── The tests ────────────────────────────────────────────────────────── */

describe("subscription invoices (#136)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "SI1: 0022_subscription_invoices.sql under a BYPASSRLS owner applies, changes nothing about the clinical invoices table or any existing row, and its source never names the clinical table",
    () =>
      withCleanup(async (defer) => {
        // Done-when "the clinical invoices are untouched" (D1). No server.
        // On main (a)'s 0001–0021 control passes, then reading
        // migrations/0022_subscription_invoices.sql gives ENOENT, not "applied".

        // (a) A BYPASSRLS owner that isn't a superuser: the control.
        const a = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(a.url, BEFORE_0022), `(a) control: 0001–0021 as ${a.role}`).toEqual(applied(BEFORE_0022));
        const snapshotBefore = await clinicalSnapshot(a.db);
        expect(snapshotBefore.columns.length, "setup: the clinical invoices table has columns").toBeGreaterThan(0);

        // (b) Controls: the source check flags the planted references and
        // not the new table; and a real ALTER on the clinical table changes
        // the snapshot.
        expect(
          {
            "ALTER TABLE invoices": namesClinicalInvoices("ALTER TABLE invoices ADD x int;"),
            "public.invoices": namesClinicalInvoices("SELECT 1 FROM public.invoices;"),
            '"invoices"': namesClinicalInvoices('SELECT 1 FROM "invoices";'),
            "in a message": namesClinicalInvoices("RAISE EXCEPTION 'invoices.total is bad';"),
            subscription_invoices: namesClinicalInvoices("CREATE TABLE subscription_invoices(number integer);"),
            "a comment": namesClinicalInvoices("-- the clinical invoices table\nSELECT 1;"),
          },
          "(b) the source check, on planted text",
        ).toEqual({
          "ALTER TABLE invoices": true,
          "public.invoices": true,
          '"invoices"': true,
          "in a message": true,
          subscription_invoices: false,
          "a comment": false,
        });
        const control = await templateCopy(defer, "si1c");
        const controlBefore = await clinicalSnapshot(control);
        await control.query(`ALTER TABLE invoices ADD COLUMN x int`);
        expect(await clinicalSnapshot(control), "(b) control: an ALTER on invoices changes the snapshot").not.toEqual(controlBefore);

        // (c) Apply 0022 as the same owner.
        const result = await applyEach(a.url, [MIGRATION]);
        expect(result, `(c) ${MIGRATION} as ${a.role}`).toEqual(applied([MIGRATION]));

        // (d) Nothing about the clinical table or any existing row moved.
        expect(await clinicalSnapshot(a.db), "(d) the clinical invoices table and every existing table's rows").toEqual(snapshotBefore);

        // (e) A clinical invoice INSERT as mada_app leaves the new tables alone.
        await a.db.query(`INSERT INTO patients(id, name, "caseKey", "createdAt", clinic_id) VALUES ('p1', 'مريض', 'back', $1, 'c1')`, [CREATED_AT]);
        const newBefore = await invoiceState(a.db);
        await runTx(
          a.db.url,
          { clinic: "c1" },
          [
            {
              sql: `INSERT INTO invoices(id, "patientId", date, items, total, paid, clinic_id) VALUES ('i1', 'p1', '2026-12-01', '[]', 100.5, 0, 'c1')`,
            },
          ],
        );
        expect(await a.db.query(`SELECT id FROM invoices ORDER BY id`), "(e) the clinical invoice is stored").toEqual([{ id: "i1" }]);
        expect(await invoiceState(a.db), "(e) the three new tables are unchanged").toEqual(newBefore);

        // (f) The source check on 0022 itself.
        expect(namesClinicalInvoices(readMigration(MIGRATION)), "(f) 0022's source (comments aside) never names the clinical invoices table").toBe(false);
      }),
    ONE_SERVER_MS,
  );

  it(
    "SI2: 0022_subscription_invoices.sql under an owner without BYPASSRLS fails P0001 naming the role and leaves no table or function behind",
    () =>
      withCleanup(async (defer) => {
        // Done-when "the guard refuses a role that RLS would blind" (D12). No
        // server. On main (b) gives ENOENT, not P0001.
        const a = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(a.url, BEFORE_0022), `(a) control: 0001–0021 as ${a.role}`).toEqual(applied(BEFORE_0022));
        await runOn(testDatabaseUrl(), `ALTER ROLE ${a.role} NOBYPASSRLS`);

        // (b)
        const err = await pgError(() => applyAs(a.url, readMigration(MIGRATION)));
        expect(err, `(b) ${MIGRATION} as ${a.role} without BYPASSRLS`).toMatchObject({
          code: "P0001",
          message: expect.stringContaining(a.role),
        });

        // (c)
        expect(
          {
            [INVOICES]: (await a.db.query(`SELECT to_regclass('public.subscription_invoices')::text AS t`))[0].t,
            [LINES]: (await a.db.query(`SELECT to_regclass('public.subscription_invoice_lines')::text AS t`))[0].t,
            [ATTEMPTS]: (await a.db.query(`SELECT to_regclass('public.subscription_invoice_attempts')::text AS t`))[0].t,
            "subscription_invoice* functions": await a.db.query(
              `SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname LIKE 'subscription\\_invoice%' ORDER BY 1`,
            ),
          },
          "(c) nothing is left behind",
        ).toEqual({ [INVOICES]: null, [LINES]: null, [ATTEMPTS]: null, "subscription_invoice* functions": [] });
      }),
    NO_SERVER_MS,
  );

  it(
    "SI3: a fresh database has the three tables with the named constraints, composite keys, policies and eleven triggers (both sum checks deferred), and five invoker functions with a pinned search_path that mada_app may not execute",
    () =>
      withCleanup(async (defer) => {
        // Done-when "the objects are exactly as specified". A template copy,
        // no server. On main the catalog reads are empty, so the first
        // assertion, the constraint list, fails.
        const db = await templateCopy(defer, "si3");
        const tables = INVOICE_TABLES;

        const constraints = await db.query(
          `SELECT c.relname AS tbl, k.conname, k.contype::text AS contype FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
           WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[]) AND k.contype IN ('p', 'f', 'u', 'c')`,
          [tables],
        );
        const want = (tbl: string, contype: string, names: string[]) => names.map((conname) => ({ tbl, conname, contype }));
        const expectedConstraints = [
          ...want(INVOICES, "p", ["subscription_invoices_pkey"]),
          ...want(INVOICES, "f", ["subscription_invoices_clinic_id_fkey"]),
          ...want(INVOICES, "u", ["subscription_invoices_number_clinic_id_key"]),
          ...want(INVOICES, "c", [
            "subscription_invoices_number_check",
            "subscription_invoices_period_check",
            "subscription_invoices_state_check",
            "subscription_invoices_status_check",
            "subscription_invoices_subtotal_check",
            "subscription_invoices_total_check",
            "subscription_invoices_vat_check",
            "subscription_invoices_vat_rate_check",
            "subscription_invoices_void_reason_check",
          ]),
          ...want(LINES, "p", ["subscription_invoice_lines_pkey"]),
          ...want(LINES, "f", ["subscription_invoice_lines_clinic_id_fkey", "subscription_invoice_lines_invoice_fkey"]),
          ...want(LINES, "c", [
            "subscription_invoice_lines_amount_check",
            "subscription_invoice_lines_description_check",
            "subscription_invoice_lines_kind_check",
            "subscription_invoice_lines_line_no_check",
            "subscription_invoice_lines_quantity_check",
            "subscription_invoice_lines_unit_price_check",
          ]),
          ...want(ATTEMPTS, "p", ["subscription_invoice_attempts_pkey"]),
          ...want(ATTEMPTS, "f", ["subscription_invoice_attempts_clinic_id_fkey", "subscription_invoice_attempts_invoice_fkey"]),
          ...want(ATTEMPTS, "u", ["subscription_invoice_attempts_method_reference_key"]),
          ...want(ATTEMPTS, "c", [
            "subscription_invoice_attempts_amount_check",
            "subscription_invoice_attempts_failure_code_check",
            "subscription_invoice_attempts_finished_check",
            "subscription_invoice_attempts_method_check",
            "subscription_invoice_attempts_reference_check",
            "subscription_invoice_attempts_state_check",
            "subscription_invoice_attempts_status_check",
          ]),
        ];
        const byTblName = (r: Row) => `${String(r.tbl)} ${String(r.conname)}`;
        expect(sorted(constraints, byTblName), "constraints (contype p, f, u, c)").toEqual(sorted(expectedConstraints, byTblName));

        const fkColumns = (col: "conkey" | "confkey", rel: "conrelid" | "confrelid") =>
          `(SELECT array_agg(a.attname::text ORDER BY n.i) FROM unnest(k.${col}) WITH ORDINALITY AS n(attnum, i)
            JOIN pg_attribute a ON a.attrelid = k.${rel} AND a.attnum = n.attnum)`;
        const foreignKeys = await db.query(
          `SELECT k.conname, c.relname AS tbl, ${fkColumns("conkey", "conrelid")} AS cols,
                  r.relname AS ref, ${fkColumns("confkey", "confrelid")} AS ref_cols,
                  k.confupdtype::text AS on_update, k.confdeltype::text AS on_delete
           FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_class r ON r.oid = k.confrelid
           WHERE k.contype = 'f' AND c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[])`,
          [tables],
        );
        const fk = (conname: string, tbl: string, cols: string[], ref: string, ref_cols: string[]) => ({
          conname,
          tbl,
          cols,
          ref,
          ref_cols,
          on_update: "a",
          on_delete: "a",
        });
        expect(sorted(foreignKeys, (r) => String(r.conname)), "foreign keys, all NO ACTION").toEqual(
          sorted(
            [
              fk("subscription_invoices_clinic_id_fkey", INVOICES, ["clinic_id"], "clinics", ["id"]),
              fk("subscription_invoice_lines_clinic_id_fkey", LINES, ["clinic_id"], "clinics", ["id"]),
              fk("subscription_invoice_lines_invoice_fkey", LINES, ["invoice_number", "clinic_id"], INVOICES, ["number", "clinic_id"]),
              fk("subscription_invoice_attempts_clinic_id_fkey", ATTEMPTS, ["clinic_id"], "clinics", ["id"]),
              fk("subscription_invoice_attempts_invoice_fkey", ATTEMPTS, ["invoice_number", "clinic_id"], INVOICES, ["number", "clinic_id"]),
            ],
            (r) => r.conname,
          ),
        );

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

        const triggers = await db.query(
          `SELECT c.relname AS tbl, t.tgname, t.tgenabled, p.proname,
                  concat_ws(' OR ', CASE WHEN t.tgtype & 4 > 0 THEN 'INSERT' END, CASE WHEN t.tgtype & 16 > 0 THEN 'UPDATE' END,
                            CASE WHEN t.tgtype & 8 > 0 THEN 'DELETE' END, CASE WHEN t.tgtype & 32 > 0 THEN 'TRUNCATE' END) AS events,
                  CASE WHEN t.tgtype & 2 > 0 THEN 'BEFORE' WHEN t.tgtype & 64 > 0 THEN 'INSTEAD OF' ELSE 'AFTER' END AS timing,
                  CASE WHEN t.tgtype & 1 > 0 THEN 'ROW' ELSE 'STATEMENT' END AS level,
                  (t.tgconstraint <> 0) AS is_constraint, t.tgdeferrable, t.tginitdeferred
           FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid JOIN pg_class c ON c.oid = t.tgrelid
           WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[])`,
          [tables],
        );
        const trg = (tbl: string, tgname: string, proname: string, events: string, timing: string, level: string, deferred = false) => ({
          tbl,
          tgname,
          tgenabled: "O",
          proname,
          events,
          timing,
          level,
          is_constraint: deferred,
          tgdeferrable: deferred,
          tginitdeferred: deferred,
        });
        expect(
          sorted(triggers, (r) => `${String(r.tbl)} ${String(r.tgname)}`),
          "the eleven triggers",
        ).toEqual(
          sorted(
            [
              trg(INVOICES, "subscription_invoices_number", "subscription_invoice_number", "INSERT", "BEFORE", "ROW"),
              trg(INVOICES, "subscription_invoices_guard", "subscription_invoice_guard", "UPDATE", "BEFORE", "ROW"),
              trg(INVOICES, "subscription_invoices_lines_sum", "subscription_invoice_lines_sum", "INSERT", "AFTER", "ROW", true),
              trg(INVOICES, "subscription_invoices_no_delete", "subscription_invoice_refuse", "DELETE", "BEFORE", "ROW"),
              trg(INVOICES, "subscription_invoices_no_truncate", "subscription_invoice_refuse", "TRUNCATE", "BEFORE", "STATEMENT"),
              trg(LINES, "subscription_invoice_lines_sum", "subscription_invoice_lines_sum", "INSERT", "AFTER", "ROW", true),
              trg(LINES, "subscription_invoice_lines_no_change", "subscription_invoice_refuse", "UPDATE OR DELETE", "BEFORE", "ROW"),
              trg(LINES, "subscription_invoice_lines_no_truncate", "subscription_invoice_refuse", "TRUNCATE", "BEFORE", "STATEMENT"),
              trg(ATTEMPTS, "subscription_invoice_attempts_guard", "subscription_invoice_attempt_guard", "UPDATE", "BEFORE", "ROW"),
              trg(ATTEMPTS, "subscription_invoice_attempts_no_delete", "subscription_invoice_refuse", "DELETE", "BEFORE", "ROW"),
              trg(ATTEMPTS, "subscription_invoice_attempts_no_truncate", "subscription_invoice_refuse", "TRUNCATE", "BEFORE", "STATEMENT"),
            ],
            (r) => `${r.tbl} ${r.tgname}`,
          ),
        );

        const functions = await db.query(
          `SELECT p.proname, p.prosecdef, p.provolatile::text AS volatility, l.lanname AS language,
                  (SELECT array_agg(c ORDER BY c) FROM unnest(p.proconfig) AS c) AS proconfig,
                  EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0) AS public_holds_execute,
                  has_function_privilege('mada_app', p.oid, 'EXECUTE') AS mada_app_may_execute
           FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
           WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'subscription\\_invoice%'`,
        );
        const invoker = (proname: string) => ({
          proname,
          prosecdef: false,
          volatility: "v",
          language: "plpgsql",
          proconfig: ["search_path=public, pg_temp"],
          public_holds_execute: false,
          mada_app_may_execute: false,
        });
        expect(
          sorted(functions, (r) => String(r.proname)),
          "the five subscription_invoice* functions, all SECURITY INVOKER",
        ).toEqual(
          sorted(
            [
              "subscription_invoice_attempt_guard",
              "subscription_invoice_guard",
              "subscription_invoice_lines_sum",
              "subscription_invoice_number",
              "subscription_invoice_refuse",
            ].map(invoker),
            (r) => r.proname,
          ),
        );

        expect(
          {
            [INVOICES]: await tableText(db, INVOICES),
            [LINES]: await tableText(db, LINES),
            [ATTEMPTS]: await tableText(db, ATTEMPTS),
          },
          "the three tables are empty",
        ).toEqual({ [INVOICES]: [], [LINES]: [], [ATTEMPTS]: [] });
      }),
    ONE_SERVER_MS,
  );

  it(
    "SI4: invoices are numbered 1, 2, 3 across clinics with the database clock and their lines stored as given; a supplied number or issued_at, a non-open status and an invoice with no lines are refused, with no gap after the failed one",
    () =>
      withCleanup(async (defer) => {
        // Done-when "numbering and the lines identity" (D2, D6). A template
        // copy, no server. On main the first INSERT fails 42P01.
        const db = await fixtureDb(defer, "si4");
        const t0 = await dbClock(db);
        const one = await issue(db, "c1", [seats(3, 29900)]);
        const two = await issue(db, "c2", [seats(2, 29900), proration(1, 29900, 10000)]);
        const three = await issue(db, "c1", [seats(3, 29900)]);
        const t1 = await dbClock(db);
        expect([one, two, three], "issued numbers").toEqual([1, 2, 3]);

        expect(
          await db.query(
            `SELECT number, clinic_id, status, paid_at, voided_at, void_reason,
                    (issued_at BETWEEN $1::timestamptz AND $2::timestamptz) AS in_window,
                    (issued_at >= coalesce(lag(issued_at) OVER (ORDER BY number), '-infinity'::timestamptz)) AS not_down,
                    (period_end = period_start + interval '1 month') AS month_long
             FROM subscription_invoices ORDER BY number`,
            [t0, t1],
          ),
          "the three invoices",
        ).toEqual(
          [
            [1, "c1"],
            [2, "c2"],
            [3, "c1"],
          ].map(([number, clinic_id]) => ({
            number,
            clinic_id,
            status: "open",
            paid_at: null,
            voided_at: null,
            void_reason: null,
            in_window: true,
            not_down: true,
            month_long: true,
          })),
        );
        expect(
          await db.query(
            `SELECT invoice_number, clinic_id, line_no, kind, description, quantity, unit_price_halalas, amount_halalas
             FROM subscription_invoice_lines ORDER BY invoice_number, line_no`,
          ),
          "every line is stored as given",
        ).toEqual([
          { invoice_number: 1, clinic_id: "c1", line_no: 1, kind: "seats", description: "مقاعد العيادة", quantity: 3, unit_price_halalas: 29900, amount_halalas: 89700 },
          { invoice_number: 2, clinic_id: "c2", line_no: 1, kind: "seats", description: "مقاعد العيادة", quantity: 2, unit_price_halalas: 29900, amount_halalas: 59800 },
          { invoice_number: 2, clinic_id: "c2", line_no: 2, kind: "proration", description: "مقاعد العيادة", quantity: 1, unit_price_halalas: 29900, amount_halalas: 10000 },
          { invoice_number: 3, clinic_id: "c1", line_no: 1, kind: "seats", description: "مقاعد العيادة", quantity: 3, unit_price_halalas: 29900, amount_halalas: 89700 },
        ]);

        // Negatives. The invoice with no lines fails at COMMIT.
        const noLines = async () => {
          const client = new pg.Client({ connectionString: db.ownerUrl });
          await client.connect();
          try {
            await client.query("BEGIN");
            const q = invoiceSql({ clinic_id: "c1" });
            await client.query(q.sql, q.params);
            await client.query("COMMIT");
          } catch (e) {
            await client.query("ROLLBACK").catch(() => {});
            throw e;
          } finally {
            await client.end();
          }
        };
        const run = (sql: string, params: unknown[]) => adminSW(db, sql, params);
        const withNumber = invoiceSql({ number: 50 });
        const withIssuedAt = invoiceSql({ issued_at: "2020-01-01T00:00:00Z" });
        const paid = invoiceSql({ status: "paid", paid_at: "2026-12-01T00:00:00Z" });
        expect(
          await refusals(db, {
            "a supplied number": () => run(withNumber.sql, withNumber.params),
            "a supplied issued_at": () => run(withIssuedAt.sql, withIssuedAt.params),
            "status paid with a paid_at": () => run(paid.sql, paid.params),
            "an invoice with no lines": async () => saidWith(await pgError(noLines)),
          }),
          "refused issues",
        ).toEqual(
          allRefused({
            "a supplied number": "55000",
            "a supplied issued_at": "55000",
            "status paid with a paid_at": "55000",
            "an invoice with no lines": "23514 subscription_invoices_lines_sum",
          }),
        );
        expect(await numbersOf(db), "the failed invoice is absent").toEqual([1, 2, 3]);
        expect(await issue(db, "c1", [seats(1, 29900)]), "the next issue takes the number that failed: no gap").toBe(4);
      }),
    ONE_SERVER_MS,
  );

  it(
    "SI5: concurrent issues wait on the advisory lock and take consecutive numbers, a rollback leaves no gap, 12 at once get the next 12, a stale REPEATABLE READ snapshot fails 23505, and without the lock the second issue collides",
    () =>
      withCleanup(async (defer) => {
        // Done-when "concurrent issues never collide or leave a gap" (D2). A
        // template copy, separate clients, no server. On main the first
        // INSERT fails 42P01.
        const db = await fixtureDb(defer, "si5");
        const waiting = { wait_event_type: "Lock", wait_event: "advisory" };

        // (a) A holds an uncommitted issue; B waits on the advisory lock.
        {
          const A = await adminClient(db, defer);
          const B = await adminClient(db, defer);
          await A.query("BEGIN");
          const nA = await issueOn(A, [seats(3, 29900)], { clinic_id: "c1" });
          await B.query("BEGIN");
          const bPid = await backendPid(B);
          const q = invoiceSql({ clinic_id: "c2" }, {}, "number");
          const bOutcome = startOn(B, q.sql, q.params);
          expect(await lockWait(db, bPid), "(a) B waits on the advisory lock").toEqual(waiting);
          await A.query("COMMIT");
          const b = await bOutcome;
          expect(b, "(a) B's insert goes through after A commits").toHaveProperty("rows");
          const nB = Number((b as { rows: Row[] }).rows[0].number);
          const l = lineSql({ invoice_number: nB, clinic_id: "c2" });
          await B.query(l.sql, l.params);
          await B.query("COMMIT");
          expect([nA, nB], "(a) numbers are n and n+1").toEqual([1, 2]);
        }

        // (b) The same, but A rolls back: B takes A's number; no gap.
        {
          const A = await adminClient(db, defer);
          const B = await adminClient(db, defer);
          await A.query("BEGIN");
          await issueOn(A, [seats(3, 29900)], { clinic_id: "c1" });
          await B.query("BEGIN");
          const bPid = await backendPid(B);
          const q = invoiceSql({ clinic_id: "c2" }, {}, "number");
          const bOutcome = startOn(B, q.sql, q.params);
          expect(await lockWait(db, bPid), "(b) B waits on the advisory lock").toEqual(waiting);
          await A.query("ROLLBACK");
          const b = await bOutcome;
          expect(b, "(b) B's insert goes through after A rolls back").toHaveProperty("rows");
          const nB = Number((b as { rows: Row[] }).rows[0].number);
          const l = lineSql({ invoice_number: nB, clinic_id: "c2" });
          await B.query(l.sql, l.params);
          await B.query("COMMIT");
          expect(nB, "(b) B gets the number A would have had").toBe(3);
          expect(await numbersOf(db), "(b) 1…3 with no gap").toEqual([1, 2, 3]);
        }

        // (c) 12 connections issue at once.
        {
          const before = (await numbersOf(db)).length;
          const numbers = await Promise.all(
            Array.from({ length: 12 }, async (_, i) => {
              const c = new pg.Client({ connectionString: db.ownerUrl });
              await c.connect();
              try {
                await c.query("BEGIN");
                const n = await issueOn(c, [seats(1, 29900)], { clinic_id: i % 2 === 0 ? "c1" : "c2", ...money(29900) });
                await c.query("COMMIT");
                return n;
              } catch (e) {
                await c.query("ROLLBACK").catch(() => {});
                throw e;
              } finally {
                await c.end();
              }
            }),
          );
          expect([...numbers].sort((x, y) => x - y), "(c) exactly the next 12 integers").toEqual(range(before + 1, before + 12));
          expect(await numbersOf(db), "(c) no gap").toEqual(range(1, before + 12));
        }

        // (d) B takes a REPEATABLE READ snapshot, then A issues and commits.
        {
          const top = Math.max(...(await numbersOf(db)));
          const B = await adminClient(db, defer);
          await B.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
          await B.query(`SELECT count(*) FROM subscription_invoices`);
          const nA = await issue(db, "c1", [seats(3, 29900)]);
          expect(nA, "(d) A issued the next number").toBe(top + 1);
          const aRow = await invoiceText(db, nA);
          const err = await pgError(() => issueOn(B, [seats(3, 29900)], { clinic_id: "c2" }));
          expect(saidWith(err), "(d) B's issue collides on the key").toBe("23505 subscription_invoices_pkey");
          await B.query("ROLLBACK");
          expect(await invoiceText(db, nA), "(d) A's row is unchanged").toEqual(aRow);
          expect(await numbersOf(db), "(d) nothing reused, no gap").toEqual(range(1, top + 1));
        }

        // (e) Control: without the lock B takes the same number and waits on A's uncommitted key.
        {
          const control = await fixtureDb(defer, "si5e");
          await control.query(
            `CREATE OR REPLACE FUNCTION subscription_invoice_number() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
             BEGIN
               NEW.number := coalesce((SELECT max(number) FROM public.subscription_invoices), 0) + 1;
               NEW.issued_at := clock_timestamp();
               RETURN NEW;
             END $$`,
          );
          const A = await adminClient(control, defer);
          const B = await adminClient(control, defer);
          await A.query("BEGIN");
          await issueOn(A, [seats(3, 29900)], { clinic_id: "c1" });
          await B.query("BEGIN");
          const bPid = await backendPid(B);
          const q = invoiceSql({ clinic_id: "c2" }, {}, "number");
          const bOutcome = startOn(B, q.sql, q.params);
          expect(await lockWait(control, bPid), "(e) without the lock B waits on A's key, not on an advisory lock").toEqual({
            wait_event_type: "Lock",
            wait_event: "transactionid",
          });
          await A.query("COMMIT");
          const b = await bOutcome;
          expect(
            "err" in b ? saidWith(b.err) : "ok",
            "(e) B fails with the same number once A commits",
          ).toBe("23505 subscription_invoices_pkey");
          await B.query("ROLLBACK");
        }
      }),
    ONE_SERVER_MS,
  );

  it(
    "SI6: a voided invoice keeps its number and row, no DELETE or TRUNCATE succeeds and no number can change, so the next issue gets max + 1; with the refusals dropped a number is reused",
    () =>
      withCleanup(async (defer) => {
        // Done-when "an issued number is never reused" (D2, D3). Template
        // copies, no server. On main the first INSERT fails 42P01.
        const seed = async (db: Db) => {
          await issueStandard(db, "c1");
          await issueStandard(db, "c2");
          await db.query(`UPDATE subscription_invoices SET status = 'void', voided_at = now(), void_reason = $1 WHERE number = 2`, [VOID_REASON]);
          const a = attemptSql({ invoice_number: 1 });
          await db.query(a.sql, a.params);
          return issueStandard(db, "c1");
        };
        const db = await fixtureDb(defer, "si6");
        expect(await seed(db), "setup: the next issue after the void gets max + 1").toBe(3);
        expect(
          await db.query(`SELECT number, clinic_id, status, void_reason FROM subscription_invoices ORDER BY number`),
          "the voided invoice keeps number 2 and its row",
        ).toEqual([
          { number: 1, clinic_id: "c1", status: "open", void_reason: null },
          { number: 2, clinic_id: "c2", status: "void", void_reason: VOID_REASON },
          { number: 3, clinic_id: "c1", status: "open", void_reason: null },
        ]);
        expect(await tableText(db, ATTEMPTS), "setup: the attempt is recorded").toHaveLength(1);

        // #143 (PR 143a-0b): 0031's subscription_bank_transfers references the attempts table, so a plain
        // TRUNCATE of it fails 0A000 before the trigger, like the invoices table; CASCADE still reaches the
        // trigger (55000). Red on main until 143a merges, by design.
        expect(
          await refusals(db, {
            "DELETE an invoice": () => adminS(db, `DELETE FROM subscription_invoices WHERE number = 3`),
            "DELETE a line": () => adminS(db, `DELETE FROM subscription_invoice_lines WHERE invoice_number = 1`),
            "DELETE the attempt": () => adminS(db, `DELETE FROM subscription_invoice_attempts WHERE invoice_number = 1`),
            "plain TRUNCATE of invoices": () => adminS(db, `TRUNCATE subscription_invoices`),
            "TRUNCATE invoices CASCADE": () => adminS(db, `TRUNCATE subscription_invoices CASCADE`),
            "TRUNCATE lines": () => adminS(db, `TRUNCATE subscription_invoice_lines`),
            "plain TRUNCATE of attempts": () => adminS(db, `TRUNCATE subscription_invoice_attempts`),
            "TRUNCATE attempts CASCADE": () => adminS(db, `TRUNCATE subscription_invoice_attempts CASCADE`),
            "UPDATE number to 99": () => adminS(db, `UPDATE subscription_invoices SET number = 99 WHERE number = 1`),
          }),
          "refused writes as admin",
        ).toEqual(
          allRefused({
            "DELETE an invoice": "55000",
            "DELETE a line": "55000",
            "DELETE the attempt": "55000",
            "plain TRUNCATE of invoices": "0A000",
            "TRUNCATE invoices CASCADE": "55000",
            "TRUNCATE lines": "55000",
            "plain TRUNCATE of attempts": "0A000",
            "TRUNCATE attempts CASCADE": "55000",
            "UPDATE number to 99": "55000",
          }),
        );

        // Control: with the delete refusals dropped, the highest invoice (its
        // lines first, then the invoice, in one transaction) can be deleted
        // and its number is issued again.
        const control = await fixtureDb(defer, "si6c");
        expect(await seed(control), "control: setup").toBe(3);
        await control.query(`DROP TRIGGER subscription_invoices_no_delete ON subscription_invoices`);
        await control.query(`DROP TRIGGER subscription_invoice_lines_no_change ON subscription_invoice_lines`);
        expect(
          saidWith(
            await pgError(() =>
              runTx(control.ownerUrl, {}, [
                `DELETE FROM subscription_invoice_lines WHERE invoice_number = 3`,
                `DELETE FROM subscription_invoices WHERE number = 3`,
              ]),
            ),
          ),
          "control: deleting the highest invoice",
        ).toBe("ok");
        expect(await issueStandard(control, "c1"), "control: the next issue reuses the deleted number").toBe(3);

        // With the lines and attempts TRUNCATE triggers dropped, CASCADE
        // still reaches the invoices trigger.
        const cascade = await fixtureDb(defer, "si6d");
        await seed(cascade);
        await cascade.query(`DROP TRIGGER subscription_invoice_lines_no_truncate ON subscription_invoice_lines`);
        await cascade.query(`DROP TRIGGER subscription_invoice_attempts_no_truncate ON subscription_invoice_attempts`);
        expect(
          await refusals(cascade, { "TRUNCATE invoices CASCADE": () => adminS(cascade, `TRUNCATE subscription_invoices CASCADE`) }),
          "the invoices trigger alone refuses TRUNCATE ... CASCADE",
        ).toEqual(allRefused({ "TRUNCATE invoices CASCADE": "55000" }));
      }),
    ONE_SERVER_MS,
  );

  it(
    "SI7: an open invoice is frozen except for its status columns, it becomes paid only with a succeeded attempt for exactly its total, a paid invoice can only be voided, a void is terminal, and a mistake is fixed by a new invoice",
    () =>
      withCleanup(async (defer) => {
        // Done-when "a paid invoice can't be edited" and "void and reissue"
        // (D3, D4, D5). Template copies, no server. On main the first INSERT
        // fails 42P01.
        const db = await fixtureDb(defer, "si7");
        const A = await issueStandard(db, "c1");
        const B = await issueStandard(db, "c1");
        expect([A, B], "setup: two open invoices of c1").toEqual([1, 2]);

        const frozen = (n: number): Record<string, () => Promise<string>> => {
          const set = (assignment: string) => () => adminS(db, `UPDATE subscription_invoices SET ${assignment} WHERE number = $1`, [n]);
          return {
            clinic_id: set(`clinic_id = 'c2'`),
            period_start: set(`period_start = period_start - interval '1 day'`),
            period_end: set(`period_end = period_end + interval '1 day'`),
            subtotal_halalas: set(`subtotal_halalas = subtotal_halalas + 1`),
            vat_rate_basis_points: set(`vat_rate_basis_points = vat_rate_basis_points + 1`),
            vat_halalas: set(`vat_halalas = vat_halalas + 1`),
            total_halalas: set(`total_halalas = total_halalas + 1`),
            issued_at: set(`issued_at = issued_at + interval '1 second'`),
          };
        };
        const frozenRefused = Object.fromEntries(Object.keys(frozen(A)).map((k) => [k, "55000"]));
        const extraLine = lineSql({ invoice_number: A, line_no: 2, ...seats(1, 29900) });

        // Open invoice.
        expect(
          await refusals(db, {
            ...frozen(A),
            "UPDATE a line": () => adminS(db, `UPDATE subscription_invoice_lines SET description = 'x' WHERE invoice_number = $1`, [A]),
            "DELETE a line": () => adminS(db, `DELETE FROM subscription_invoice_lines WHERE invoice_number = $1`, [A]),
            "a line added in a later transaction": () => adminSW(db, extraLine.sql, extraLine.params),
          }),
          "open invoice: refused writes",
        ).toEqual(
          allRefused({
            ...frozenRefused,
            "UPDATE a line": "55000",
            "DELETE a line": "55000",
            "a line added in a later transaction": "23514 subscription_invoices_lines_sum",
          }),
        );
        expect(await adminS(db, `UPDATE subscription_invoices SET status = status WHERE number = $1`, [A]), "open invoice: a no-op UPDATE").toBe("ok");

        // To paid.
        const markPaid = (n: number) => adminSW(db, `UPDATE subscription_invoices SET status = 'paid', paid_at = now() WHERE number = $1`, [n]);
        const stateBefore = await tablesText(db, [INVOICES, LINES]);
        const toPaid: Record<string, string> = {};
        toPaid["no attempt"] = await markPaid(A);
        await addAttempt(db, { invoice_number: A, status: "failed", failure_code: "declined" }, FINISHED);
        toPaid["only a failed attempt"] = await markPaid(A);
        await addAttempt(db, { invoice_number: A, status: "succeeded", reference: "SI7-SHORT", amount_halalas: 89699 }, FINISHED);
        toPaid["a succeeded attempt of total - 1"] = await markPaid(A);
        await addAttempt(db, { invoice_number: A, status: "pending", amount_halalas: 89700 });
        toPaid["only a pending attempt of exactly the total"] = await markPaid(A);
        await addAttempt(db, { invoice_number: B, status: "succeeded", reference: "SI7-OTHER", amount_halalas: 89700 }, FINISHED);
        toPaid["a succeeded attempt of the total on another invoice of the clinic"] = await markPaid(A);
        expect(toPaid, "to paid: refused").toEqual({
          "no attempt": "55000",
          "only a failed attempt": "55000",
          "a succeeded attempt of total - 1": "55000",
          "only a pending attempt of exactly the total": "55000",
          "a succeeded attempt of the total on another invoice of the clinic": "55000",
        });
        expect(await tablesText(db, [INVOICES, LINES]), "to paid: invoices and lines unchanged").toEqual(stateBefore);
        await addAttempt(db, { invoice_number: A, status: "succeeded", reference: "SI7-EXACT", amount_halalas: 89700 }, FINISHED);
        expect(await markPaid(A), "to paid: a succeeded attempt equal to the total").toBe("ok");
        expect(
          await db.query(`SELECT status, paid_at IS NOT NULL AS has_paid_at FROM subscription_invoices WHERE number = $1`, [A]),
          "to paid: the invoice is paid with a paid_at",
        ).toEqual([{ status: "paid", has_paid_at: true }]);

        // Paid invoice.
        expect(
          await refusals(db, {
            ...frozen(A),
            "status back to open": () => adminS(db, `UPDATE subscription_invoices SET status = 'open' WHERE number = $1`, [A]),
            "a paid_at change": () => adminS(db, `UPDATE subscription_invoices SET paid_at = paid_at + interval '1 day' WHERE number = $1`, [A]),
            "a line added": () => adminSW(db, extraLine.sql, extraLine.params),
          }),
          "paid invoice: refused writes",
        ).toEqual(
          allRefused({
            ...frozenRefused,
            "status back to open": "55000",
            "a paid_at change": "55000",
            "a line added": "23514 subscription_invoices_lines_sum",
          }),
        );
        expect(await adminS(db, `UPDATE subscription_invoices SET status = status WHERE number = $1`, [A]), "paid invoice: a no-op UPDATE").toBe("ok");
        const paidAt = (await db.query(`SELECT paid_at::text AS t FROM subscription_invoices WHERE number = $1`, [A]))[0].t;
        expect(
          await adminS(db, `UPDATE subscription_invoices SET status = 'void', voided_at = now(), void_reason = $2 WHERE number = $1`, [A, VOID_REASON]),
          "paid invoice: voided with a reason",
        ).toBe("ok");
        expect(
          await db.query(`SELECT status, paid_at::text AS paid_at, voided_at IS NOT NULL AS has_voided_at, void_reason FROM subscription_invoices WHERE number = $1`, [A]),
          "paid invoice: voiding keeps paid_at",
        ).toEqual([{ status: "void", paid_at: paidAt, has_voided_at: true, void_reason: VOID_REASON }]);

        // A void is terminal.
        expect(
          await refusals(db, {
            "void to open": () => adminS(db, `UPDATE subscription_invoices SET status = 'open' WHERE number = $1`, [A]),
            "void to paid": () => adminS(db, `UPDATE subscription_invoices SET status = 'paid' WHERE number = $1`, [A]),
            "a changed void reason": () => adminS(db, `UPDATE subscription_invoices SET void_reason = 'other' WHERE number = $1`, [A]),
          }),
          "void invoice: refused writes",
        ).toEqual(allRefused({ "void to open": "55000", "void to paid": "55000", "a changed void reason": "55000" }));

        // Void checks, on a new open invoice.
        const C = await issueStandard(db, "c1");
        const voidWith = (assignment: string, params: unknown[] = []) => () =>
          adminSW(db, `UPDATE subscription_invoices SET status = 'void', voided_at = now(), ${assignment} WHERE number = $1`, [C, ...params]);
        expect(
          await refusals(db, {
            "open to void with paid_at set": voidWith(`void_reason = $2, paid_at = now()`, [VOID_REASON]),
            "a NULL reason": voidWith(`void_reason = NULL`),
            "a blank reason": voidWith(`void_reason = $2`, ["  "]),
          }),
          "void checks",
        ).toEqual(
          allRefused({
            "open to void with paid_at set": "55000",
            "a NULL reason": "23514 subscription_invoices_state_check",
            "a blank reason": "23514 subscription_invoices_void_reason_check",
          }),
        );

        // Reissue: the same clinic and period gets the next number, and the voided invoice is untouched.
        const voidedBefore = await invoiceText(db, A);
        const period = (await db.query(`SELECT period_start::text AS s, period_end::text AS e FROM subscription_invoices WHERE number = $1`, [A]))[0];
        const D = await issue(db, "c1", [seats(3, 29900)], { period_start: period.s, period_end: period.e });
        expect(D, "reissue: the next number").toBe(C + 1);
        expect(
          await db.query(`SELECT period_start::text AS s, period_end::text AS e, status FROM subscription_invoices WHERE number = $1`, [D]),
          "reissue: same period, open",
        ).toEqual([{ s: period.s, e: period.e, status: "open" }]);
        expect(await invoiceText(db, A), "reissue: the voided invoice is unchanged").toEqual(voidedBefore);

        // Control: with the guard dropped, a paid invoice's period_end can be changed.
        const control = await fixtureDb(defer, "si7c");
        const n = await issueStandard(control, "c1");
        await addAttempt(control, { invoice_number: n, status: "succeeded", reference: "SI7C-1", amount_halalas: 89700 }, FINISHED);
        await control.query(`UPDATE subscription_invoices SET status = 'paid', paid_at = now() WHERE number = $1`, [n]);
        await control.query(`DROP TRIGGER subscription_invoices_guard ON subscription_invoices`);
        expect(
          await adminS(control, `UPDATE subscription_invoices SET period_end = period_end + interval '1 day' WHERE number = $1`, [n]),
          "control: the paid invoice's period_end update",
        ).toBe("ok");
      }),
    ONE_SERVER_MS,
  );

  it(
    "SI8: every amount identity holds in the database (line product, proration bound, line sum, VAT with half-up rounding, total, VAT held at 0), each refused case breaks exactly one rule, and a rate of 15% rounds half up when the rate check is dropped",
    () =>
      withCleanup(async (defer) => {
        // Done-when "amounts can't be inconsistent" (D6, D7). Template copies,
        // no server. On main the first INSERT fails 42P01. CHECKs are
        // reported in constraint-name order, so each case below breaks only
        // the rule it names.
        const db = await fixtureDb(defer, "si8");
        const std = money(89700);

        // Valid cases.
        expect(
          await issue(db, "c1", [seats(2, 29900), proration(2, 29900, 15000)], money(74800)),
          "valid: seats 2 × 29900 plus a proration of 15000, subtotal 74800",
        ).toBe(1);
        expect(await issue(db, "c1", [proration(2, 29900, 59800)], money(59800)), "valid: a proration equal to quantity × unit").toBe(2);

        const start = await dbClock(db);
        const issued = (lines: Vals[], inv: Vals = std) => async () => saidWith(await pgError(() => issue(db, "c1", lines, inv)));
        const line = (o: Vals): Vals => ({ ...seats(3, 29900), ...o });
        const amountCheck = "23514 subscription_invoice_lines_amount_check";
        expect(
          await refusals(db, {
            "seats 3 × 29900 = 89699": issued([seats(3, 29900, 89699)]),
            "proration 2 × 29900 = 59801": issued([proration(2, 29900, 59801)]),
            "seats amount 0": issued([seats(3, 29900, 0)]),
            "seats quantity 0": issued([seats(0, 29900, 89700)]),
            "seats unit 0": issued([seats(3, 0, 89700)]),
            "seats quantity -1, unit -29900, amount 29900": issued([seats(-1, -29900, 29900)]),
            "kind discount": issued([line({ kind: "discount" })]),
            "blank description": issued([line({ description: "  " })]),
            "line_no 0": issued([line({ line_no: 0 })]),
            "two lines with line_no 1": issued([line({ line_no: 1 }), line({ line_no: 1 })]),
            "a line of c2 on a c1 invoice": async () => said(await pgError(() => issue(db, "c1", [line({ clinic_id: "c2" })], std))),
            "subtotal 89701 with an 89700 line": issued([seats(3, 29900)], money(89701)),
            "subtotal 89699 with an 89700 line": issued([seats(3, 29900)], money(89699)),
            "rate 1500": issued([seats(3, 29900)], money(89700, 1500, 13455, 103155)),
            "VAT 1": issued([seats(3, 29900)], money(89700, 0, 1, 89701)),
            "total 89701": issued([seats(3, 29900)], money(89700, 0, 0, 89701)),
            "subtotal 0": issued([seats(3, 29900)], money(0)),
            "period_end = period_start": issued([seats(3, 29900)], { ...std, period_start: start, period_end: start }),
            "subtotal '100.5'": issued([seats(3, 29900)], { ...std, subtotal_halalas: "100.5" }),
          }),
          "refused cases, one rule each",
        ).toEqual(
          allRefused({
            "seats 3 × 29900 = 89699": amountCheck,
            "proration 2 × 29900 = 59801": amountCheck,
            "seats amount 0": amountCheck,
            "seats quantity 0": amountCheck,
            "seats unit 0": amountCheck,
            "seats quantity -1, unit -29900, amount 29900": "23514 subscription_invoice_lines_quantity_check",
            "kind discount": "23514 subscription_invoice_lines_kind_check",
            "blank description": "23514 subscription_invoice_lines_description_check",
            "line_no 0": "23514 subscription_invoice_lines_line_no_check",
            "two lines with line_no 1": "23505 subscription_invoice_lines_pkey",
            "a line of c2 on a c1 invoice": "23503",
            "subtotal 89701 with an 89700 line": "23514 subscription_invoices_lines_sum",
            "subtotal 89699 with an 89700 line": "23514 subscription_invoices_lines_sum",
            "rate 1500": "23514 subscription_invoices_vat_rate_check",
            "VAT 1": "23514 subscription_invoices_vat_check",
            "total 89701": "23514 subscription_invoices_total_check",
            "subtotal 0": "23514 subscription_invoices_subtotal_check",
            "period_end = period_start": "23514 subscription_invoices_period_check",
            "subtotal '100.5'": "22P02",
          }),
        );
        expect(await numbersOf(db), "only the two valid invoices were issued, with no gap").toEqual([1, 2]);

        // Rounding control: with the rate check dropped, 15% rounds half up.
        const control = await fixtureDb(defer, "si8c");
        await control.query(`ALTER TABLE subscription_invoices DROP CONSTRAINT subscription_invoices_vat_rate_check`);
        const at15 = (lines: Vals[], inv: Vals) => pgError(() => issue(control, "c1", lines, inv));
        expect(saidWith(await at15([seats(1, 30)], money(30, 1500, 5, 35))), "control: 30 at 15% has VAT 5 (4.5 rounds up)").toBe("ok");
        expect(saidWith(await at15([seats(1, 30)], money(30, 1500, 4, 34))), "control: VAT 4 is refused (not floor, not half-even)").toBe(
          "23514 subscription_invoices_vat_check",
        );
        expect(
          saidWith(await at15([seats(3, 29900)], money(89700, 1500, 13455, 103155))),
          "control: the standard invoice at 15% with VAT 13455 and total 103155",
        ).toBe("ok");
      }),
    ONE_SERVER_MS,
  );

  it(
    "SI9: an attempt goes pending to succeeded or failed once and is then frozen, its reference is set at most once, a payment can't be recorded twice, and every attempt rule is a CHECK or a key",
    () =>
      withCleanup(async (defer) => {
        // Done-when "attempts are recorded once and kept" (D8). A template
        // copy, no server. On main the first INSERT fails 42P01.
        const db = await fixtureDb(defer, "si9");
        const one = await issueStandard(db, "c1");
        const two = await issueStandard(db, "c1");
        const three = await issueStandard(db, "c2");
        await db.query(`UPDATE subscription_invoices SET status = 'void', voided_at = now(), void_reason = $1 WHERE number = $2`, [VOID_REASON, two]);
        expect([one, two, three], "setup: invoices 1 and 2 of c1 (2 void) and 3 of c2").toEqual([1, 2, 3]);

        // Valid.
        const pending = await addAttempt(db, { invoice_number: one });
        expect(
          await db.query(`SELECT status, reference, finished_at IS NULL AS open FROM subscription_invoice_attempts WHERE id = $1`, [pending]),
          "valid: a pending card attempt with a NULL reference",
        ).toEqual([{ status: "pending", reference: null, open: true }]);
        expect(
          await adminS(
            db,
            `UPDATE subscription_invoice_attempts SET status = 'succeeded', reference = 'PAY-1', finished_at = now() WHERE id = $1`,
            [pending],
          ),
          "valid: then succeeded, with a reference and finished_at",
        ).toBe("ok");
        const failed = await addAttempt(
          db,
          { invoice_number: one, method: "bank_transfer", reference: "BT-1", status: "failed", failure_code: "rejected" },
          FINISHED,
        );
        const onVoid = await addAttempt(db, { invoice_number: two, reference: "PAY-VOID", status: "succeeded" }, FINISHED);
        expect([pending, failed, onVoid].every((id) => id > 0), "valid: a failed bank-transfer attempt, and an attempt on a void invoice").toBe(true);
        const live = await addAttempt(db, { invoice_number: one, reference: "PEND-1" });

        const insert = (values: Vals, raw: Record<string, string> = {}) => {
          const q = attemptSql(values, raw);
          return adminSW(db, q.sql, q.params);
        };
        const update = (id: number, assignment: string) => () =>
          adminS(db, `UPDATE subscription_invoice_attempts SET ${assignment} WHERE id = $1`, [id]);
        const state = (name: string) => `23514 subscription_invoice_attempts_${name}`;
        expect(
          await refusals(db, {
            "a final attempt: status": update(pending, `status = 'failed'`),
            "a final attempt: reference": update(pending, `reference = 'PAY-9'`),
            "a final attempt: finished_at": update(pending, `finished_at = finished_at + interval '1 second'`),
            "a failed attempt: failure_code": update(failed, `failure_code = 'other'`),
            "a reference changed once set": update(live, `reference = 'PEND-2'`),
            "a pending attempt: amount": update(live, `amount_halalas = amount_halalas + 1`),
            "a pending attempt: method": update(live, `method = 'bank_transfer'`),
            "a pending attempt: invoice": update(live, `invoice_number = ${two}`),
            "succeeded with no reference": () => insert({ status: "succeeded" }, FINISHED),
            "a duplicate (method, reference)": () => insert({ reference: "PAY-1" }),
            "amount 0": () => insert({ amount_halalas: 0 }),
            "method cash": () => insert({ method: "cash" }),
            "failure_code on succeeded": () => insert({ status: "succeeded", reference: "PAY-FC", failure_code: "x" }, FINISHED),
            "pending with finished_at": () => insert({}, FINISHED),
            "finished_at before started_at": () => insert({ status: "failed" }, { finished_at: "now() - interval '1 second'" }),
            "another clinic's invoice": () => insert({ invoice_number: one, clinic_id: "c2" }),
          }),
          "refused writes",
        ).toEqual(
          allRefused({
            "a final attempt: status": "55000",
            "a final attempt: reference": "55000",
            "a final attempt: finished_at": "55000",
            "a failed attempt: failure_code": "55000",
            "a reference changed once set": "55000",
            "a pending attempt: amount": "55000",
            "a pending attempt: method": "55000",
            "a pending attempt: invoice": "55000",
            "succeeded with no reference": state("state_check"),
            "a duplicate (method, reference)": "23505 subscription_invoice_attempts_method_reference_key",
            "amount 0": state("amount_check"),
            "method cash": state("method_check"),
            "failure_code on succeeded": state("state_check"),
            "pending with finished_at": state("state_check"),
            "finished_at before started_at": state("finished_check"),
            "another clinic's invoice": "23503 subscription_invoice_attempts_invoice_fkey",
          }),
        );
      }),
    ONE_SERVER_MS,
  );

  it(
    "SI10: mada_app reads only its clinic's invoices and lines, can write nothing and read no attempt, may execute no function that writes them, a later definer function can still issue for it, and each control (invoker, USING (true), an UPDATE grant) fails the way the spec says",
    () =>
      withCleanup(async (defer) => {
        // Done-when "the app role sees only its clinic and writes nothing"
        // (D9, D10, D11). Template copies, no server. On main the first
        // INSERT fails 42P01.
        const db = await fixtureDb(defer, "si10");
        await issue(db, "c1", [seats(3, 29900), proration(1, 29900, 10000)], money(99700));
        await issueStandard(db, "c2");
        await issueStandard(db, "c1");
        const a0 = attemptSql({ invoice_number: 1 });
        await db.query(a0.sql, a0.params);

        // Reads as mada_app.
        const read = (clinic: string | undefined, sql: string) => asApp(db, clinic === undefined ? {} : { clinic }, [sql]);
        const invoiceNumbers = `SELECT number FROM subscription_invoices ORDER BY number`;
        const lineKeys = `SELECT invoice_number, clinic_id, line_no FROM subscription_invoice_lines ORDER BY invoice_number, line_no`;
        expect(
          {
            "c1 invoices": await read("c1", invoiceNumbers),
            "c1 lines": await read("c1", lineKeys),
            "c2 invoices": await read("c2", invoiceNumbers),
            "c2 lines": await read("c2", lineKeys),
            "no context, invoices": await read(undefined, invoiceNumbers),
            "no context, lines": await read(undefined, lineKeys),
            "c1 asking for c2": await read("c1", `SELECT number FROM subscription_invoices WHERE clinic_id = 'c2'`),
            "attempts": await read("c1", `SELECT id FROM subscription_invoice_attempts`),
          },
          "reads as mada_app",
        ).toEqual({
          "c1 invoices": { rows: [{ number: 1 }, { number: 3 }] },
          "c1 lines": {
            rows: [
              { invoice_number: 1, clinic_id: "c1", line_no: 1 },
              { invoice_number: 1, clinic_id: "c1", line_no: 2 },
              { invoice_number: 3, clinic_id: "c1", line_no: 1 },
            ],
          },
          "c2 invoices": { rows: [{ number: 2 }] },
          "c2 lines": { rows: [{ invoice_number: 2, clinic_id: "c2", line_no: 1 }] },
          "no context, invoices": { rows: [] },
          "no context, lines": { rows: [] },
          "c1 asking for c2": { rows: [] },
          attempts: { code: "42501" },
        });

        // Writes as mada_app, with c1's context.
        const before = await invoiceState(db);
        const inv = invoiceSql({ clinic_id: "c1" });
        const line = lineSql({ invoice_number: 1, line_no: 9 });
        const att = attemptSql({ invoice_number: 1 });
        const write = (sql: string, params?: unknown[]) => asApp(db, { clinic: "c1" }, [{ sql, params }]);
        expect(
          {
            "INSERT invoice": await write(inv.sql, inv.params),
            "UPDATE invoice": await write(`UPDATE subscription_invoices SET status = status WHERE clinic_id = 'c1'`),
            "DELETE invoice": await write(`DELETE FROM subscription_invoices WHERE clinic_id = 'c1'`),
            "TRUNCATE invoices": await write(`TRUNCATE subscription_invoices`),
            "INSERT line": await write(line.sql, line.params),
            "UPDATE line": await write(`UPDATE subscription_invoice_lines SET description = description WHERE clinic_id = 'c1'`),
            "DELETE line": await write(`DELETE FROM subscription_invoice_lines WHERE clinic_id = 'c1'`),
            "TRUNCATE lines": await write(`TRUNCATE subscription_invoice_lines`),
            "INSERT attempt": await write(att.sql, att.params),
            "UPDATE attempt": await write(`UPDATE subscription_invoice_attempts SET status = status WHERE clinic_id = 'c1'`),
            "DELETE attempt": await write(`DELETE FROM subscription_invoice_attempts WHERE clinic_id = 'c1'`),
            "TRUNCATE attempts": await write(`TRUNCATE subscription_invoice_attempts`),
            "DISABLE TRIGGER": await write(`ALTER TABLE subscription_invoices DISABLE TRIGGER subscription_invoices_guard`),
          },
          "writes as mada_app",
        ).toEqual(Object.fromEntries(
          [
            "INSERT invoice",
            "UPDATE invoice",
            "DELETE invoice",
            "TRUNCATE invoices",
            "INSERT line",
            "UPDATE line",
            "DELETE line",
            "TRUNCATE lines",
            "INSERT attempt",
            "UPDATE attempt",
            "DELETE attempt",
            "TRUNCATE attempts",
            "DISABLE TRIGGER",
          ].map((k) => [k, { code: "42501" }]),
        ));
        expect(await invoiceState(db), "the three tables are unchanged").toEqual(before);

        // The privilege matrix.
        const privileges = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
        const matrix = Object.fromEntries(
          await Promise.all(
            INVOICE_TABLES.map(async (t) => [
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
        expect(matrix, "has_table_privilege for mada_app").toEqual({ [INVOICES]: ["SELECT"], [LINES]: ["SELECT"], [ATTEMPTS]: [] });

        // Functions: none that mada_app may execute writes to these tables.
        // #138 (PR 138a-0): 0023's checkout_declined, checkout_paid and checkout_record
        // write the attempts, invoices and lines; red on main until 138a merges, by design.
        // #139 (PR 139a-0): 0024's renewal_begin, renewal_declined and renewal_paid write them
        // too; red on main until 139a merges, by design.
        // #140 (PR 140b-0): so does 0026's renewal_pay_record (it inserts an attempt); red on main until 140b merges, by design.
        expect(await appWriters(db), "functions mada_app may execute that write to the new tables").toEqual([
          "checkout_declined",
          "checkout_paid",
          "checkout_record",
          // #141 (PR 141b-0): plan_change_record writes the change invoice: red
          // on main until 141b merges, by design.
          "plan_change_record",
          "renewal_begin",
          "renewal_declined",
          "renewal_paid",
          "renewal_pay_record",
        ]);
        const planted = `CREATE FUNCTION f() RETURNS void AS $$ BEGIN INSERT INTO public.subscription_invoice_lines VALUES (1); END $$`;
        expect(
          [WRITES_INVOICES.test(planted), WRITES_INVOICES.test(planted.toUpperCase()), WRITES_INVOICES.test("SELECT 1 FROM subscription_invoices")],
          "control: a planted write matches, in upper case too, and a SELECT doesn't",
        ).toEqual([true, true, false]);

        // The later billing path, on a copy: a SECURITY DEFINER function
        // owned by a BYPASSRLS role that owns the three tables, granted to
        // mada_app.
        const billingPath = async (tag: string) => {
          const adminUrl = testDatabaseUrl();
          const role = `mada_test_billing_${randomBytes(4).toString("hex")}`;
          await runOn(adminUrl, `CREATE ROLE ${role} NOLOGIN NOSUPERUSER BYPASSRLS`);
          defer(() => runOn(adminUrl, `DROP ROLE IF EXISTS ${role}`));
          const copy = await fixtureDb(defer, tag);
          await issue(copy, "c1", [seats(3, 29900), proration(1, 29900, 10000)], money(99700));
          await issueStandard(copy, "c2");
          await issueStandard(copy, "c1");
          for (const t of INVOICE_TABLES) await copy.query(`ALTER TABLE ${t} OWNER TO ${role}`);
          await copy.query(
            `CREATE FUNCTION public.test_issue(p_clinic text) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
             DECLARE n integer;
             BEGIN
               INSERT INTO public.subscription_invoices(clinic_id, period_start, period_end, subtotal_halalas, vat_rate_basis_points, vat_halalas, total_halalas, status)
                 VALUES (p_clinic, now(), now() + interval '1 month', 89700, 0, 0, 89700, 'open') RETURNING number INTO n;
               INSERT INTO public.subscription_invoice_lines(invoice_number, clinic_id, line_no, kind, description, quantity, unit_price_halalas, amount_halalas)
                 VALUES (n, p_clinic, 1, 'seats', 'مقاعد العيادة', 3, 29900, 89700);
               RETURN n;
             END $$`,
          );
          await copy.query(`ALTER FUNCTION public.test_issue(text) OWNER TO ${role}`);
          await copy.query(`REVOKE EXECUTE ON FUNCTION public.test_issue(text) FROM PUBLIC`);
          await copy.query(`GRANT EXECUTE ON FUNCTION public.test_issue(text) TO mada_app`);
          return copy;
        };
        const callIssue = (copy: Db) => asApp(copy, {}, [{ sql: `SELECT public.test_issue($1) AS n`, params: ["c2"] }]);

        const billing = await billingPath("si10b");
        expect(await callIssue(billing), "billing path: mada_app, with no clinic context, issues for c2 and commits").toEqual({ rows: [{ n: 4 }] });
        expect(
          await billing.query(
            `SELECT i.number, i.clinic_id, (SELECT count(*) FROM subscription_invoice_lines l WHERE l.invoice_number = i.number)::int AS lines
             FROM subscription_invoices i WHERE i.number = 4`,
          ),
          "billing path: the invoice and its line are stored",
        ).toEqual([{ number: 4, clinic_id: "c2", lines: 1 }]);
        // #138 (PR 138a-0): the three checkout writers of 0023 are flagged too; red on main until 138a merges, by design.
        // #139 (PR 139a-0): so are the three renewal writers of 0024; red on main until 139a merges, by design.
        // #140 (PR 140b-0): and so is 0026's renewal_pay_record; red on main until 140b merges, by design.
        expect(await appWriters(billing), "billing path: the source check flags test_issue").toEqual([
          "checkout_declined",
          "checkout_paid",
          "checkout_record",
          // #141 (PR 141b-0): plan_change_record writes the change invoice: red
          // on main until 141b merges, by design.
          "plan_change_record",
          "renewal_begin",
          "renewal_declined",
          "renewal_paid",
          "renewal_pay_record",
          "test_issue",
        ]);

        // Control: as SECURITY INVOKER the same call is refused, and nothing is stored.
        const invoker = await billingPath("si10i");
        await invoker.query(`ALTER FUNCTION public.test_issue(text) SECURITY INVOKER`);
        const invokerBefore = await invoiceState(invoker);
        expect(await callIssue(invoker), "control: test_issue made SECURITY INVOKER").toEqual({ code: "42501" });
        expect(await invoiceState(invoker), "control: nothing is stored").toEqual(invokerBefore);

        // Control: with the policy replaced by USING (true), c1's context sees c2's invoice.
        const open = await fixtureDb(defer, "si10p");
        await issueStandard(open, "c1");
        await issueStandard(open, "c2");
        await open.query(`DROP POLICY clinic_isolation ON subscription_invoices`);
        await open.query(`CREATE POLICY clinic_isolation ON subscription_invoices FOR ALL USING (true)`);
        expect(
          await asApp(open, { clinic: "c1" }, [`SELECT number FROM subscription_invoices ORDER BY number`]),
          "control: the policy with USING (true)",
        ).toEqual({ rows: [{ number: 1 }, { number: 2 }] });

        // Control: with an UPDATE grant, mada_app voids c1's invoice, so the refusal comes from the grant.
        const granted = await fixtureDb(defer, "si10g");
        await issueStandard(granted, "c1");
        await granted.query(`GRANT UPDATE ON subscription_invoices TO mada_app`);
        expect(
          await asApp(granted, { clinic: "c1" }, [
            { sql: `UPDATE subscription_invoices SET status = 'void', voided_at = now(), void_reason = $1 WHERE number = 1`, params: [VOID_REASON] },
          ]),
          "control: mada_app updates with the grant",
        ).toEqual({ rows: [] });
        expect(
          await granted.query(`SELECT status FROM subscription_invoices WHERE number = 1`),
          "control: the invoice is void",
        ).toEqual([{ status: "void" }]);
      }),
    ONE_SERVER_MS,
  );
});
