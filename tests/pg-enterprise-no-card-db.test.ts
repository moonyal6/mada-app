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
// T14–T19 of #143 (Enterprise invoices paid by bank transfer), part 143b-0:
// the database half of "an enterprise clinic is never charged by card",
// written before the implementation, in a separate session, from the approved
// spec (v2). PR 143b-0 ships them with no migration, so T14 to T18 are red on
// main by design, until 143b merges migrations/0032_enterprise_no_card.sql. T19
// is green on main and after: it guards the paths 0032 leaves alone. T20 (the
// HTTP half) is in pg-enterprise-no-card-api.test.ts. The edits are E1′ in
// pg-migrations (the ledger gains 0032, "thirty-two"), E2′ in pg-clinic-schema
// (S1's ledger), E3 in pg-charge-attempt-method-db (T2 reads a database with
// 0001–0030, not the template) and E4 in pg-renewals-db (T3's rh is enterprise
// and no longer listed), each marked "#143 (PR 143b-0)".
//
// What 0032 builds: nothing but three replaced functions, each its 0030 text
// plus one insertion. renewal_due leaves out an enterprise clinic;
// renewal_begin answers not_due for one (writing nothing); checkout_begin
// answers not_allowed for an enterprise clinic and for a clinic with an open
// bank invoice.
//
// What each does on main, where 0032 doesn't exist (main has 0031):
//  - T14: the 0001–0031 control passes, then reading 0032_enterprise_no_card.sql
//    gives ENOENT, not "applied" in (a) and not P0001 in (c).
//  - T15: the control (each anchor occurs once in 0030's text) passes, then the
//    three bodies are 0030's, not 0030's plus the insertion.
//  - T16: the first renewal_due answer is ["ke", "kc"] (sorted: kc, ke), not
//    ["kc"]: ke, the enterprise clinic, is listed.
//  - T17: the first renewal_due after the job is ["ke", "kn"], not ["kn"], and
//    renewal_begin('ke') would charge its saved card.
//  - T18: (a) checkout_begin answers ready for the read_only enterprise clinic
//    ke, not not_allowed; (b) answers ready for kt with an open bank invoice.
//    The control (kt before it has an invoice) and (c) pass.
//  - T19: green on main. Its controls pass too: a clinic on clinic v2 does get
//    a plan change, a cancellation state and a renewal payment, so the guards
//    discriminate.
//
// "Admin" is the harness's admin URL (`db.query`, `db.ownerUrl`), a superuser.
// "As mada_app" is `db.url`. The renewal functions and the checkout functions
// run as mada_app, as the app does. The tests import no app code except the
// subscription job (T17: `runSubscriptionJob`, the script's own module): every
// other call goes through SQL. Every case runs in its own copy of one migrated
// template database, holding only the clinics that case names, the plan seed
// and the migration's comped c1 (T14 builds its databases from the files).
// Plans are seeded as in 199's worldDb: individual v1, clinic v1 (retired),
// clinic v2, enterprise v1 active (1–9999 seats, price 50000). Where "nothing
// is written", the check is `noWrite`, a diff of every row of every table
// before and after. The helpers are copied from pg-bank-transfer-db.test.ts
// and pg-charge-attempt-method-db.test.ts; nothing is shared.
//
// The clock. `setClock(db, iso)` replaces public.billing_now() as admin in
// that case's own database copy, and accepts only past instants. The renewal
// date is E = 2026-02-28T21:00:00Z; D(n, extra) is E + n x 24 h plus `extra`.
// The retry windows are D(1), D(3) and D(7); the grace ends at D(14).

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

const BY = "المؤسس";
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

const urlOf = (pay: string) => `https://pay.example.test/h/${pay}`;
const newToken = () => `tok_test_${randomBytes(6).toString("hex")}`;

/** `checkout_paid` as mada_app with no clinic context: its text answer. */
async function cardPaid(db: Db, pay: string, amount: number): Promise<string> {
  return (
    await runTx(db.url, {}, [
      { sql: `SELECT public.checkout_paid($1, $2, $3, 'visa', '1111', 12, 2030) AS r`, params: [pay, amount, newToken()] },
    ])
  )[0].r as string;
}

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

/* ─── The migration and its three bodies ───────────────────────────────── */

const MIGRATION = "0032_enterprise_no_card.sql";
/** 0001–0031: what is applied before 0032. */
const BEFORE_0032 = [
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
  "0031_bank_transfers.sql",
];

/** The file that holds the three functions' latest definition before 0032. */
const SOURCE = "0030_charge_attempt_method.sql";
const NAMES = ["checkout_begin", "renewal_begin", "renewal_due"] as const;
type Name = (typeof NAMES)[number];

/**
 * D7's three insertions: the line (or block) in the 0030 text that each goes
 * after, and the text inserted directly after it. Nothing else changes.
 */
const INSERTIONS: Record<Name, { anchor: string; inserted: string }> = {
  renewal_due: {
    anchor: "    AND s.current_period_end <= public.billing_now()",
    inserted: "\n    AND s.plan_code IS DISTINCT FROM 'enterprise'",
  },
  renewal_begin: {
    anchor: "     OR v_sub.current_period_end IS NULL",
    inserted: "\n     OR v_sub.plan_code IS NOT DISTINCT FROM 'enterprise'",
  },
  checkout_begin: {
    anchor: "  IF v_status IS NULL OR v_status NOT IN ('trialing', 'comped', 'read_only') THEN\n    RETURN jsonb_build_object('result', 'not_allowed');\n  END IF;",
    inserted: [
      "",
      "",
      "  IF EXISTS (",
      "    SELECT 1 FROM public.subscriptions s",
      "    WHERE s.clinic_id = p_clinic_id AND s.plan_code = 'enterprise'",
      "  ) OR EXISTS (",
      "    SELECT 1",
      "    FROM public.subscription_bank_invoices b",
      "    JOIN public.subscription_invoices i ON i.number = b.invoice_number AND i.clinic_id = b.clinic_id",
      "    WHERE b.clinic_id = p_clinic_id AND i.status = 'open'",
      "  ) THEN",
      "    RETURN jsonb_build_object('result', 'not_allowed');",
      "  END IF;",
    ].join("\n"),
  },
};

/** 0030's body of `name`, as the catalog holds it (with the newline before `$$`). */
const bodyIn0030 = (name: Name) => functionBody(SOURCE, name) + "\n";

/** 0030's body of `name` with exactly its D7 insertion applied at its anchor. */
function bodyWithInsertion(name: Name): string {
  const { anchor, inserted } = INSERTIONS[name];
  return bodyIn0030(name).replace(anchor, () => anchor + inserted);
}

const BODIES_0030 = Object.fromEntries(NAMES.map((n) => [n, bodyIn0030(n)]));
const BODIES_0032 = () => Object.fromEntries(NAMES.map((n) => [n, bodyWithInsertion(n)]));

/** The three functions' bodies, as the catalog holds them. */
async function bodiesOf(db: Db): Promise<Record<string, string>> {
  const rows = await db.query(
    `SELECT proname, prosrc FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = ANY($1::text[]) ORDER BY 1`,
    [NAMES],
  );
  return Object.fromEntries(rows.map((r) => [r.proname as string, r.prosrc as string]));
}

/* ─── Calling the functions ────────────────────────────────────────────── */

const dueR = (db: Db) => callApp(db, `SELECT public.renewal_due() AS r`) as Promise<string[]>;
const beginR = (db: Db, clinic: string | null) => callApp(db, `SELECT public.renewal_begin($1::text) AS r`, [clinic]) as Promise<Answer>;
const declinedR = (db: Db, attempt: number | null, pay: string | null, code: string | null) =>
  callApp(db, `SELECT public.renewal_declined($1::bigint, $2::text, $3::text) AS r`, [attempt, pay, code]) as Promise<string>;

type Charge = { result: "charge"; attempt_id: number; idempotency_key: string; amount_halalas: number; description: string; token: string; invoice_number: number };

/** `renewal_begin`, which must answer `charge`. */
async function charged(db: Db, clinic: string): Promise<Charge> {
  const r = await beginR(db, clinic);
  if (r.result !== "charge") throw new Error(`renewal_begin(${clinic}) answered ${JSON.stringify(r)}`);
  return r as unknown as Charge;
}

/** `checkout_begin` as mada_app in the clinic's context. */
async function coBegin(db: Db, clinic: string, plan = "clinic", seats = 3): Promise<Answer> {
  return (await runTx(db.url, { clinic }, [{ sql: `SELECT public.checkout_begin($1, $2, $3, $4) AS r`, params: [clinic, ownerOf(clinic), plan, seats] }]))[0].r as Answer;
}

/** `checkout_record` as mada_app in the clinic's context, for clinic v2. */
async function coRecord(db: Db, clinic: string, seats = 3): Promise<Answer> {
  const pay = newPayment();
  return (
    await runTx(db.url, { clinic }, [
      { sql: `SELECT public.checkout_record($1, $2, 'clinic', 2, $3, $4, $5) AS r`, params: [clinic, ownerOf(clinic), seats, pay, urlOf(pay)] },
    ])
  )[0].r as Answer;
}

/** One call as mada_app in the clinic's context: the `r` column. */
async function callIn(db: Db, clinic: string, sql: string, params: unknown[]): Promise<Answer> {
  return (await runTx(db.url, { clinic }, [{ sql, params }]))[0].r as Answer;
}

/** The subscription job at `now`, as admin: what it changed, what failed, what it reported. */
type JobResult = { changed: { clinicId: string; from: string; to: string }[]; failed: { clinicId: string; code: string | null }[] };
type Job = {
  runSubscriptionJob: (options: {
    connectionString: string;
    now: Date;
    report: (error: unknown, context: { clinicId: string | null }) => void | Promise<void>;
  }) => Promise<JobResult>;
};
const JOB_URL = pathToFileURL(path.join(ROOT, "scripts", "subscription-job.mjs")).href;

async function jobAt(db: Db, now: string) {
  const job = (await import(JOB_URL)) as Job;
  const reports: unknown[] = [];
  const result = await job.runSubscriptionJob({
    connectionString: db.ownerUrl,
    now: new Date(Date.parse(now)),
    report: (error) => {
      reports.push(error);
    },
  });
  return { result, reports };
}

/** A clinic on clinic v2 with 3 seats, due at E, with a token (kc) or without (kn). */
const dueAtE = (id: string, extra: Partial<Seed> = {}): Seed => active(id, { seats: 3, end: at(E_ISO), ...extra });

/** The renewal rows and attempts of one clinic. */
async function renewalState(db: Db, clinic: string) {
  return {
    renewals: Number((await db.query(`SELECT count(*)::int AS n FROM subscription_renewals WHERE clinic_id = $1`, [clinic]))[0].n),
    invoices: Number((await db.query(`SELECT count(*)::int AS n FROM subscription_invoices WHERE clinic_id = $1`, [clinic]))[0].n),
    attempts: Number((await db.query(`SELECT count(*)::int AS n FROM subscription_invoice_attempts WHERE clinic_id = $1`, [clinic]))[0].n),
  };
}

const tokenRowsOf = async (db: Db, clinic: string) =>
  (await db.query(`SELECT x::text AS r FROM subscription_card_tokens x WHERE clinic_id = $1`, [clinic])).map((r) => String(r.r));

/** An admin void of an open invoice. */
const voidInvoice = (db: Db, number: number) =>
  db.query(`UPDATE subscription_invoices SET status = 'void', voided_at = now(), void_reason = 'مصحح من الاختبار' WHERE number = $1`, [number]);

/* ─── The tests ────────────────────────────────────────────────────────── */

describe("an enterprise clinic never reaches the card paths (#143, 143b-0)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "T14: 0032_enterprise_no_card.sql under a NOSUPERUSER BYPASSRLS owner applies after 0001–0031 and replaces three bodies with its own; under an owner without BYPASSRLS it fails P0001 naming the role and leaves the three bodies as 0030's",
    () =>
      withCleanup(async (defer) => {
        // The guard. No server. On main (a) gives ENOENT, not "applied", and
        // (c) gives ENOENT, not P0001.

        // (a) A BYPASSRLS owner that isn't a superuser: 0001–0031 (control), then 0032.
        const a = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(a.url, BEFORE_0032), `(a) control: 0001–0031 as ${a.role}`).toEqual(applied(BEFORE_0032));
        expect(await bodiesOf(a.db), "(a) control: the three bodies are 0030's").toEqual(BODIES_0030);
        expect(await applyEach(a.url, [MIGRATION]), `(a) ${MIGRATION} as ${a.role}`).toEqual(applied([MIGRATION]));
        expect(await bodiesOf(a.db), "(b) the three bodies are 0030's with the insertions").toEqual(BODIES_0032());

        // (c) The same files as an owner without BYPASSRLS.
        const c = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(c.url, BEFORE_0032), `(c) control: 0001–0031 as ${c.role}`).toEqual(applied(BEFORE_0032));
        const cBefore = await bodiesOf(c.db);
        expect(cBefore, "(c) control: the three bodies are 0030's").toEqual(BODIES_0030);
        await runOn(testDatabaseUrl(), `ALTER ROLE ${c.role} NOBYPASSRLS`);
        const err = await pgError(() => applyAs(c.url, readMigration(MIGRATION)));
        expect(err, `(c) ${MIGRATION} as ${c.role} without BYPASSRLS`).toMatchObject({
          code: "P0001",
          message: expect.stringContaining(c.role),
        });
        expect(await bodiesOf(c.db), "(c) the three bodies are unchanged").toEqual(cBefore);
      }),
    ONE_SERVER_MS * 2,
  );

  it(
    "T15: each body is 0030's text plus exactly its D7 insertion at its anchor (renewal_due, renewal_begin, checkout_begin), and the three functions keep their attributes, grants and clean bodies",
    () =>
      withCleanup(async (defer) => {
        // A template copy, no server. On main the control passes and the
        // bodies are 0030's, with no insertion.
        const db = await templateCopy(defer, "t15");

        // Control: each anchor occurs once in 0030's body, and once more in the result.
        for (const n of NAMES) {
          const { anchor, inserted } = INSERTIONS[n];
          expect(
            { before: bodyIn0030(n).split(anchor).length - 1, after: bodyWithInsertion(n).split(anchor + inserted).length - 1 },
            `control: ${n}'s anchor occurs once in 0030's body, and the anchor with its insertion once in the expected one`,
          ).toEqual({ before: 1, after: 1 });
        }
        const fns = await functionsOf(db, [...NAMES]);
        expect(
          fns.map((f) => f.proname),
          "control: exactly the three functions, one each",
        ).toEqual([...NAMES].sort());
        const byName = Object.fromEntries(fns.map((f) => [f.proname as string, f]));

        // (a) The bodies.
        expect(
          Object.fromEntries(NAMES.map((n) => [n, String(byName[n].prosrc)])),
          "(a) each body is 0030's with exactly its insertion",
        ).toEqual(BODIES_0032());

        // (b) Attributes, grants and clean bodies, as 199's T2 has them.
        const attrs = (f: Row) => ({
          prosecdef: f.prosecdef,
          lang: f.lang,
          volatility: f.volatility,
          result: f.result,
          app_may: f.app_may,
          public_may: f.public_may,
          grantees: f.non_owner_grantees,
        });
        const writer = (result: string) => ({ prosecdef: true, lang: "plpgsql", volatility: "v", result, app_may: true, public_may: false, grantees: ["mada_app"] });
        expect(attrs(byName.renewal_due), "renewal_due: SECURITY DEFINER, plpgsql, VOLATILE, text[], mada_app only").toEqual(writer("text[]"));
        expect(attrs(byName.renewal_begin), "renewal_begin").toEqual(writer("jsonb"));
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
          "(b) function bodies",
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
    "T16: renewal_due never lists an enterprise clinic and renewal_begin answers not_due for it and writes nothing, at the due date, in every retry window and when it is past_due, while a card clinic beside it is listed and charged",
    () =>
      withCleanup(async (defer) => {
        // A template copy, no server. On main ke, the enterprise clinic with a
        // saved token, is listed (the first call gives ["kc", "ke"]) and
        // charged.
        const db = await worldDb(defer, "t16", [
          { id: "ke", status: "active", plan: "ent", seats: 3, override: 14000, end: at(E_ISO) },
          dueAtE("kc"),
        ]);
        expect(await tokenRowsOf(db, "ke"), "control: ke has a saved token").toHaveLength(1);
        expect(await tokenRowsOf(db, "kc"), "control: kc has a saved token").toHaveLength(1);
        await setClock(db, D(0, { h: 1 }));

        expect(await dueR(db), "D(0,+1h): renewal_due lists the card clinic only").toEqual(["kc"]);
        expect(await noWrite(db, "renewal_begin('ke')", () => beginR(db, "ke")), "D(0,+1h): renewal_begin('ke')").toEqual({ result: "not_due" });
        const first = await charged(db, "kc");
        expect({ amount: first.amount_halalas, token: first.token }, "D(0,+1h): kc is charged at its price").toEqual({ amount: CLINIC_V2_PRICE * 3, token: "tok_test_kc" });

        // The retry windows: kc is listed again after each decline, ke never.
        let attempt = first.attempt_id;
        for (const [when, clock] of [["D(1)", D(1)], ["D(3)", D(3)], ["D(7)", D(7)]] as const) {
          expect(await declinedR(db, attempt, newPayment(), "card_declined"), `${when}: the decline before it`).toMatch(/^(past_due|declined)$/);
          await setClock(db, clock);
          // At the last window ke is past_due: still not listed.
          if (when === "D(7)") await founder(db, "ke", `status = 'past_due'`);
          expect(await dueR(db), `${when}: the retry lists kc and not ke`).toEqual(["kc"]);
          expect(await noWrite(db, `${when}: renewal_begin('ke')`, () => beginR(db, "ke")), `${when}: renewal_begin('ke')`).toEqual({ result: "not_due" });
          attempt = (await charged(db, "kc")).attempt_id;
        }

        expect((await subOf(db, "ke")).status, "ke was past_due at D(7)").toBe("past_due");
        expect(await renewalState(db, "ke"), "ke: no renewal row, no invoice and no attempt").toEqual({ renewals: 0, invoices: 0, attempts: 0 });
      }),
    ONE_SERVER_MS,
  );

  it(
    "T17: the job moves an enterprise clinic active, past_due, read_only like a card clinic with no token, and the renewal pass gives it no renewal row and no attempt on the way",
    () =>
      withCleanup(async (defer) => {
        // A template copy, no server. On main the first renewal_due after the
        // job lists ke too (["ke", "kn"]), and renewal_begin('ke') charges its
        // saved token.
        const db = await worldDb(defer, "t17", [
          { id: "ke", status: "active", plan: "ent", seats: 3, override: 14000, end: at(E_ISO) },
          dueAtE("kn", { token: false }),
        ]);
        const tokenBefore = await tokenRowsOf(db, "ke");
        expect(tokenBefore, "control: ke has a saved token").toHaveLength(1);
        expect(await tokenRowsOf(db, "kn"), "control: kn has no token").toEqual([]);

        const steps: { clinic: string; from: string; to: string }[][] = [];
        const dues: string[][] = [];
        for (const [when, clock] of [["D(0,+1h)", D(0, { h: 1 })], ["D(3)", D(3)], ["D(14,+1h)", D(14, { h: 1 })]] as const) {
          await setClock(db, clock);
          const job = await jobAt(db, clock);
          expect({ failed: job.result.failed, reports: job.reports }, `${when}: the job fails nowhere`).toEqual({ failed: [], reports: [] });
          steps.push(job.result.changed.filter((c) => c.clinicId === "ke" || c.clinicId === "kn").map((c) => ({ clinic: c.clinicId, from: c.from, to: c.to })));

          const due = await dueR(db);
          dues.push(due);
          expect(due, `${when}: renewal_due never lists ke`).not.toContain("ke");
          for (const id of due) {
            const answer = await beginR(db, id);
            expect(id, `${when}: renewal_begin was called for ${id}, which isn't ke`).not.toBe("ke");
            if (when === "D(0,+1h)") expect(answer, `${when}: kn has no card`).toMatchObject({ result: "no_card" });
          }
          expect(await renewalState(db, "ke"), `${when}: ke has no renewal row, no invoice and no attempt`).toEqual({ renewals: 0, invoices: 0, attempts: 0 });
          expect(await tokenRowsOf(db, "ke"), `${when}: ke's token row is unchanged`).toEqual(tokenBefore);
        }

        // Both clinics took the same steps, at the same runs.
        expect(steps, "the job's steps for ke and kn, by run").toEqual([
          [
            { clinic: "ke", from: "active", to: "past_due" },
            { clinic: "kn", from: "active", to: "past_due" },
          ],
          [],
          [
            { clinic: "ke", from: "past_due", to: "read_only" },
            { clinic: "kn", from: "past_due", to: "read_only" },
          ],
        ]);
        expect(dues, "the clinics listed by renewal_due, by run: kn at the first, then none").toEqual([["kn"], [], []]);
        expect(
          (await db.query(`SELECT clinic_id, status FROM subscriptions WHERE clinic_id IN ('ke', 'kn') ORDER BY 1`)),
          "both end read_only",
        ).toEqual([
          { clinic_id: "ke", status: "read_only" },
          { clinic_id: "kn", status: "read_only" },
        ]);
        // The pass did reach kn (control): one renewal, one invoice, no attempt.
        expect(await renewalState(db, "kn"), "control: kn has its renewal invoice and no attempt").toEqual({ renewals: 1, invoices: 1, attempts: 0 });
      }),
    ONE_SERVER_MS,
  );

  it(
    "T18: checkout refuses an enterprise clinic and a clinic with an open bank invoice: checkout_begin answers not_allowed and checkout_record answers not_allowed and writes nothing; a trialing clinic with no invoice, or whose bank invoice was voided, gets ready",
    () =>
      withCleanup(async (defer) => {
        // A template copy, no server. On main (a) answers ready, not
        // not_allowed, and (b) answers ready after the issue.
        const db = await bankWorld(defer, "t18", [enterprise("ke", "read_only"), trialing("kt"), trialing("kt2")], ["ke", "kt", "kt2"]);
        await setClock(db, D(0));

        // (c) Control, first: a trialing clinic with no bank invoice gets ready.
        expect(await coBegin(db, "kt2"), "(c) control: trialing kt2").toMatchObject({ result: "ready" });
        expect(await coBegin(db, "kt"), "control: trialing kt before its bank invoice").toMatchObject({ result: "ready" });

        // (a) A read_only enterprise clinic.
        expect(await noWrite(db, "(a) checkout_begin", () => coBegin(db, "ke")), "(a) checkout_begin for read_only ke").toEqual({ result: "not_allowed" });
        expect(await noWrite(db, "(a) checkout_record", () => coRecord(db, "ke")), "(a) checkout_record for read_only ke").toEqual({ result: "not_allowed" });

        // (b) A trialing clinic with an open bank invoice.
        const inv = await issued(db, "kt", 4, 30000);
        expect((await invoiceOf(db, inv.invoice_number)).status, "(b) the bank invoice is open").toBe("open");
        expect(await noWrite(db, "(b) checkout_begin", () => coBegin(db, "kt")), "(b) checkout_begin for trialing kt with an open bank invoice").toEqual({ result: "not_allowed" });
        expect(await noWrite(db, "(b) checkout_record", () => coRecord(db, "kt")), "(b) checkout_record for trialing kt with an open bank invoice").toEqual({ result: "not_allowed" });
        expect(await coBegin(db, "kt2"), "(c) the other trialing clinic is unaffected").toMatchObject({ result: "ready" });

        // (d) The invoice voided by admin: ready again.
        await voidInvoice(db, inv.invoice_number);
        expect(await coBegin(db, "kt"), "(d) kt after the bank invoice is void").toMatchObject({ result: "ready" });
      }),
    ONE_SERVER_MS,
  );

  it(
    "T19: the paths 0032 leaves alone already refuse an enterprise clinic: plan_change_* and cancellation_request answer not_allowed, cancellation_state answers none, renewal_pay_begin answers nothing_due for past_due and read_only, and checkout_paid for a checkout started before the issue answers not_applied and writes no card or token (guards, green on main)",
    () =>
      withCleanup(async (defer) => {
        // A template copy, no server. These are guards: green on main. Their
        // controls are a card clinic's answers to the same calls, and T18(c).
        const db = await bankWorld(
          defer,
          "t19",
          [
            enterprise("ke"),
            enterprise("kp", "past_due"),
            enterprise("kq", "read_only"),
            dueAtE("kw", { end: at(D(20)), token: false }),
            dueAtE("kv", { status: "past_due", token: false }),
            { id: "kr", status: "read_only", plan: "v2", seats: 3, end: at(E_ISO), token: false },
          ],
          ["ke", "kp", "kq", "kw", "kv", "kr"],
        );
        await setClock(db, D(2));

        // Plan change and cancellation, for an active enterprise clinic. Each call is as the owner; none writes.
        const owner = ownerOf("ke");
        const PLAN_ARGS = ["ke", owner, "clinic", 3];
        const BEGIN = `SELECT public.plan_change_begin($1::text, $2::text, $3::text, $4::integer) AS r`;
        const SCHEDULE = `SELECT public.plan_change_schedule($1::text, $2::text, $3::text, $4::integer) AS r`;
        const STATE = `SELECT public.plan_change_state($1::text, $2::text) AS r`;
        const CSTATE = `SELECT public.cancellation_state($1::text, $2::text) AS r`;
        const REQUEST = `SELECT public.cancellation_request($1::text, $2::text) AS r`;
        const NOT_ALLOWED = { result: "not_allowed" };
        expect(await noWrite(db, "plan_change_begin", () => callIn(db, "ke", BEGIN, PLAN_ARGS)), "plan_change_begin").toEqual(NOT_ALLOWED);
        expect(await noWrite(db, "plan_change_schedule", () => callIn(db, "ke", SCHEDULE, PLAN_ARGS)), "plan_change_schedule").toEqual(NOT_ALLOWED);
        expect(await noWrite(db, "plan_change_state", () => callIn(db, "ke", STATE, ["ke", owner])), "plan_change_state").toEqual(NOT_ALLOWED);
        expect(await noWrite(db, "cancellation_request", () => callIn(db, "ke", REQUEST, ["ke", owner])), "cancellation_request").toEqual(NOT_ALLOWED);
        expect(await noWrite(db, "cancellation_state", () => callIn(db, "ke", CSTATE, ["ke", owner])), "cancellation_state").toEqual({
          result: "ok",
          state: "none",
          period_end: null,
        });
        // Controls: an active card clinic inside its period (kw) is allowed the same calls, so the guards discriminate.
        const kwOwner = ownerOf("kw");
        expect(await callIn(db, "kw", BEGIN, ["kw", kwOwner, "clinic", 4]), "control: plan_change_begin for kw").not.toEqual(NOT_ALLOWED);
        expect(await callIn(db, "kw", STATE, ["kw", kwOwner]), "control: plan_change_state for kw").not.toEqual(NOT_ALLOWED);
        expect(await callIn(db, "kw", CSTATE, ["kw", kwOwner]), "control: cancellation_state for kw has a period end").not.toMatchObject({ period_end: null });

        // renewal_pay_begin: nothing due for past_due and read_only enterprise clinics.
        expect(await seedRenewal(db, "kv"), "control: kv's renewal invoice").toEqual(expect.any(Number));
        expect(await noWrite(db, "past_due", () => payBegin(db, "kp", ownerOf("kp"))), "renewal_pay_begin for past_due kp").toEqual({ result: "nothing_due" });
        expect(await noWrite(db, "read_only", () => payBegin(db, "kq", ownerOf("kq"))), "renewal_pay_begin for read_only kq").toEqual({ result: "nothing_due" });
        expect(await payBegin(db, "kv", ownerOf("kv")), "control: renewal_pay_begin for past_due kv with a renewal invoice").toMatchObject({ result: "ready" });

        // checkout_paid: a checkout started more than 15 minutes before the
        // issue, paid after the transfer.
        const startedAt = D(2, { min: -20 });
        const checkoutInvoice = await seedCheckout(db, "kr", startedAt);
        const reference = String((await attemptsOn(db, checkoutInvoice))[0].reference);
        expect(await invoiceOf(db, checkoutInvoice), "kr: the checkout invoice is open before the issue").toMatchObject({ status: "open", total: CLINIC_V2_PRICE * 3 });
        const inv = await issued(db, "kr", 3, 30000);
        expect(inv.voided, "the issue voided the old checkout invoice").toEqual([checkoutInvoice]);
        await recorded(db, "kr", inv.invoice_number, 90000, "TRF-T19", riyadhDate(D(2)));
        expect(await subOf(db, "kr"), "kr is an active enterprise clinic after the transfer").toMatchObject({ status: "active", plan_code: "enterprise" });
        const cardTables = async () => {
          const s = await snapshot(db);
          return { cards: s.subscription_cards, tokens: s.subscription_card_tokens };
        };
        const cardsBefore = await cardTables();
        const rowsBefore = await cardRowsOf(db, "kr");
        expect(await cardPaid(db, reference, CLINIC_V2_PRICE * 3), "checkout_paid for the old checkout").toBe("not_applied");
        expect(await cardTables(), "no card or token row changed").toEqual(cardsBefore);
        expect(await cardRowsOf(db, "kr"), "kr has no card and no token, before and after").toEqual({ cards: 0, tokens: 0 });
        expect(rowsBefore, "kr had none before").toEqual({ cards: 0, tokens: 0 });
      }),
    ONE_SERVER_MS,
  );
});
