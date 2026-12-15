import { rmSync } from "node:fs";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import {
  APP_ROLE,
  SERVER_START_MS,
  createTestDb,
  makeDataDir,
  migrate,
  startServer,
  testDatabaseUrl,
  withCleanup,
  type TestDb,
} from "./pg/harness.mjs";

// PL1–PL7 of #128 (plans with per-seat prices), written before the
// implementation, in a separate session, from the approved spec (v2, with
// the approval's nits N1–N5). PR 128-0 ships them with no migration, so each
// is red on main by design, until 128a merges. PL8 is in plans-no-price.test.ts.
//
// What each does on main, where there is no `plans` table: every one of them
// fails at its first query or insert with 42P01 (relation "plans" does not
// exist), because every one of them starts by reading or writing `plans`.
//
// "Admin" is the harness's admin URL (`db.query`, `db.ownerUrl`), a
// superuser. "As mada_app" is `db.url`. "Unchanged" means `row::text`
// compared before and after.
//
// The helpers `runOn`, `migratedTemplate`, `copyOf` and `pgError` follow the
// ones in pg-founder.test.ts and pg-seats.test.ts, and nothing is shared. A
// migrated database here is a template copy of one database migrated once in
// this file, by a server start, the first time a test asks for one.
//
// Every row is written as admin with bound parameters only, by `insertPlan`.
// Its defaults are an enterprise 1/9999 version with allowance NULL, features
// {}, active false and public false: enterprise has no dashboard rule, so a
// test isolates the one constraint it names. Rows for a clinic carry
// `impact_dashboard` and rows for an individual never do.
//
// PG runs a BEFORE trigger before any CHECK, and checks CHECKs in name order,
// so each negative case in PL5 is built to break exactly one constraint.
// On PG 18, `pg_constraint` also holds NOT NULL rows (contype 'n') and
// `pg_trigger` holds internal FK triggers; PL1's queries filter them.

/** One test on a migrated database: the first one in a run also pays for the migrating server start. */
const MIGRATED_MS = SERVER_START_MS + 60_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Row = Record<string, unknown>;

/** What the tests need of a database: the harness's TestDb, or a template copy. */
type Db = {
  name: string;
  /** `mada_app` on it. */
  url: string;
  /** The admin on it. */
  ownerUrl: string;
  /** One statement as admin, on its own connection. */
  query: (sql: string, params?: unknown[]) => Promise<Row[]>;
};

const DASH = "impact_dashboard";
/** Fixed, so a row can be compared as text. */
const CREATED = "2026-01-01T00:00:00.000Z";

/* ─── Connections and databases ────────────────────────────────────────── */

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

type Defer = (cleanup: () => unknown) => void;

/** A migrated database for one test: a template copy, dropped by `defer`. `tag` keeps the copies' names apart. */
function withMigratedDb<T>(tag: string, fn: (ctx: { db: Db; defer: Defer }) => Promise<T>) {
  return withCleanup(async (defer) => {
    const db = await copyOf(await migratedTemplate(), tag);
    defer(db.drop);
    return fn({ db, defer });
  });
}

/* ─── Helpers ──────────────────────────────────────────────────────────── */

type PgErr = { code?: string; constraint?: string; message: string };

/** The Postgres error a statement fails with, or null when it succeeds. */
async function pgError(run: () => Promise<unknown>): Promise<PgErr | null> {
  try {
    await run();
    return null;
  } catch (e) {
    const err = e as PgErr;
    return { code: err.code, constraint: err.constraint, message: err.message };
  }
}

/** The error's code and constraint, or "accepted", so a failed expect shows what happened. */
const said = (err: PgErr | null) => (err === null ? "accepted" : `${err.code} ${err.constraint ?? ""}`.trim());

/** The rows of `plans`, as text, in key order. */
const plansText = async (db: Db) =>
  (await db.query(`SELECT p::text AS r FROM plans p ORDER BY code, version`)).map((r) => r.r as string);

/** One plans row, as text. */
const planText = async (db: Db, code: string, version: number) =>
  (await db.query(`SELECT p::text AS r FROM plans p WHERE code = $1 AND version = $2`, [code, version])).map((r) => r.r as string);

/** One plans row, as an object. */
const planRow = async (db: Db, code: string, version: number) =>
  (await db.query(`SELECT * FROM plans WHERE code = $1 AND version = $2`, [code, version]))[0];

const planCount = async (db: Db) => Number((await db.query(`SELECT count(*) AS n FROM plans`))[0].n);

type PlanFields = {
  code: string;
  version: number;
  name_ar: string;
  name_en: string;
  price_per_seat_halalas: number | string;
  min_seats: number;
  max_seats: number;
  report_allowance_per_seat: number | null;
  features: (string | null)[];
  active: boolean;
  public: boolean;
  created_at: string;
};

/** The defaults of `insertPlan`: an enterprise 1/9999 version, one constraint at a time. */
const DEFAULTS: PlanFields = {
  code: "enterprise",
  version: 1,
  name_ar: "خطة",
  name_en: "Plan",
  price_per_seat_halalas: 5000,
  min_seats: 1,
  max_seats: 9999,
  report_allowance_per_seat: null,
  features: [],
  active: false,
  public: false,
  created_at: CREATED,
};

/**
 * Inserts one plans row as admin, every value a bound parameter. A value that
 * Postgres refuses throws its error.
 */
async function insertPlan(db: Db, overrides: Partial<PlanFields> = {}): Promise<void> {
  const p = { ...DEFAULTS, ...overrides };
  await db.query(
    `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats,
                       report_allowance_per_seat, features, active, public, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[], $10, $11, $12)`,
    [
      p.code,
      p.version,
      p.name_ar,
      p.name_en,
      p.price_per_seat_halalas,
      p.min_seats,
      p.max_seats,
      p.report_allowance_per_seat,
      p.features,
      p.active,
      p.public,
      p.created_at,
    ],
  );
}

const tryInsert = (db: Db, overrides: Partial<PlanFields> = {}) => pgError(() => insertPlan(db, overrides));

/** A valid version of each paid tier, for the tests that need rows to read. */
const INDIVIDUAL: Partial<PlanFields> = {
  code: "individual",
  price_per_seat_halalas: 3000,
  min_seats: 1,
  max_seats: 1,
  report_allowance_per_seat: 30,
  features: [],
};
const CLINIC: Partial<PlanFields> = {
  code: "clinic",
  price_per_seat_halalas: 2000,
  min_seats: 2,
  max_seats: 50,
  report_allowance_per_seat: null,
  features: [DASH],
};

/** The stand-in for a later subscription: one row per plan version a clinic is on. */
const STANDIN = `CREATE TABLE plan_subscriber_standin(
  clinic_id text NOT NULL REFERENCES clinics(id),
  plan_code text NOT NULL,
  plan_version integer NOT NULL,
  PRIMARY KEY (clinic_id, plan_code, plan_version),
  FOREIGN KEY (plan_code, plan_version) REFERENCES plans(code, version)
)`;

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("plans with per-seat prices (#128)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "PL1: after migrating and seeding, plans has no rows, exactly nine named CHECKs, a partial unique index on (code), one BEFORE UPDATE row trigger on an invoker-rights function that mada_app and PUBLIC can't execute, and no RLS",
    () =>
      withMigratedDb("pl1", async ({ db }) => {
        // On main the first query fails: 42P01, no `plans`.

        // (a) The migrations and the seed write no plan.
        expect(await planCount(db), "PL1(a): rows in plans").toBe(0);

        // (b) contype 'c' only: PG 18 also lists NOT NULL rows as 'n'.
        expect(
          (await db.query(`SELECT conname FROM pg_constraint WHERE conrelid = 'public.plans'::regclass AND contype = 'c' ORDER BY 1`)).map(
            (r) => r.conname,
          ),
          "PL1(b): the CHECK constraints on plans",
        ).toEqual([
          "plans_allowance_check",
          "plans_code_check",
          "plans_dashboard_check",
          "plans_features_check",
          "plans_names_check",
          "plans_price_check",
          "plans_seats_check",
          "plans_tier_check",
          "plans_version_check",
        ]);

        // (c) The one-active-version index.
        const idx = await db.query(
          `SELECT i.indisunique, i.indnkeyatts, pg_get_indexdef(i.indexrelid, 1, true) AS first_column,
                  pg_get_indexdef(i.indexrelid) AS def, i.indrelid::regclass::text AS tbl
           FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = 'plans_one_active_per_code'`,
        );
        expect(
          idx.map((r) => ({
            unique: r.indisunique,
            keys: r.indnkeyatts,
            first: r.first_column,
            table: r.tbl,
            partial: /WHERE active$/.test(String(r.def)),
          })),
          `PL1(c): plans_one_active_per_code (${idx.map((r) => r.def).join("")})`,
        ).toEqual([{ unique: true, keys: 1, first: "code", table: "plans", partial: true }]);

        // (d) The freeze trigger. tgtype bits: 1 ROW, 2 BEFORE, 4 INSERT, 8 DELETE, 16 UPDATE, 32 TRUNCATE, 64 INSTEAD OF.
        const triggers = await db.query(
          `SELECT t.tgname, (t.tgtype & 1) <> 0 AS is_row, (t.tgtype & 2) <> 0 AS is_before,
                  (t.tgtype & 4) <> 0 AS on_insert, (t.tgtype & 8) <> 0 AS on_delete, (t.tgtype & 16) <> 0 AS on_update,
                  (t.tgtype & 32) <> 0 AS on_truncate, (t.tgtype & 64) <> 0 AS is_instead,
                  n.nspname AS fn_schema, p.proname AS fn, p.prosecdef,
                  has_function_privilege($1::name, p.oid, 'EXECUTE') AS app_may_execute,
                  EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                          WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public_may_execute
           FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE t.tgrelid = 'public.plans'::regclass AND NOT t.tgisinternal ORDER BY t.tgname`,
          [APP_ROLE],
        );
        expect(
          triggers.map((r) => ({
            name: r.tgname,
            row: r.is_row,
            before: r.is_before,
            insert: r.on_insert,
            delete: r.on_delete,
            update: r.on_update,
            truncate: r.on_truncate,
            instead: r.is_instead,
            fn: `${r.fn_schema}.${r.fn}`,
            securityDefiner: r.prosecdef,
            appMayExecute: r.app_may_execute,
            publicMayExecute: r.public_may_execute,
          })),
          "PL1(d): the non-internal triggers on plans",
        ).toEqual([
          {
            name: "plans_frozen",
            row: true,
            before: true,
            insert: false,
            delete: false,
            update: true,
            truncate: false,
            instead: false,
            fn: "public.plans_frozen",
            securityDefiner: false,
            appMayExecute: false,
            publicMayExecute: false,
          },
        ]);

        // (e) A global table: no RLS, no policy, not owned by the app role.
        const rel = await db.query(
          `SELECT c.relrowsecurity, c.relforcerowsecurity, pg_get_userbyid(c.relowner) AS owner,
                  (SELECT count(*) FROM pg_policy WHERE polrelid = c.oid)::int AS policies
           FROM pg_class c WHERE c.oid = 'public.plans'::regclass`,
        );
        expect(
          rel.map((r) => ({ rls: r.relrowsecurity, forced: r.relforcerowsecurity, policies: r.policies, ownedByApp: r.owner === APP_ROLE })),
          "PL1(e): row security on plans",
        ).toEqual([{ rls: false, forced: false, policies: 0, ownedByApp: false }]);
      }),
    MIGRATED_MS,
  );

  it(
    "PL2: mada_app reads every plan, with or without a clinic, and every write, TRUNCATE and table lock gives 42501 and changes nothing; with UPDATE granted the same role changes a name and the trigger still refuses a price",
    () =>
      withMigratedDb("pl2", async ({ db, defer }) => {
        // On main the first admin insert fails: 42P01.
        const seed = async (d: Db) => {
          await insertPlan(d, { ...INDIVIDUAL, version: 1, active: true });
          await insertPlan(d, { ...CLINIC, version: 1, active: false });
          await insertPlan(d, { ...CLINIC, version: 2, active: true, price_per_seat_halalas: 2500 });
          await insertPlan(d, { version: 1, active: true });
        };
        await seed(db);
        const admin = await plansText(db);
        expect(admin.length, "PL2: the rows seeded").toBe(4);

        /** One transaction as mada_app with the clinic set the way the app sets it, always rolled back. */
        const asApp = async <T>(clinic: string | null, body: (client: pg.Client) => Promise<T>): Promise<T> => {
          const client = new pg.Client({ connectionString: db.url });
          await client.connect();
          try {
            await client.query("BEGIN");
            if (clinic !== null) await client.query("SELECT set_config('app.clinic_id', $1, true)", [clinic]);
            try {
              return await body(client);
            } finally {
              await client.query("ROLLBACK");
            }
          } finally {
            await client.end();
          }
        };

        const writes: [string, string][] = [
          [
            "INSERT",
            `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats, features, active, public, created_at)
             VALUES ('enterprise', 9, 'خطة', 'Plan', 5000, 1, 9999, '{}', false, false, now())`,
          ],
          ["UPDATE active", `UPDATE plans SET active = false WHERE code = 'clinic' AND version = 2`],
          ["UPDATE name_ar", `UPDATE plans SET name_ar = 'اسم' WHERE code = 'clinic' AND version = 2`],
          ["UPDATE price", `UPDATE plans SET price_per_seat_halalas = price_per_seat_halalas + 1 WHERE code = 'clinic' AND version = 2`],
          ["DELETE", `DELETE FROM plans WHERE code = 'clinic' AND version = 1`],
          ["TRUNCATE", `TRUNCATE plans`],
          ["LOCK TABLE", `LOCK TABLE plans IN SHARE ROW EXCLUSIVE MODE`],
        ];
        for (const clinic of [null, "c1"]) {
          const where = clinic === null ? "with no clinic" : `with clinic ${clinic}`;
          const read = await asApp(clinic, async (client) =>
            (await client.query(`SELECT p::text AS r FROM plans p ORDER BY code, version`)).rows.map((r) => r.r as string),
          );
          expect(read, `PL2: SELECT as ${APP_ROLE} ${where}`).toEqual(admin);
          const got: Record<string, string> = {};
          const want: Record<string, string> = {};
          for (const [label, sql] of writes) {
            got[label] = said(await asApp(clinic, (client) => pgError(() => client.query(sql))));
            want[label] = "42501";
          }
          expect(got, `PL2: each write as ${APP_ROLE} ${where}`).toEqual(want);
          expect(await plansText(db), `PL2: the rows after the writes ${where}`).toEqual(admin);
        }

        // Control, on a copy with UPDATE granted: the test can see a grant.
        const copy = await copyOf(await migratedTemplate(), "pl2c");
        defer(copy.drop);
        await seed(copy);
        await copy.query(`GRANT UPDATE ON plans TO ${APP_ROLE}`);
        const before = await planRow(copy, "clinic", 2);
        const rename = await runOn(copy.url, `UPDATE plans SET name_ar = 'اسم' WHERE code = 'clinic' AND version = 2 RETURNING name_ar`);
        expect(rename, "PL2 control: the name update by the granted role").toEqual([{ name_ar: "اسم" }]);
        expect(await planRow(copy, "clinic", 2), "PL2 control: only name_ar changed").toEqual({ ...before, name_ar: "اسم" });
        const price = await pgError(() => runOn(copy.url, `UPDATE plans SET price_per_seat_halalas = 1 WHERE code = 'clinic' AND version = 2`));
        expect(said(price), "PL2 control: the price update by the granted role").toBe("55000");
      }),
    MIGRATED_MS,
  );

  it(
    "PL3: every column but name_ar, name_en, public and active is frozen against UPDATE (55000, row unchanged), a retired version can't be made active, and the mutable columns change alone",
    () =>
      withMigratedDb("pl3", async ({ db }) => {
        // On main the first admin insert fails: 42P01.
        // Fixtures: all enterprise, public false, price 5000, 1/9999, created_at fixed.
        // E2, E4 and C1 are referenced by a stand-in subscriber (as in PL7).
        const E = { code: "enterprise" };
        await insertPlan(db, { ...E, version: 1, report_allowance_per_seat: 30, features: [] }); // E1
        await insertPlan(db, { ...E, version: 2, report_allowance_per_seat: 30, features: [DASH] }); // E2
        await insertPlan(db, { ...E, version: 3, report_allowance_per_seat: null, features: [] }); // E3
        await insertPlan(db, { ...E, version: 4, report_allowance_per_seat: null, features: [DASH] }); // E4
        await insertPlan(db, { ...E, version: 5, active: true }); // E5
        await insertPlan(db, { ...CLINIC, version: 1, public: true, active: true }); // C1
        await db.query(STANDIN);
        for (const [code, version] of [
          ["enterprise", 2],
          ["enterprise", 4],
          ["clinic", 1],
        ]) {
          await db.query(`INSERT INTO plan_subscriber_standin(clinic_id, plan_code, plan_version) VALUES ('c1', $1, $2)`, [code, version]);
        }

        const where = (v: number) => `WHERE code = 'enterprise' AND version = ${v}`;
        const frozen: { label: string; v: number; set: string }[] = [];
        const add = (label: string, versions: number[], set: string) => {
          for (const v of versions) frozen.push({ label: `${label} on E${v}`, v, set });
        };
        add("code to clinic", [1, 2], `code = 'clinic'`);
        add("version + 100", [1, 2], `version = version + 100`);
        add("price + 1", [1, 2, 3, 4], `price_per_seat_halalas = price_per_seat_halalas + 1`);
        add("price - 1", [1, 2, 3, 4], `price_per_seat_halalas = price_per_seat_halalas - 1`);
        add("min_seats changed", [1, 2], `min_seats = 2`);
        add("max_seats changed", [1, 2], `max_seats = 10`);
        add("min_seats and max_seats changed", [1, 2], `min_seats = 2, max_seats = 10`);
        add("allowance 30 to 31", [1, 2], `report_allowance_per_seat = 31`);
        add("allowance 30 to NULL", [1, 2], `report_allowance_per_seat = NULL`);
        add("allowance NULL to 30", [3, 4], `report_allowance_per_seat = 30`);
        add("features gain impact_dashboard", [1, 3], `features = ARRAY['${DASH}']::text[]`);
        add("features lose impact_dashboard", [2, 4], `features = ARRAY[]::text[]`);
        add("created_at moved", [1, 2], `created_at = created_at + interval '1 second'`);
        add("active false to true (un-retire)", [1, 2], `active = true`);

        const got: Record<string, string> = {};
        const want: Record<string, string> = {};
        const after: Record<string, string[]> = {};
        const before: Record<string, string[]> = {};
        for (const f of frozen) {
          before[f.label] = await planText(db, "enterprise", f.v);
          got[f.label] = said(await pgError(() => db.query(`UPDATE plans SET ${f.set} ${where(f.v)}`)));
          want[f.label] = "55000";
          after[f.label] = await planText(db, "enterprise", f.v);
        }
        expect(got, "PL3: each frozen change as admin").toEqual(want);
        expect(after, "PL3: the row after each refused change").toEqual(before);

        // One statement that changes an allowed column and a frozen one is refused as a whole.
        const mixedBefore = await planRow(db, "enterprise", 1);
        const mixed = await pgError(() => db.query(`UPDATE plans SET name_ar = 'مختلف', price_per_seat_halalas = 5001 ${where(1)}`));
        expect(said(mixed), "PL3: name_ar and price in one statement on E1").toBe("55000");
        expect(await planRow(db, "enterprise", 1), "PL3: E1 after it, name_ar included").toEqual(mixedBefore);

        // The mutable columns change, each alone.
        for (const v of [1, 2]) {
          const row = await planRow(db, "enterprise", v);
          await db.query(`UPDATE plans SET name_ar = 'اسم جديد', name_en = 'New name' ${where(v)}`);
          expect(await planRow(db, "enterprise", v), `PL3: names on E${v}`).toEqual({ ...row, name_ar: "اسم جديد", name_en: "New name" });
        }
        const setPublic = (value: string) => `UPDATE plans SET public = ${value} WHERE code = 'clinic' AND version = 1`;
        const c1 = await planRow(db, "clinic", 1);
        await db.query(setPublic("false"));
        expect(await planRow(db, "clinic", 1), "PL3: C1 public true to false").toEqual({ ...c1, public: false });
        await db.query(setPublic("true"));
        expect(await planRow(db, "clinic", 1), "PL3: C1 public back to true").toEqual(c1);
        const e5 = await planRow(db, "enterprise", 5);
        await db.query(`UPDATE plans SET active = false ${where(5)}`);
        expect(await planRow(db, "enterprise", 5), "PL3: E5 retired").toEqual({ ...e5, active: false });

        // A statement that sets a frozen column to its own value changes nothing and is allowed.
        const e1 = await planText(db, "enterprise", 1);
        const same = await pgError(() => db.query(`UPDATE plans SET price_per_seat_halalas = price_per_seat_halalas ${where(1)}`));
        expect(said(same), "PL3: price = price on E1").toBe("accepted");
        expect(await planText(db, "enterprise", 1), "PL3: E1 after price = price").toEqual(e1);
      }),
    MIGRATED_MS,
  );

  it(
    "PL4: price, seats and allowance are integer columns: decimals, exponents and out-of-range values are refused, zero and negative amounts fail their CHECKs, and 1 and 2147483647 are stored and read back as JS numbers",
    () =>
      withMigratedDb("pl4", async ({ db }) => {
        // On main the first insert fails: 42P01.
        const cases: { label: string; override: Partial<PlanFields>; want: string }[] = [
          { label: "price 1.5 (a JS number)", override: { price_per_seat_halalas: 1.5 }, want: "22P02" },
          { label: 'price "10.50"', override: { price_per_seat_halalas: "10.50" }, want: "22P02" },
          { label: 'price "1e3"', override: { price_per_seat_halalas: "1e3" }, want: "22P02" },
          { label: "price 0", override: { price_per_seat_halalas: 0 }, want: "23514 plans_price_check" },
          { label: "price -100", override: { price_per_seat_halalas: -100 }, want: "23514 plans_price_check" },
          { label: "price 2147483648", override: { price_per_seat_halalas: 2147483648 }, want: "22003" },
          { label: "allowance 0", override: { report_allowance_per_seat: 0 }, want: "23514 plans_allowance_check" },
          { label: "allowance -1", override: { report_allowance_per_seat: -1 }, want: "23514 plans_allowance_check" },
          { label: "allowance 2.5", override: { report_allowance_per_seat: 2.5 }, want: "22P02" },
          { label: "min_seats 0", override: { min_seats: 0 }, want: "23514 plans_seats_check" },
          { label: "max_seats below min_seats", override: { min_seats: 5, max_seats: 3 }, want: "23514 plans_seats_check" },
        ];
        const got: Record<string, string> = {};
        const want: Record<string, string> = {};
        const counts: Record<string, number> = {};
        const none: Record<string, number> = {};
        for (const c of cases) {
          got[c.label] = said(await tryInsert(db, c.override));
          want[c.label] = c.want;
          counts[c.label] = await planCount(db);
          none[c.label] = 0;
        }
        expect(got, "PL4: each refused insert").toEqual(want);
        expect(counts, "PL4: the row count after each").toEqual(none);

        // Control: the smallest and the largest accepted price come back as JS numbers.
        for (const [version, price] of [
          [1, 1],
          [2, 2147483647],
        ]) {
          const err = await tryInsert(db, { version, price_per_seat_halalas: price });
          expect(said(err), `PL4 control: price ${price}`).toBe("accepted");
          const [row] = await db.query(`SELECT price_per_seat_halalas FROM plans WHERE version = $1`, [version]);
          expect(row.price_per_seat_halalas, `PL4 control: price ${price} read back`).toBe(price);
          expect(typeof row.price_per_seat_halalas, `PL4 control: the type of price ${price} read back`).toBe("number");
        }

        // The columns are integer, not numeric, real or bigint.
        const types = await db.query(
          `SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS t
           FROM pg_attribute a WHERE a.attrelid = 'public.plans'::regclass AND a.attnum > 0 AND NOT a.attisdropped
             AND a.attname IN ('price_per_seat_halalas', 'min_seats', 'max_seats', 'report_allowance_per_seat') ORDER BY 1`,
        );
        expect(
          types.map((r) => [r.attname, r.t]),
          "PL4: format_type of price, seats and allowance",
        ).toEqual([
          ["max_seats", "integer"],
          ["min_seats", "integer"],
          ["price_per_seat_halalas", "integer"],
          ["report_allowance_per_seat", "integer"],
        ]);
      }),
    MIGRATED_MS,
  );

  it(
    "PL5: each tier, dashboard, code, version, name and features rule gives 23514 with its own constraint and stores nothing, and a valid version of each tier is accepted",
    () =>
      withMigratedDb("pl5", async ({ db }) => {
        // On main the first insert fails: 42P01.
        // The PL5 clinic control row. The dashboard case inserts it with its
        // features removed (an INSERT, never an UPDATE: an UPDATE of features
        // hits the freeze trigger first, 55000, and could never give 23514).
        const CONTROL_CLINIC: Partial<PlanFields> = { ...CLINIC, version: 1, public: true };
        const tier = "23514 plans_tier_check";
        const dashboard = "23514 plans_dashboard_check";
        const features = "23514 plans_features_check";
        const cases: { label: string; override: Partial<PlanFields>; want: string }[] = [
          // Tier (clinic rows carry impact_dashboard).
          { label: "tier: individual 1/2", override: { ...INDIVIDUAL, min_seats: 1, max_seats: 2 }, want: tier },
          { label: "tier: individual 2/2", override: { ...INDIVIDUAL, min_seats: 2, max_seats: 2 }, want: tier },
          { label: "tier: individual with a NULL allowance", override: { ...INDIVIDUAL, report_allowance_per_seat: null }, want: tier },
          { label: "tier: clinic with min 1", override: { ...CLINIC, min_seats: 1 }, want: tier },
          { label: "tier: clinic with allowance 10", override: { ...CLINIC, report_allowance_per_seat: 10 }, want: tier },
          { label: "tier: enterprise with public true", override: { public: true }, want: tier },
          // Dashboard.
          { label: "dashboard: clinic with {}", override: { ...CLINIC, features: [] }, want: dashboard },
          {
            label: "dashboard: the control clinic row inserted with impact_dashboard removed",
            override: { ...CONTROL_CLINIC, features: [] },
            want: dashboard,
          },
          { label: "dashboard: individual with impact_dashboard", override: { ...INDIVIDUAL, features: [DASH] }, want: dashboard },
          // Code.
          { label: "code: pro", override: { code: "pro" }, want: "23514 plans_code_check" },
          { label: "code: Clinic", override: { code: "Clinic" }, want: "23514 plans_code_check" },
          // Version.
          { label: "version 0", override: { version: 0 }, want: "23514 plans_version_check" },
          // Names.
          { label: "name_ar empty", override: { name_ar: "" }, want: "23514 plans_names_check" },
          { label: "name_en empty", override: { name_en: "" }, want: "23514 plans_names_check" },
          // Features: unknown names on enterprise rows, and on a clinic row that has the dashboard.
          { label: "features {x}", override: { features: ["x"] }, want: features },
          { label: "features {NULL}", override: { features: [null] }, want: features },
          { label: "features: clinic {impact_dashboard,x}", override: { ...CLINIC, features: [DASH, "x"] }, want: features },
        ];
        const got: Record<string, string> = {};
        const want: Record<string, string> = {};
        for (const c of cases) {
          got[c.label] = said(await tryInsert(db, c.override));
          want[c.label] = c.want;
        }
        expect(got, "PL5: each refused insert").toEqual(want);
        expect(await planCount(db), "PL5: rows stored by the refused inserts").toBe(0);

        // The one tier case that is an UPDATE: public is mutable, so the
        // trigger lets it through and the CHECK refuses it.
        await insertPlan(db, { version: 7 });
        const before = await planText(db, "enterprise", 7);
        expect(
          said(await pgError(() => db.query(`UPDATE plans SET public = true WHERE code = 'enterprise' AND version = 7`))),
          "PL5: UPDATE enterprise public to true",
        ).toBe(tier);
        expect(await planText(db, "enterprise", 7), "PL5: the row after it").toEqual(before);
        await db.query(`DELETE FROM plans WHERE version = 7`);

        // Controls: a valid version of each tier is accepted.
        const controls: [string, Partial<PlanFields>][] = [
          ["enterprise 1/9999, NULL allowance, {}", { version: 1 }],
          ["enterprise with impact_dashboard", { version: 2, features: [DASH] }],
          ["clinic with impact_dashboard", CONTROL_CLINIC],
          ["individual with {}", { ...INDIVIDUAL, version: 1 }],
        ];
        const accepted: Record<string, string> = {};
        const wanted: Record<string, string> = {};
        for (const [label, o] of controls) {
          accepted[label] = said(await tryInsert(db, o));
          wanted[label] = "accepted";
        }
        expect(accepted, "PL5 controls").toEqual(wanted);
        expect(await planCount(db), "PL5 controls: rows stored").toBe(4);
      }),
    MIGRATED_MS,
  );

  it(
    "PL6: at most one active version per code: a second active version is refused until the first is retired, the same key is refused, an inactive version is free, and another code is independent",
    () =>
      withMigratedDb("pl6", async ({ db }) => {
        // On main the first insert fails: 42P01.
        const clinic = (version: number, active: boolean) => ({ ...CLINIC, version, active });
        const steps: Record<string, string> = {};

        steps["clinic v1 active"] = said(await tryInsert(db, clinic(1, true)));
        steps["clinic v2 active, v1 still active"] = said(await tryInsert(db, clinic(2, true)));
        steps["retire v1"] = said(await pgError(() => db.query(`UPDATE plans SET active = false WHERE code = 'clinic' AND version = 1`)));
        steps["clinic v2 active, v1 retired"] = said(await tryInsert(db, clinic(2, true)));
        steps["clinic v2 again"] = said(await tryInsert(db, clinic(2, true)));
        steps["clinic v3 inactive"] = said(await tryInsert(db, clinic(3, false)));
        steps["individual v1 active, clinic v2 active"] = said(await tryInsert(db, { ...INDIVIDUAL, version: 1, active: true }));

        expect(steps, "PL6: each step").toEqual({
          "clinic v1 active": "accepted",
          "clinic v2 active, v1 still active": "23505 plans_one_active_per_code",
          "retire v1": "accepted",
          "clinic v2 active, v1 retired": "accepted",
          "clinic v2 again": "23505 plans_pkey",
          "clinic v3 inactive": "accepted",
          "individual v1 active, clinic v2 active": "accepted",
        });
        expect(
          (await db.query(`SELECT code, version, active FROM plans ORDER BY code, version`)).map((r) => `${r.code} v${r.version} ${r.active}`),
          "PL6: the rows",
        ).toEqual(["clinic v1 false", "clinic v2 true", "clinic v3 false", "individual v1 true"]);
      }),
    MIGRATED_MS,
  );

  it(
    "PL7: retiring a version that a subscriber points at changes only its active flag: the subscriber row and the joined price, seats, allowance and features stay, and the version can be neither deleted nor changed",
    () =>
      withMigratedDb("pl7", async ({ db }) => {
        // On main the first insert fails: 42P01.
        await insertPlan(db, { ...CLINIC, version: 1, active: true, price_per_seat_halalas: 7000, min_seats: 3, max_seats: 40 });
        await db.query(STANDIN);
        await db.query(`INSERT INTO plan_subscriber_standin(clinic_id, plan_code, plan_version) VALUES ('c1', 'clinic', 1)`);

        const joined = () =>
          db.query(
            `SELECT p.code, p.version, p.price_per_seat_halalas, p.min_seats, p.max_seats, p.report_allowance_per_seat, p.features
             FROM plan_subscriber_standin s JOIN plans p ON p.code = s.plan_code AND p.version = s.plan_version WHERE s.clinic_id = 'c1'`,
          );
        const standinText = async () => (await db.query(`SELECT s::text AS r FROM plan_subscriber_standin s ORDER BY 1`)).map((r) => r.r);
        const before = { row: await planRow(db, "clinic", 1), standin: await standinText(), joined: await joined() };
        expect(before.joined, "PL7: the join before").toEqual([
          {
            code: "clinic",
            version: 1,
            price_per_seat_halalas: 7000,
            min_seats: 3,
            max_seats: 40,
            report_allowance_per_seat: null,
            features: [DASH],
          },
        ]);

        const retire = await pgError(() => db.query(`UPDATE plans SET active = false WHERE code = 'clinic' AND version = 1`));
        expect(said(retire), "PL7: retiring v1").toBe("accepted");
        expect(await planRow(db, "clinic", 1), "PL7: v1 after it").toEqual({ ...before.row, active: false });
        expect(await standinText(), "PL7: the subscriber row after it").toEqual(before.standin);
        expect(await joined(), "PL7: the join after it").toEqual(before.joined);

        const del = await pgError(() => db.query(`DELETE FROM plans WHERE code = 'clinic' AND version = 1`));
        expect(said(del), "PL7: DELETE v1").toContain("23503");
        const frozen = await pgError(() => db.query(`UPDATE plans SET price_per_seat_halalas = 7001 WHERE code = 'clinic' AND version = 1`));
        expect(said(frozen), "PL7: a frozen UPDATE on v1").toBe("55000");
        expect(await planRow(db, "clinic", 1), "PL7: v1 after both").toEqual({ ...before.row, active: false });
      }),
    MIGRATED_MS,
  );
});
