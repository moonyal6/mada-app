import pg from "pg";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, createTestDb, makeDataDir, migrate, startServer, testDatabaseUrl, withCleanup, type TestDb } from "./pg/harness.mjs";
import { rmSync } from "node:fs";
// T2-T10 of #144 (Report allowance per plan), part 144a-0: the database half
// of the report allowance (migrations/0033_report_allowance.sql), written
// before the implementation, in a separate session, from the approved spec
// (v2). PR 144a-0 ships them with no migration, so every one is red on main
// by design, until 144a merges 0033. T1 is the edits to pg-migrations (the
// ledger, the text "thirty-three", the column map, the primary key, the
// foreign key and the index), pg-clinic-schema (S1, the ledger) and pg-staff
// (M6, the three functions mada_app may execute), each marked
// "#144 (PR 144a-0)".
//
// What each does on main, where migrations/0033_report_allowance.sql doesn't
// exist:
//  - T2: the catalog read finds no report_generations (42P01 or an empty
//    catalog), none of the five report_* functions and none of the three
//    triggers; the statements as mada_app fail 42P01, not 42501.
//  - T3 to T8, T10: the first report_* call fails 42883 (no such function).
//    T7 fails at A's first reserve, before B and C start.
//  - T9: the first INSERT into report_generations fails 42P01.
//
// "Admin" is the harness's admin URL (`db.query`, `db.ownerUrl`), a
// superuser. "As mada_app" is `db.url`. The tests import no app code: every
// call goes through SQL. Every test runs in a copy of one migrated template
// database, holding only the clinics that test names and the plan seed.
// Plans are seeded as admin: individual v1 (allowance 3 per seat, 1-1
// seats), clinic v2 (allowance NULL), enterprise v1 (allowance NULL, not
// public). A test that needs another allowance N retires individual v1 and
// adds individual v2 with N; one that needs an enterprise plan with an
// allowance retires enterprise v1 and adds enterprise v2 with 10, active.
// Subscription edits are made as admin with the cause `founder` and a
// reason, both period bounds set in the same statement. The three app
// functions run as mada_app in the clinic's context (BEGIN; set_config
// 'app.clinic_id' transaction-local; the call; COMMIT).
//
// The clock. `setClock(db, iso)` replaces public.billing_now() as admin in
// that test's own database copy with a function returning `iso`. It is never
// set after the real now. S = 2026-02-28T21:00:00Z (Riyadh 1 March),
// E = 2026-03-31T21:00:00Z (Riyadh 1 April) and E2 = 2026-04-30T21:00:00Z.
// The spec's c1 and c2 of T10 are "k1" and "k2" here: the template already
// holds a comped c1. An "active Individual clinic" is in status active on individual v1 (or the
// version the test names) with 1 seat, the period [S, E) and the clock at
// S + 10 days.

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

/** A statement for `runTx`: SQL text, or SQL with its parameters. */
type Statement = string | { sql: string; params?: unknown[] };

/**
 * One transaction on its own connection: BEGIN, then app.clinic_id
 * (transaction-local) when `clinic` is a string, then each statement in order,
 * then COMMIT. The last statement's rows are returned. At the first failure
 * (COMMIT included) it rolls back and throws that error. The connection is
 * ended either way.
 */
async function runTx(url: string, clinic: string | null, statements: Statement[]): Promise<Row[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("BEGIN");
    if (clinic !== null) await client.query(`SELECT set_config('app.clinic_id', $1, true)`, [clinic]);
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

/* ─── Fixtures ─────────────────────────────────────────────────────────── */

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const REASON = "تعديل المؤسس للاختبار";

const S_ISO = "2026-02-28T21:00:00Z";
const E_ISO = "2026-03-31T21:00:00Z";
const E2_ISO = "2026-04-30T21:00:00Z";
const PRIOR_START_ISO = "2026-01-28T21:00:00Z";
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** S + 10 days: the clock of an "active Individual clinic". */
const T0 = plus(S_ISO, 10 * DAY);

/** The instant `iso` moved by `ms`, as `YYYY-MM-DDTHH:MM:SSZ`. */
function plus(iso: string, ms: number): string {
  return new Date(Date.parse(iso) + ms).toISOString().replace(".000Z", "Z");
}

/** The instant `iso`, as a SQL literal. */
const at = (iso: string) => `'${iso}'::timestamptz`;
/** A timestamptz column as UTC text, `2026-01-31T21:00:00Z`. */
const ISO = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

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
  p: { code: string; version: number; nameAr: string; price: number; min: number; max: number; allowance: number | null; features: string[]; active: boolean; isPublic: boolean },
): Promise<void> {
  await db.query(
    `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats,
                       report_allowance_per_seat, features, active, public, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[], $10, $11, $12)`,
    [p.code, p.version, p.nameAr, `Plan ${p.code}`, p.price, p.min, p.max, p.allowance, p.features, p.active, p.isPublic, CREATED_AT],
  );
}

/** The founder's hand edit, as admin, in one transaction, with a reason: `set` is the SET list after the reason. */
async function founder(db: Db, clinic: string, set: string): Promise<void> {
  await runTx(db.ownerUrl, null, [
    `SELECT set_config('mada.subscription_cause', 'founder', true)`,
    { sql: `UPDATE subscriptions SET reason = $1, ${set} WHERE clinic_id = $2`, params: [REASON, clinic] },
  ]);
}

/** ind: individual (v1, or v2 when the world has an allowance); ent1/ent2: enterprise v1 (NULL) and v2 (10); clinic: clinic v2. */
type PlanKey = "ind" | "ent1" | "ent2" | "clinic";

type Seed = {
  id: string;
  status: "active" | "past_due" | "trialing" | "read_only" | "cancelled" | "comped";
  plan?: PlanKey;
  seats?: number;
  override?: number;
  /** A SQL expression. Default: S. */
  start?: string;
  /** A SQL expression. Default: E. */
  end?: string;
};

/** An active Individual clinic with 1 seat and the period [S, E). */
const indiv = (id: string, extra: Partial<Seed> = {}): Seed => ({ id, status: "active", plan: "ind", seats: 1, ...extra });

const ENT_V2_ALLOWANCE = 10;
const ENT_OVERRIDE = 50000;

/** The founder's SET list for one clinic. */
function seedSet(s: Seed, indVersion: number): string {
  const plan = {
    ind: ["individual", indVersion],
    ent1: ["enterprise", 1],
    ent2: ["enterprise", 2],
    clinic: ["clinic", 2],
  } as const;
  const planSet = s.plan === undefined ? `plan_code = NULL, plan_version = NULL` : `plan_code = '${plan[s.plan][0]}', plan_version = ${plan[s.plan][1]}`;
  const override = s.override ?? (s.plan === "ent1" || s.plan === "ent2" ? ENT_OVERRIDE : undefined);
  return [
    `status = '${s.status}'`,
    planSet,
    `seats = ${s.seats ?? 1}`,
    `price_per_seat_override_halalas = ${override ?? "NULL"}`,
    `current_period_start = ${s.start ?? at(S_ISO)}`,
    `current_period_end = ${s.end ?? at(E_ISO)}`,
  ].join(", ");
}

/**
 * A template copy with the plan seed and exactly these clinics, each with the
 * subscription the seed gives, and the clock at `T0`. With `allowance`,
 * individual v1 is retired and individual v2 (that allowance) is added, and
 * the clinics on "ind" sit on v2. Clinics on "ent2" sit on enterprise v2
 * (allowance 10), added after the clinics on "ent1" are seeded.
 */
async function world(defer: Defer, tag: string, seeds: Seed[], opts: { allowance?: number } = {}): Promise<Db> {
  const db = await templateCopy(defer, tag);
  await insertPlan(db, { code: "individual", version: 1, nameAr: "الفردي", price: 20000, min: 1, max: 1, allowance: 3, features: [], active: true, isPublic: true });
  await insertPlan(db, { code: "clinic", version: 2, nameAr: "العيادة", price: 15000, min: 2, max: 10, allowance: null, features: ["impact_dashboard"], active: true, isPublic: true });
  await insertPlan(db, { code: "enterprise", version: 1, nameAr: "المؤسسات", price: ENT_OVERRIDE, min: 2, max: 50, allowance: null, features: [], active: true, isPublic: false });
  for (const s of seeds) {
    await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [s.id, `عيادة ${s.id}`, CREATED_AT]);
  }
  const indVersion = opts.allowance === undefined ? 1 : 2;
  const onV1 = (s: Seed) => s.plan !== "ent2" && !(s.plan === "ind" && indVersion === 2);
  for (const s of seeds.filter(onV1)) await founder(db, s.id, seedSet(s, indVersion));
  if (opts.allowance !== undefined) {
    await db.query(`UPDATE plans SET active = false WHERE code = 'individual' AND version = 1`);
    await insertPlan(db, { code: "individual", version: 2, nameAr: "الفردي", price: 20000, min: 1, max: 1, allowance: opts.allowance, features: [], active: true, isPublic: true });
    for (const s of seeds.filter((x) => x.plan === "ind")) await founder(db, s.id, seedSet(s, indVersion));
  }
  if (seeds.some((s) => s.plan === "ent2")) {
    await db.query(`UPDATE plans SET active = false WHERE code = 'enterprise' AND version = 1`);
    await insertPlan(db, { code: "enterprise", version: 2, nameAr: "المؤسسات", price: ENT_OVERRIDE, min: 2, max: 50, allowance: ENT_V2_ALLOWANCE, features: [], active: true, isPublic: false });
    for (const s of seeds.filter((x) => x.plan === "ent2")) await founder(db, s.id, seedSet(s, indVersion));
  }
  await setClock(db, T0);
  return db;
}

/* ─── Calling the functions ────────────────────────────────────────────── */

type Reserved = { answer: "reserved"; id: number };
type Answer = { answer: "unlimited" } | Reserved | { answer: "used_up" };
type State = { limited: false } | { limited: true; used: number; allowed: number };

const RESERVE_SQL = `SELECT public.report_reserve($1::text, $2::text) AS r`;
const SETTLE_SQL = `SELECT public.report_settle($1::text, $2::bigint, $3::text) AS r`;
const STATE_SQL = `SELECT public.report_allowance_state($1::text) AS r`;

/** One call as mada_app in `ctx`'s context (no context when null): the `r` column. */
async function callIn(db: Db, ctx: string | null, sql: string, params: unknown[]): Promise<unknown> {
  return (await runTx(db.url, ctx, [{ sql, params }]))[0].r;
}

/** `report_reserve` for `clinic`, in `ctx`'s context (the clinic's own by default). */
const reserve = (db: Db, clinic: string, kind = "session_report", ctx: string | null = clinic) =>
  callIn(db, ctx, RESERVE_SQL, [clinic, kind]) as Promise<Answer>;
/** `report_settle`, in `ctx`'s context. */
const settle = (db: Db, clinic: string, id: number, outcome: string, ctx: string | null = clinic) =>
  callIn(db, ctx, SETTLE_SQL, [clinic, id, outcome]) as Promise<string>;
/** `report_allowance_state` for `clinic`, in its own context. */
const stateOf = (db: Db, clinic: string) => callIn(db, clinic, STATE_SQL, [clinic]) as Promise<State>;

const RESERVED = { answer: "reserved", id: expect.any(Number) };
const USED_UP = { answer: "used_up" };

/** A reservation that must succeed: its id. */
async function reserved(db: Db, clinic: string): Promise<number> {
  const a = await reserve(db, clinic);
  expect(a, `reserve for ${clinic}`).toEqual(RESERVED);
  return (a as Reserved).id;
}

/** The ledger as admin, in id order, instants as UTC text. */
const ledger = (db: Db, where = "true") =>
  db.query(
    `SELECT id::int AS id, clinic_id, kind, status, ${ISO("period_start")} AS period_start, ${ISO("reserved_at")} AS reserved_at,
            ${ISO("expires_at")} AS expires_at, ${ISO("settled_at")} AS settled_at
     FROM report_generations WHERE ${where} ORDER BY id`,
  );

/** Every ledger row as text, by id, to compare before and after. */
const ledgerText = async (db: Db) => (await db.query(`SELECT x::text AS r FROM report_generations x ORDER BY id`)).map((r) => r.r);

const TIMEOUT = 2 * SERVER_START_MS + 120_000;

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("#144 report allowance, the database (144a-0)", () => {
  it(
    "T2: report_generations has RLS forced with one clinic policy, no grant to mada_app, the three app functions are definer with only mada_app executing, the helper and guard are invoker with nobody executing, and the three triggers are as specified",
    () =>
      withCleanup(async (defer) => {
        // One template copy, no server. On main the table doesn't exist and
        // the five functions and three triggers are missing.
        const db = await templateCopy(defer, "t2");

        expect(
          await db.query(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.report_generations'::regclass`),
          "ENABLE and FORCE row security",
        ).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
        expect(
          await db.query(
            `SELECT policyname, cmd, qual ~ 'clinic_id = current_setting\\(''app\\.clinic_id''' AS using_on_clinic,
                    with_check ~ 'clinic_id = current_setting\\(''app\\.clinic_id''' AS check_on_clinic
             FROM pg_policies WHERE schemaname = 'public' AND tablename = 'report_generations'`,
          ),
          "one FOR ALL clinic_isolation policy, USING and WITH CHECK on clinic_id",
        ).toEqual([{ policyname: "clinic_isolation", cmd: "ALL", using_on_clinic: true, check_on_clinic: true }]);

        // No privilege for mada_app: by the catalog, and by the statements.
        expect(
          (
            await db.query(
              `SELECT p AS priv FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) AS p
               WHERE has_table_privilege('mada_app', 'public.report_generations'::regclass, p) ORDER BY 1`,
            )
          ).map((r) => r.priv),
          "has_table_privilege for mada_app",
        ).toEqual([]);
        expect(
          (await pgError(() => runTx(db.url, "x", [`SELECT count(*) FROM public.report_generations`])))?.code,
          "SELECT as mada_app",
        ).toBe("42501");
        expect(
          (
            await pgError(() =>
              runTx(db.url, "x", [
                `INSERT INTO public.report_generations(clinic_id, kind, period_start, status, reserved_at, expires_at, settled_at)
                 VALUES ('x', 'session_report', now(), 'reserved', now(), now() + interval '15 minutes', NULL)`,
              ]),
            )
          )?.code,
          "INSERT as mada_app",
        ).toBe("42501");

        // The triggers.
        const triggers = await db.query(
          `SELECT t.tgname, t.tgenabled, p.proname,
                  concat_ws(' OR ', CASE WHEN t.tgtype & 4 > 0 THEN 'INSERT' END, CASE WHEN t.tgtype & 16 > 0 THEN 'UPDATE' END,
                            CASE WHEN t.tgtype & 8 > 0 THEN 'DELETE' END, CASE WHEN t.tgtype & 32 > 0 THEN 'TRUNCATE' END) AS events,
                  CASE WHEN t.tgtype & 2 > 0 THEN 'BEFORE' WHEN t.tgtype & 64 > 0 THEN 'INSTEAD OF' ELSE 'AFTER' END AS timing,
                  CASE WHEN t.tgtype & 1 > 0 THEN 'ROW' ELSE 'STATEMENT' END AS level
           FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
           WHERE NOT t.tgisinternal AND t.tgrelid = 'public.report_generations'::regclass ORDER BY t.tgname`,
        );
        expect(triggers, "exactly the three triggers").toEqual([
          { tgname: "report_generations_guard", tgenabled: "O", proname: "report_generation_guard", events: "UPDATE", timing: "BEFORE", level: "ROW" },
          { tgname: "report_generations_no_delete", tgenabled: "O", proname: "payments_refuse", events: "DELETE", timing: "BEFORE", level: "ROW" },
          { tgname: "report_generations_no_truncate", tgenabled: "O", proname: "payments_refuse", events: "TRUNCATE", timing: "BEFORE", level: "STATEMENT" },
        ]);

        // The functions: exactly the five report_* functions, one each.
        const fns = await db.query(
          `SELECT p.proname, p.oid::regprocedure::text AS signature, p.prosecdef, l.lanname AS lang, p.provolatile::text AS volatility,
                  p.proconfig, pg_get_function_result(p.oid) AS result,
                  has_function_privilege('mada_app', p.oid, 'EXECUTE') AS app_may,
                  (p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')) AS public_may,
                  (SELECT coalesce(json_agg(g.who ORDER BY g.who), '[]'::json) FROM (
                     SELECT coalesce(r.rolname, a.grantee::text) AS who FROM aclexplode(p.proacl) a
                       LEFT JOIN pg_roles r ON r.oid = a.grantee WHERE a.grantee <> p.proowner) g) AS non_owner_grantees
           FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
           WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'report\\_%' ORDER BY p.proname`,
        );
        expect(
          Object.fromEntries(fns.map((f) => [f.proname as string, f.signature])),
          "exactly the five functions, with these signatures",
        ).toEqual({
          report_allowance_of: "report_allowance_of(text,timestamp with time zone)",
          report_allowance_state: "report_allowance_state(text)",
          report_generation_guard: "report_generation_guard()",
          report_reserve: "report_reserve(text,text)",
          report_settle: "report_settle(text,bigint,text)",
        });
        const attrs = (name: string) => {
          const f = fns.find((x) => x.proname === name) ?? {};
          return {
            prosecdef: f.prosecdef,
            lang: f.lang,
            volatility: f.volatility,
            result: f.result,
            app_may: f.app_may,
            public_may: f.public_may,
            grantees: f.non_owner_grantees,
            config: f.proconfig,
          };
        };
        const app = (result: string) => ({
          prosecdef: true,
          lang: "plpgsql",
          volatility: "v",
          result,
          app_may: true,
          public_may: false,
          grantees: ["mada_app"],
          config: ["search_path=public, pg_temp"],
        });
        expect(attrs("report_reserve"), "report_reserve: definer, plpgsql, VOLATILE, search_path only, mada_app only").toEqual(app("jsonb"));
        expect(attrs("report_settle"), "report_settle").toEqual(app("text"));
        expect(attrs("report_allowance_state"), "report_allowance_state").toEqual(app("jsonb"));
        expect(attrs("report_allowance_of"), "report_allowance_of: invoker, plpgsql, STABLE, nobody may execute it").toEqual({
          prosecdef: false,
          lang: "plpgsql",
          volatility: "s",
          result: "TABLE(allowed integer, period_start timestamp with time zone)",
          app_may: false,
          public_may: false,
          grantees: [],
          config: ["search_path=public, pg_temp"],
        });
        expect(attrs("report_generation_guard"), "report_generation_guard: invoker trigger function, nobody may execute it").toEqual({
          prosecdef: false,
          lang: "plpgsql",
          volatility: "v",
          result: "trigger",
          app_may: false,
          public_may: false,
          grantees: [],
          config: ["search_path=public, pg_temp"],
        });
      }),
    TIMEOUT,
  );

  it(
    "T3: only an active, past_due or cancelled clinic on a plan with an allowance and a period end is limited, with allowed = allowance x seats; trialing, comped, read_only, Clinic and a NULL allowance are unlimited",
    () =>
      withCleanup(async (defer) => {
        // The clock is S + 10 days, so the past_due clinic's period ended
        // before it: [S - 1 month, S).
        const db = await world(defer, "t3", [
          indiv("ind_active", { status: "active" }),
          indiv("ind_pastdue", { status: "past_due", start: at(PRIOR_START_ISO), end: at(S_ISO) }),
          indiv("ind_cancelled", { status: "cancelled" }),
          { id: "ent_v2", status: "active", plan: "ent2", seats: 4 },
          { id: "trial_none", status: "trialing" },
          indiv("trial_ind", { status: "trialing" }),
          indiv("comped_ind", { status: "comped" }),
          indiv("readonly_ind", { status: "read_only" }),
          { id: "clinic_v2", status: "active", plan: "clinic", seats: 3 },
          { id: "ent_v1", status: "active", plan: "ent1", seats: 2 },
        ]);
        const states: Record<string, State> = {};
        for (const id of ["ind_active", "ind_pastdue", "ind_cancelled", "ent_v2", "trial_none", "trial_ind", "comped_ind", "readonly_ind", "clinic_v2", "ent_v1"]) {
          states[id] = await stateOf(db, id);
        }
        const limited = (allowed: number): State => ({ limited: true, used: 0, allowed });
        const unlimited: State = { limited: false };
        expect(states, "report_allowance_state per clinic").toEqual({
          ind_active: limited(3),
          ind_pastdue: limited(3),
          ind_cancelled: limited(3),
          ent_v2: limited(40),
          trial_none: unlimited,
          trial_ind: unlimited,
          comped_ind: unlimited,
          readonly_ind: unlimited,
          clinic_v2: unlimited,
          ent_v1: unlimited,
        });
      }),
    TIMEOUT,
  );

  it(
    "T4: the count keys on the period that contains the clock, carries across a late renewal and starts again at the next period",
    () =>
      withCleanup(async (defer) => {
        const db = await world(defer, "t4", [indiv("x")], { allowance: 1 });

        // 1. In [S, E): one counted, the second is refused.
        const first = await reserved(db, "x");
        expect(await settle(db, "x", first, "counted"), "settle counted").toBe("settled");
        expect(await stateOf(db, "x"), "used 1 of 1 in the period").toEqual({ limited: true, used: 1, allowed: 1 });
        expect(await reserve(db, "x"), "the second reserve in the period").toEqual(USED_UP);

        // 2. Past E, past_due: a fresh key, the period that starts at E.
        await setClock(db, plus(E_ISO, DAY));
        await founder(db, "x", `status = 'past_due'`);
        expect(await stateOf(db, "x"), "past_due after E: the new key has none").toEqual({ limited: true, used: 0, allowed: 1 });
        const second = await reserved(db, "x");
        expect((await ledger(db, `id = ${second}`))[0].period_start, "the key is E, the old end").toBe(E_ISO);
        expect(await settle(db, "x", second, "counted"), "settle counted").toBe("settled");
        expect(await reserve(db, "x"), "the past_due period is full").toEqual(USED_UP);

        // 3. The renewal paid late: the new stored start is E, the same key.
        await founder(db, "x", `status = 'active', current_period_start = ${at(E_ISO)}, current_period_end = ${at(E2_ISO)}`);
        expect(await stateOf(db, "x"), "the past_due generation is carried into [E, E2)").toEqual({ limited: true, used: 1, allowed: 1 });

        // 4. Past E2, renewal not yet run: the next period, empty.
        await setClock(db, plus(E2_ISO, HOUR));
        expect(await stateOf(db, "x"), "after E2: reset").toEqual({ limited: true, used: 0, allowed: 1 });
      }),
    TIMEOUT,
  );

  it(
    "T5: reserve and settle answer as specified, reservations hold a slot, released rows free it, a settled row can't move, and another clinic's id is unknown",
    () =>
      withCleanup(async (defer) => {
        const db = await world(defer, "t5", [indiv("x"), indiv("y")], { allowance: 2 });

        const a = await reserved(db, "x");
        const b = await reserved(db, "x");
        expect(await reserve(db, "x"), "live reservations count: the third is refused").toEqual(USED_UP);
        expect(await settle(db, "x", b, "released"), "settle b released").toBe("settled");
        const c = await reserved(db, "x");
        expect(await settle(db, "x", a, "counted"), "settle a counted").toBe("settled");
        expect(await settle(db, "x", a, "counted"), "settle a counted again").toBe("already");
        expect(await settle(db, "x", a, "released"), "settle a released after counted").toBe("already");
        expect(await settle(db, "x", b, "counted"), "settle b counted after released").toBe("already");
        expect(await settle(db, "x", 999999, "counted"), "an id that doesn't exist").toBe("unknown");

        const other = await reserved(db, "y");
        expect(await settle(db, "x", other, "counted"), "y's id, settled in x's context").toBe("unknown");

        const row = (id: number, clinic: string, status: string, settled: boolean) => ({
          id,
          clinic_id: clinic,
          kind: "session_report",
          status,
          period_start: S_ISO,
          reserved_at: T0,
          expires_at: plus(T0, 15 * MINUTE),
          settled_at: settled ? T0 : null,
        });
        expect(await ledger(db), "the rows").toEqual([
          row(a, "x", "counted", true),
          row(b, "x", "released", true),
          row(c, "x", "reserved", false),
          row(other, "y", "reserved", false),
        ]);
        expect(await stateOf(db, "x"), "used counts the counted row only").toEqual({ limited: true, used: 1, allowed: 2 });
      }),
    TIMEOUT,
  );

  it(
    "T6: a reservation that is never settled holds its slot for 15 minutes and then stops counting, and can still be counted late",
    () =>
      withCleanup(async (defer) => {
        const db = await world(defer, "t6", [indiv("x")], { allowance: 1 });
        const first = await reserved(db, "x");

        await setClock(db, plus(T0, 14 * MINUTE + 59_000));
        expect(await reserve(db, "x"), "at 14 min 59 s the slot is still held").toEqual(USED_UP);

        await setClock(db, plus(T0, 15 * MINUTE));
        await reserved(db, "x");

        expect(await settle(db, "x", first, "counted"), "the expired reservation, counted").toBe("settled");
        expect(await stateOf(db, "x"), "it counts").toEqual({ limited: true, used: 1, allowed: 1 });
      }),
    TIMEOUT,
  );

  it(
    "T7: a held reservation makes a second reserve for the same clinic wait on an advisory lock of class 5, while another clinic doesn't wait, and the second then gets used_up",
    () =>
      withCleanup(async (defer) => {
        const db = await world(defer, "t7", [indiv("x"), indiv("z")], { allowance: 1 });

        // A: reserves in x and stays open.
        const a = await clientOn(db.url, defer);
        await a.query("BEGIN");
        await a.query(`SELECT set_config('app.clinic_id', 'x', true)`);
        expect((await a.query(RESERVE_SQL, ["x", "session_report"])).rows[0].r, "A reserves").toEqual(RESERVED);

        // B: x again, not awaited.
        const b = await clientOn(db.url, defer);
        await b.query("BEGIN");
        await b.query(`SELECT set_config('app.clinic_id', 'x', true)`);
        const bPid = await backendPid(b);
        const bRun = startOn(b, RESERVE_SQL, ["x", "session_report"]);
        const wait = await lockWait(db, bPid);
        expect({ type: wait.wait_event_type, event: wait.wait_event }, "B waits on an advisory lock").toEqual({ type: "Lock", event: "advisory" });
        expect(await Promise.race([bRun.then(() => "settled"), sleep(1000).then(() => "pending")]), "B is unsettled after 1 s").toBe("pending");
        expect(
          await db.query(`SELECT classid::int AS classid, objsubid::int AS objsubid FROM pg_locks WHERE pid = $1 AND locktype = 'advisory' AND NOT granted`, [bPid]),
          "B's ungranted lock: class 5, two-key form",
        ).toEqual([{ classid: 5, objsubid: 2 }]);

        // C: another clinic, while A is still open.
        const c = await clientOn(db.url, defer);
        await c.query("BEGIN");
        await c.query(`SELECT set_config('app.clinic_id', 'z', true)`);
        const cOutcome = await Promise.race([startOn(c, RESERVE_SQL, ["z", "session_report"]), sleep(5000).then(() => "waiting")]);
        expect(cOutcome, "C, another clinic, doesn't wait").toEqual({ rows: [{ r: RESERVED }] });

        // A commits; B is let through and finds the slot taken.
        await a.query("COMMIT");
        const bOutcome = await Promise.race([bRun, sleep(5000).then(() => "still waiting")]);
        expect(bOutcome, "B after A's commit").toEqual({ rows: [{ r: USED_UP }] });
        await b.query("COMMIT");
        await c.query("COMMIT");

        expect(await ledger(db), "one row for x (A's), one for z (C's)").toEqual([
          expect.objectContaining({ clinic_id: "x", status: "reserved" }),
          expect.objectContaining({ clinic_id: "z", status: "reserved" }),
        ]);
      }),
    TIMEOUT,
  );

  it(
    "T8: a clinic other than the context, no context, a NULL or blank argument, an unknown kind or an unknown outcome is refused with 42501 or 22023 and writes nothing",
    () =>
      withCleanup(async (defer) => {
        const db = await world(defer, "t8", [indiv("x"), indiv("y")], { allowance: 3 });
        const id = await reserved(db, "x");
        const before = await ledgerText(db);
        expect(before, "setup: one row").toHaveLength(1);

        type Case = { label: string; ctx: string | null; sql: string; params: unknown[]; code: string };
        const cases: Case[] = [];
        const add = (label: string, ctx: string | null, sql: string, params: unknown[], code: string) => cases.push({ label, ctx, sql, params, code });
        // The context, 42501.
        add("reserve for y in x's context", "x", RESERVE_SQL, ["y", "session_report"], "42501");
        add("settle for y in x's context", "x", SETTLE_SQL, ["y", id, "counted"], "42501");
        add("state for y in x's context", "x", STATE_SQL, ["y"], "42501");
        add("reserve with no context", null, RESERVE_SQL, ["x", "session_report"], "42501");
        add("settle with no context", null, SETTLE_SQL, ["x", id, "counted"], "42501");
        add("state with no context", null, STATE_SQL, ["x"], "42501");
        // The arguments, 22023.
        for (const clinic of [null, "", "   "]) {
          const shown = clinic === null ? "NULL" : JSON.stringify(clinic);
          add(`reserve with clinic ${shown}`, "x", RESERVE_SQL, [clinic, "session_report"], "22023");
          add(`settle with clinic ${shown}`, "x", SETTLE_SQL, [clinic, id, "counted"], "22023");
          add(`state with clinic ${shown}`, "x", STATE_SQL, [clinic], "22023");
        }
        for (const kind of [null, "", "   ", "handout"]) {
          add(`reserve with kind ${kind === null ? "NULL" : JSON.stringify(kind)}`, "x", RESERVE_SQL, ["x", kind], "22023");
        }
        add("settle with a NULL id", "x", SETTLE_SQL, ["x", null, "counted"], "22023");
        for (const outcome of [null, "", "   ", "done"]) {
          add(`settle with outcome ${outcome === null ? "NULL" : JSON.stringify(outcome)}`, "x", SETTLE_SQL, ["x", id, outcome], "22023");
        }

        const got: Record<string, string | undefined> = {};
        for (const k of cases) got[k.label] = (await pgError(() => callIn(db, k.ctx, k.sql, k.params)))?.code ?? "no error";
        expect(got, "the SQLSTATE of each refused call").toEqual(Object.fromEntries(cases.map((k) => [k.label, k.code])));
        expect(await ledgerText(db), "nothing is written: the one row is as it was").toEqual(before);
      }),
    TIMEOUT,
  );

  it(
    "T9: a settled row can't change, a reserved row changes only to counted or released with a settle time, nothing is deleted or truncated, and each CHECK refuses exactly its own rule",
    () =>
      withCleanup(async (defer) => {
        const db = await world(defer, "t9", [indiv("x")], { allowance: 3 });

        const INSERT = `INSERT INTO report_generations(clinic_id, kind, period_start, status, reserved_at, expires_at, settled_at)
                        VALUES ('x', $1, $2, $3, $4, $5, $6) RETURNING id::int AS id`;
        const reservedAt = T0;
        const expiresAt = plus(T0, 15 * MINUTE);
        /** One insert as admin. Defaults: a valid reserved row. */
        const insert = (o: { kind?: string; status?: string; expires?: string; settled?: string | null } = {}) =>
          db.query(INSERT, [o.kind ?? "session_report", S_ISO, o.status ?? "reserved", reservedAt, o.expires ?? expiresAt, o.settled === undefined ? null : o.settled]);
        const newRow = async (o: Parameters<typeof insert>[0] = {}) => Number((await insert(o))[0].id);
        const refusedWith = async (label: string, sql: string, params: unknown[] = []) =>
          expect((await pgError(() => db.query(sql, params)))?.code ?? "no error", label).toBe("55000");

        // The guard.
        const counted = await newRow({ status: "counted", settled: T0 });
        await refusedWith("counted -> released", `UPDATE report_generations SET status = 'released' WHERE id = $1`, [counted]);
        const open = await newRow();
        await refusedWith("reserved: period_start", `UPDATE report_generations SET period_start = $2 WHERE id = $1`, [open, E_ISO]);
        await refusedWith("reserved: kind", `UPDATE report_generations SET kind = 'handout' WHERE id = $1`, [open]);
        await refusedWith("reserved: expires_at", `UPDATE report_generations SET expires_at = $2 WHERE id = $1`, [open, plus(T0, 20 * MINUTE)]);
        await refusedWith("reserved -> reserved with a settled_at (the guard runs before the CHECKs)", `UPDATE report_generations SET settled_at = $2 WHERE id = $1`, [open, T0]);
        await refusedWith("DELETE", `DELETE FROM report_generations WHERE id = $1`, [open]);
        await refusedWith("TRUNCATE", `TRUNCATE report_generations`);
        expect(
          (await ledger(db)).map((r) => ({ id: r.id, status: r.status, period_start: r.period_start, expires_at: r.expires_at, settled_at: r.settled_at })),
          "none of the refused statements changed a row",
        ).toEqual([
          { id: counted, status: "counted", period_start: S_ISO, expires_at: expiresAt, settled_at: T0 },
          { id: open, status: "reserved", period_start: S_ISO, expires_at: expiresAt, settled_at: null },
        ]);

        // Control: the one allowed move.
        await db.query(`UPDATE report_generations SET status = 'counted', settled_at = $2 WHERE id = $1`, [open, T0]);
        expect((await ledger(db, `id = ${open}`))[0], "reserved -> counted with settled_at").toMatchObject({ status: "counted", settled_at: T0 });

        // The CHECKs, each insert breaking exactly one rule (Postgres reports
        // the alphabetically first failing CHECK).
        const checks: Record<string, { code?: string; constraint?: string } | null> = {};
        const attempt = async (label: string, o: Parameters<typeof insert>[0]) => {
          const e = await pgError(() => insert(o));
          checks[label] = e === null ? null : { code: e.code, constraint: e.constraint };
        };
        await attempt("kind handout", { kind: "handout" });
        await attempt("status done with settled_at", { status: "done", settled: T0 });
        await attempt("expires_at = reserved_at", { expires: reservedAt });
        await attempt("reserved with settled_at", { settled: T0 });
        await attempt("counted without settled_at", { status: "counted" });
        const check = (constraint: string) => ({ code: "23514", constraint });
        expect(checks, "each CHECK, by constraint name").toEqual({
          "kind handout": check("report_generations_kind_check"),
          "status done with settled_at": check("report_generations_status_check"),
          "expires_at = reserved_at": check("report_generations_expiry_check"),
          "reserved with settled_at": check("report_generations_settled_check"),
          "counted without settled_at": check("report_generations_settled_check"),
        });
        expect(await pgError(() => insert()), "control: a valid reserved insert succeeds").toBeNull();
      }),
    TIMEOUT,
  );

  it(
    "T10: the count is per clinic: one clinic at its allowance doesn't use up another's",
    () =>
      withCleanup(async (defer) => {
        const db = await world(defer, "t10", [indiv("k1"), indiv("k2")], { allowance: 1 });

        const first = await reserved(db, "k1");
        expect(await settle(db, "k1", first, "counted"), "k1 counts its one").toBe("settled");
        expect(await reserve(db, "k1"), "k1 is used up").toEqual(USED_UP);
        await reserved(db, "k2");

        expect({ k1: await stateOf(db, "k1"), k2: await stateOf(db, "k2") }, "the states before k2 settles").toEqual({
          k1: { limited: true, used: 1, allowed: 1 },
          k2: { limited: true, used: 0, allowed: 1 },
        });
      }),
    TIMEOUT,
  );
});
