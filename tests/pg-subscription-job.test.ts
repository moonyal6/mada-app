import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import {
  SERVER_START_MS,
  createTestDb,
  freePort,
  makeDataDir,
  migrate,
  signIn,
  startServer,
  testDatabaseUrl,
  withCleanup,
  type Server,
  type TestDb,
} from "./pg/harness.mjs";

// SJ1–SJ11 of #133 (subscriptions change state on their dates), written
// before the implementation, in a separate session, from the approved spec
// (v3). PR 133-0 ships them with no script, so every one is red on main by
// design, until 133a merges.
//
// What each does on main, where scripts/subscription-job.mjs doesn't exist:
// the fixtures and controls pass, then
//  - SJ1–SJ8: the dynamic import of the script rejects ERR_MODULE_NOT_FOUND.
//  - SJ9: the founder run (control) exits 0, then the same import rejects.
//  - SJ10: the first POST (control) answers 201, then the same import rejects.
//  - SJ11: the spawned CLI exits 1 with "Cannot find module" and no JSON line
//    on stdout (a), (b), (c), (f); exit 1, not 2 (d); exit 1 with no event (e).
//
// "Admin" is the harness superuser (`db.ownerUrl`). Fixture rows are written
// as admin in one transaction with cause founder and a reason: the 0018
// trigger gives each new clinic a comped row, then each row is updated to its
// status, plan and period. E is the boundary instant used throughout; times
// are bound parameters, never database-clock text. "New events" are
// `subscription_events` rows with an id above the max taken before the run.
// "Unchanged" means `row::text` is equal. `at` is real time, so it is never
// compared with the fixed `now`.
//
// The module is loaded inside each test, after its controls, through a
// computed file URL, so `tsc` doesn't resolve it and typecheck stays green on
// main. The helpers are copied from pg-subscriptions.test.ts,
// pg-founder.test.ts, pg-seats.test.ts, pg-read-only.test.ts and
// verify/sentry.mjs. Nothing is shared.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const JOB_PATH = path.join(ROOT, "scripts", "subscription-job.mjs");
const JOB_URL = pathToFileURL(JOB_PATH).href;
const FOUNDER_PATH = path.join(ROOT, "scripts", "founder.mjs");

/** A test that pays for the one-time migrating server start (the template build), with no server of its own. */
const NO_SERVER_MS = SERVER_START_MS + 120_000;
/** A test with one server of its own. */
const ONE_SERVER_MS = 2 * SERVER_START_MS + 120_000;
/** SJ4 and SJ5 wait for the runs' lock waits (at most 10 s each) on top of the template build. */
const LOCK_TEST_MS = NO_SERVER_MS + 60_000;
/** SJ6: the template build, then (d) at most 30 s and (e) at most 45 s, with room (at least 120 s for (e)). */
const SJ6_MS = NO_SERVER_MS + 30_000 + 120_000 + 60_000;
/** SJ11: the template build, then eight CLI runs of at most 30 s each, with room. */
const SJ11_MS = NO_SERVER_MS + 8 * 30_000 + 60_000;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const FIXTURE_REASON = "اختبار";
const REFUSED = "لا يمكن تنفيذ هذا الإجراء لأن العيادة في وضع القراءة فقط.";
const APP_NAME = "mada-subscription-job";

const DAY = 86_400_000;
/** E: 00:00 Riyadh on 2031-03-01, which is 2031-02-28T21:00:00Z. */
const E_ISO = "2031-03-01T00:00:00+03:00";
const E_MS = Date.parse(E_ISO);
/** S: the start of every fixture's period unless it says otherwise. */
const S_ISO = "2031-01-01T00:00:00+03:00";
const iso = (ms: number) => new Date(ms).toISOString();
/** E plus `ms`, as an ISO string (a fixture's end). */
const endAt = (ms: number) => iso(E_MS + ms);
/** E plus `ms`, as the job's `now`. */
const nowAt = (ms: number) => new Date(E_MS + ms);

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

/** A fresh database migrated by one server start. Built once, by the first test that needs it. */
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

/** A template copy for one test (c1 with its comped subscription), dropped by `defer`. */
async function templateCopy(defer: Defer, tag: string): Promise<Db> {
  const db = await copyOf(await migratedTemplate(), tag);
  defer(db.drop);
  return db;
}

/** `url` with another role as its user. Trust auth locally and in CI, so no password. */
function asRole(url: string, role: string) {
  const u = new URL(url);
  u.username = role;
  u.password = "";
  return u.href;
}

/** The session_user a connection on `url` gets. */
const sessionUserOn = async (url: string) => (await runOn(url, `SELECT session_user AS r`))[0].r as string;

/* ─── Fixtures ─────────────────────────────────────────────────────────── */

type Fx = {
  id: string;
  status: string;
  /** An ISO instant, or null for no end. */
  end: string | null;
  /** An ISO instant. Default S. */
  start?: string;
  /** On plan clinic v1. */
  plan?: boolean;
  /** The clinic exists already (c1): only its subscription is updated. */
  existing?: boolean;
  name?: string;
  reason?: string;
};

/** Inserts the active plan `clinic` v1 as admin, if it isn't there. */
async function ensureClinicPlan(db: Db) {
  await db.query(
    `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats,
                       report_allowance_per_seat, features, active, public, created_at)
     VALUES ('clinic', 1, 'خطة', 'Plan', 2000, 2, 50, NULL, '{impact_dashboard}'::text[], true, true, $1)
     ON CONFLICT DO NOTHING`,
    [CREATED_AT],
  );
}

/**
 * Writes the fixtures as admin in one transaction with cause founder: a clinic
 * each (c1 is never listed; it exists), then its subscription updated to the
 * given status, plan and period.
 */
async function seed(db: Db, fixtures: Fx[]) {
  if (fixtures.some((f) => f.plan)) await ensureClinicPlan(db);
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
    for (const f of fixtures) {
      if (!f.existing) {
        await client.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [f.id, f.name ?? `عيادة ${f.id}`, CREATED_AT]);
      }
      await client.query(
        `UPDATE subscriptions
         SET status = $2, plan_code = $3::text, plan_version = $4::integer,
             current_period_start = $5, current_period_end = $6, reason = $7
         WHERE clinic_id = $1`,
        [f.id, f.status, f.plan ? "clinic" : null, f.plan ? 1 : null, f.start ?? S_ISO, f.end, f.reason ?? FIXTURE_REASON],
      );
    }
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/** SJ1's fixtures: five due clinics, a due past_due one, and the controls (c1 is the sixth control, already there). */
const sj1Fixtures = (): Fx[] => [
  { id: "cT", status: "trialing", end: endAt(0) },
  { id: "cTp", status: "trialing", end: endAt(0), plan: true },
  { id: "cC", status: "comped", end: endAt(0) },
  { id: "cX", status: "cancelled", end: endAt(0) },
  { id: "cA", status: "active", end: endAt(0), plan: true },
  { id: "cP", status: "past_due", end: endAt(-14 * DAY), plan: true },
  { id: "cN", status: "comped", end: null },
  { id: "cTn", status: "trialing", end: null },
  { id: "cR", status: "read_only", end: endAt(-30 * DAY) },
  { id: "cAf", status: "active", end: endAt(30 * DAY), plan: true },
  { id: "cPn", status: "past_due", end: endAt(0), plan: true },
];

/** What a run at E does to SJ1's fixtures, in clinic-id order. */
const SJ1_STEPS: Step[] = [
  step("cA", "active", "past_due"),
  step("cC", "comped", "read_only"),
  step("cP", "past_due", "read_only"),
  step("cT", "trialing", "read_only"),
  step("cTp", "trialing", "read_only"),
  step("cX", "cancelled", "read_only"),
];

/* ─── Reading the database ─────────────────────────────────────────────── */

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** The rows of one table, as text, sorted. */
const tableText = async (db: Db, table: string) =>
  (await db.query(`SELECT t::text AS r FROM ${quoteIdent(table)} t ORDER BY 1`)).map((r) => r.r as string);

/** Every public table except the two subscription tables, as sorted row text, by table. */
async function otherTables(db: Db): Promise<Record<string, string[]>> {
  const names = (
    await db.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
         AND table_name NOT IN ('subscriptions', 'subscription_events') ORDER BY 1`,
    )
  ).map((r) => r.table_name as string);
  const out: Record<string, string[]> = {};
  for (const name of names) out[name] = await tableText(db, name);
  return out;
}

/** Both subscription tables, as sorted row text. */
const subscriptionState = async (db: Db) => ({
  subscriptions: await tableText(db, "subscriptions"),
  events: await tableText(db, "subscription_events"),
});

/** Each subscription's `row::text`, by clinic. */
async function rowMap(db: Db): Promise<Record<string, string>> {
  return Object.fromEntries((await db.query(`SELECT clinic_id, s::text AS r FROM subscriptions s`)).map((r) => [r.clinic_id as string, r.r as string]));
}

/** Each subscription's status, by clinic. */
async function statuses(db: Db): Promise<Record<string, string>> {
  return Object.fromEntries((await db.query(`SELECT clinic_id, status FROM subscriptions`)).map((r) => [r.clinic_id as string, r.status as string]));
}

const lastEventId = async (db: Db) => Number((await db.query(`SELECT coalesce(max(id), 0) AS n FROM subscription_events`))[0].n);

/** True when the clinic's period end is the instant `end` (ISO). */
async function endIs(db: Db, clinic: string, end: string | null): Promise<boolean> {
  const rows = await db.query(`SELECT current_period_end IS NOT DISTINCT FROM $2::timestamptz AS same FROM subscriptions WHERE clinic_id = $1`, [clinic, end]);
  return rows[0]?.same === true;
}

/**
 * The events with an id above `after`, in id order, as steps, plus every way
 * one of them breaks the contract: not cause `scheduled_job`, not `db_role`,
 * or any key besides `status` differing between the old and the new row
 * (timestamps compared as timestamptz).
 */
async function newEvents(db: Db, after: number, role: string): Promise<{ steps: Step[]; problems: string[] }> {
  const rows = await db.query(
    `SELECT id, clinic_id, cause, db_role,
            old_values->>'status' AS old_status, new_values->>'status' AS new_status,
            (old_values - 'status' - 'current_period_start' - 'current_period_end')
              = (new_values - 'status' - 'current_period_start' - 'current_period_end') AS same_rest,
            (old_values->>'current_period_start')::timestamptz = (new_values->>'current_period_start')::timestamptz AS same_start,
            (old_values->>'current_period_end')::timestamptz IS NOT DISTINCT FROM (new_values->>'current_period_end')::timestamptz AS same_end
     FROM subscription_events WHERE id > $1 ORDER BY id`,
    [after],
  );
  const steps: Step[] = [];
  const problems: string[] = [];
  for (const r of rows) {
    const label = `event ${r.id} of ${r.clinic_id}`;
    steps.push(step(r.clinic_id as string, r.old_status as string, r.new_status as string));
    if (r.cause !== "scheduled_job") problems.push(`${label}: cause ${String(r.cause)}`);
    if (r.db_role !== role) problems.push(`${label}: db_role ${String(r.db_role)}, want ${role}`);
    if (r.same_rest !== true) problems.push(`${label}: a key besides status differs`);
    if (r.same_start !== true) problems.push(`${label}: current_period_start differs`);
    if (r.same_end !== true) problems.push(`${label}: current_period_end differs`);
  }
  return { steps, problems };
}

/* ─── The module ───────────────────────────────────────────────────────── */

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

function step(clinicId: string, from: string, to: string): Step {
  return { clinicId, from, to };
}

/** The script, imported by a computed URL: on main it rejects ERR_MODULE_NOT_FOUND. */
async function loadJob(): Promise<Job> {
  return (await import(JOB_URL)) as Job;
}

type Reported = { error: unknown; context: ReportContext };
type Ran = { result: JobResult | null; error: unknown; reports: Reported[]; ms: number };

/** One run: its result or the error it rejected with, every `report` call, and how long it took. */
async function runJob(job: Job, connectionString: string, now: Date): Promise<Ran> {
  const reports: Reported[] = [];
  const t0 = Date.now();
  let result: JobResult | null = null;
  let error: unknown = null;
  try {
    result = await job.runSubscriptionJob({
      connectionString,
      now,
      report: (e, context) => {
        reports.push({ error: e, context });
      },
    });
  } catch (e) {
    error = e;
  }
  return { result, error, reports, ms: Date.now() - t0 };
}

/** The run's result; a rejection is rethrown. */
function must(ran: Ran): JobResult {
  if (ran.result === null) throw ran.error instanceof Error ? ran.error : new Error(`the run rejected with ${String(ran.error)}`);
  return ran.result;
}

const codeOf = (e: unknown) => (e as { code?: string } | null)?.code;

/** The Postgres error a statement fails with, or null when it succeeds. */
async function pgError(run: () => Promise<unknown>): Promise<{ code?: string; message: string } | null> {
  try {
    await run();
    return null;
  } catch (e) {
    return { code: codeOf(e), message: (e as Error).message };
  }
}

/** One statement as admin in a transaction with `cause`, always rolled back; the Postgres error, or null. */
async function triedAndRolledBack(db: Db, cause: string, sql: string, params?: unknown[]) {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  client.on("error", () => {});
  await client.connect();
  try {
    return await pgError(async () => {
      await client.query("BEGIN");
      await client.query(`SELECT set_config('mada.subscription_cause', $1, true)`, [cause]);
      await client.query(sql, params);
    });
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end().catch(() => {});
  }
}

/** A BEFORE UPDATE trigger on subscriptions, for the rows `when` selects (a boolean SQL expression on OLD and NEW). */
async function plant(db: Db, name: string, when: string, body: string) {
  await db.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} RETURN NEW; END $$`);
  await db.query(`CREATE TRIGGER ${name} BEFORE UPDATE ON subscriptions FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION ${name}()`);
}

const PLANTED_MESSAGE = "planted failure 133";
const SECRET_DETAIL = "سبب-سري-133";
const SECRET_NAME = "عيادة-سرية-133";
const RAISE_PLANTED = `RAISE EXCEPTION '${PLANTED_MESSAGE}' USING ERRCODE = 'P0001', DETAIL = '${SECRET_DETAIL}';`;

/** An admin transaction that holds the lock on one clinic's subscription row until it is released. */
async function holdLock(db: Db, clinic: string) {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  client.on("error", () => {});
  await client.connect();
  let open = true;
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
    await client.query(`SELECT 1 FROM subscriptions WHERE clinic_id = $1 FOR NO KEY UPDATE`, [clinic]);
  } catch (e) {
    await client.end().catch(() => {});
    throw e;
  }
  return {
    client,
    /** Ends the transaction (once) and closes the connection. */
    release: async (how: "COMMIT" | "ROLLBACK") => {
      if (!open) return;
      open = false;
      try {
        await client.query(how);
      } finally {
        await client.end().catch(() => {});
      }
    },
  };
}

/** Polls pg_stat_activity until `want` job backends on `db` wait on a lock, for up to 8 s; the last count. */
async function lockWaiters(db: Db, want: number): Promise<number> {
  const until = Date.now() + 8000;
  for (;;) {
    const n = Number(
      (
        await db.query(
          `SELECT count(*) AS n FROM pg_stat_activity
           WHERE datname = $1 AND application_name = $2 AND wait_event_type = 'Lock'`,
          [db.name, APP_NAME],
        )
      )[0].n,
    );
    if (n >= want || Date.now() > until) return n;
    await sleep(50);
  }
}

/** Terminates every job backend left on `db`. */
const terminateJobBackends = (db: Db) =>
  runOn(testDatabaseUrl(), `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND application_name = $2`, [db.name, APP_NAME]);

/* ─── The CLI and its stand-ins ────────────────────────────────────────── */

type Cli = { code: number | null; stdout: string; stderr: string; ms: number; timedOut: boolean };

/**
 * Spawns `node scripts/subscription-job.mjs` with no arguments, never through
 * a shell, in a new empty directory, with PATH plus `env` as its environment.
 * A run still going after 30 s is killed, by its PID, and says so.
 */
function runCli(env: Record<string, string>): Promise<Cli> {
  const cwd = mkdtempSync(path.join(tmpdir(), "mada-subscription-job-"));
  const childEnv: Record<string, string> = { PATH: process.env.PATH ?? "", ...env };
  const t0 = Date.now();
  return new Promise<Cli>((resolve, reject) => {
    const child = spawn(process.execPath, [JOB_PATH], { cwd, env: childEnv as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (stdout += d));
    child.stderr.on("data", (d: string) => (stderr += d));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, 30_000);
    child.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, ms: Date.now() - t0, timedOut });
    });
  }).finally(() => rmSync(cwd, { recursive: true, force: true }));
}

/** The one JSON line a run printed; a different stdout throws with what the run said. */
function jsonLine(ran: Cli): JobResult {
  const body = ran.stdout.endsWith("\n") ? ran.stdout.slice(0, -1) : ran.stdout;
  const said = `exit ${String(ran.code)}\nstdout: ${JSON.stringify(ran.stdout)}\nstderr: ${ran.stderr}`;
  if (body === "" || body.includes("\n")) throw new Error(`stdout is not exactly one line.\n${said}`);
  try {
    return JSON.parse(body) as JobResult;
  } catch {
    throw new Error(`stdout is not JSON.\n${said}`);
  }
}

type SentryEvent = {
  environment?: string;
  tags?: Record<string, string>;
  exception?: { values?: { type?: string; value?: string }[] };
};

/** A stand-in for Sentry's ingest (verify/sentry.mjs): every envelope body as text, and every event item parsed. */
async function startIngest(defer: Defer) {
  const bodies: string[] = [];
  const events: SentryEvent[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      let body = Buffer.concat(chunks);
      if (req.headers["content-encoding"] === "gzip") body = gunzipSync(body);
      const text = body.toString("utf8");
      bodies.push(text);
      const lines = text.split("\n");
      for (let i = 1; i < lines.length - 1; i++) {
        let header: { type?: string };
        try {
          header = JSON.parse(lines[i]) as { type?: string };
        } catch {
          continue;
        }
        if (header.type === "event") events.push(JSON.parse(lines[i + 1]) as SentryEvent);
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  defer(
    () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  );
  const { port } = server.address() as AddressInfo;
  return { dsn: `http://public@127.0.0.1:${port}/1`, bodies, events };
}

/** A TCP server that accepts connections and never answers; its port. */
async function startBlackHole(defer: Defer): Promise<number> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  defer(
    () =>
      new Promise<void>((done) => {
        for (const s of sockets) s.destroy();
        server.close(() => done());
      }),
  );
  return (server.address() as AddressInfo).port;
}

/** `url` with a planted password. Trust auth locally and in CI, so the server ignores it. */
function withSecret(url: string, secret: string): string {
  const u = new URL(url);
  u.password = secret;
  return u.href;
}

/* ─── The read-only server (pg-read-only.test.ts) ──────────────────────── */

let ipCount = 0;

/** One JSON request with a fresh X-Real-IP; the status and parsed body. */
async function call(server: Server, method: string, urlPath: string, cookie: string, body?: unknown) {
  ipCount++;
  const headers: Record<string, string> = {
    "X-Real-IP": `10.133.${Math.floor(ipCount / 250)}.${(ipCount % 250) + 1}`,
    Cookie: cookie,
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(server.base + urlPath, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let json: unknown = undefined;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text };
}

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("subscriptions change state on their dates (#133)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "SJ1: a trial, a comp and a cancellation that reach their end go read_only, an active period that ends goes past_due and an unpaid grace that runs out goes read_only, one event each, one second early changes nothing",
    () =>
      withCleanup(async (defer) => {
        // Done-when "once, on the right day, recorded", "fixed clock". Template
        // copy, no server. On main the controls pass, then the import fails.
        const db = await templateCopy(defer, "sj1");
        await seed(db, sj1Fixtures());
        const role = await sessionUserOn(db.ownerUrl);
        expect(
          await statuses(db),
          "setup: statuses of the fixtures and the controls",
        ).toMatchObject({
          c1: "comped", cT: "trialing", cTp: "trialing", cC: "comped", cX: "cancelled", cA: "active", cP: "past_due",
          cN: "comped", cTn: "trialing", cR: "read_only", cAf: "active", cPn: "past_due",
        });
        expect(await db.query(`SELECT current_period_end FROM subscriptions WHERE clinic_id = 'c1'`), "setup: c1 has no end").toEqual([
          { current_period_end: null },
        ]);
        expect(await endIs(db, "cA", E_ISO), "setup: cA ends at E").toBe(true);
        const rowsBefore = await rowMap(db);
        const othersBefore = await otherTables(db);
        const eventsBefore = await lastEventId(db);

        const job = await loadJob();

        // One second before E: nothing.
        const early = await runJob(job, db.ownerUrl, nowAt(-1000));
        const earlyResult = must(early);
        expect({ changed: earlyResult.changed, failed: earlyResult.failed, reports: early.reports.length }, "E - 1 s: nothing changes").toEqual({
          changed: [],
          failed: [],
          reports: 0,
        });
        expect(await lastEventId(db), "E - 1 s: no new event").toBe(eventsBefore);
        expect(await rowMap(db), "E - 1 s: every row unchanged").toEqual(rowsBefore);

        // At E: the six steps, in clinic-id order.
        const at = await runJob(job, db.ownerUrl, nowAt(0));
        const result = must(at);
        expect(result.changed, "E: changed, in clinic-id order").toEqual(SJ1_STEPS);
        expect(result.failed, "E: failed").toEqual([]);
        expect(at.reports, "E: report is never called").toEqual([]);
        expect(result.now, "E: now, as the ISO string").toBe(nowAt(0).toISOString());
        expect({ database: result.target.database, role: result.target.role }, "E: target").toEqual({ database: db.name, role });

        const events = await newEvents(db, eventsBefore, role);
        expect(events.problems, "E: every event's shape").toEqual([]);
        expect(events.steps, "E: exactly one event per step, in order").toEqual(SJ1_STEPS);

        const rowsAfter = await rowMap(db);
        const flipped = new Set(SJ1_STEPS.map((s) => s.clinicId));
        for (const [id, text] of Object.entries(rowsBefore)) {
          if (!flipped.has(id)) expect(rowsAfter[id], `E: control ${id} unchanged`).toBe(text);
        }
        expect(await statuses(db), "E: statuses after").toMatchObject({
          cA: "past_due", cC: "read_only", cP: "read_only", cT: "read_only", cTp: "read_only", cX: "read_only",
          c1: "comped", cN: "comped", cTn: "trialing", cR: "read_only", cAf: "active", cPn: "past_due",
        });
        expect(await otherTables(db), "every other public table is unchanged").toEqual(othersBefore);
      }),
    NO_SERVER_MS,
  );

  it(
    "SJ2: a run after missed runs applies everything that came due, an active period that ended long ago takes two steps in one run, a comp is caught up on the first run after its end, and grace is exactly 14 x 24 hours",
    () =>
      withCleanup(async (defer) => {
        // Done-when "missed day caught up", "fixed clock". Template copies, no
        // server. On main the controls pass, then the import fails.
        const dbA = await templateCopy(defer, "sj2a");
        await seed(dbA, [
          { id: "cA2", status: "active", end: endAt(0), plan: true },
          { id: "cT2", status: "trialing", end: endAt(0) },
        ]);
        const roleA = await sessionUserOn(dbA.ownerUrl);
        expect(await statuses(dbA), "(a) setup").toMatchObject({ cA2: "active", cT2: "trialing" });
        const eventsA = await lastEventId(dbA);

        const b = await templateCopy(defer, "sj2b");
        await seed(b, [{ id: "cM", status: "comped", end: endAt(0) }]);
        expect(await statuses(b), "(b) setup").toMatchObject({ cM: "comped" });

        const c = await templateCopy(defer, "sj2c");
        await seed(c, [{ id: "cG", status: "past_due", end: endAt(0), plan: true }]);
        expect(await statuses(c), "(c) setup").toMatchObject({ cG: "past_due" });

        const job = await loadJob();

        // (a) One run at E + 20 d: cA2 takes both steps, cT2 one.
        const a = must(await runJob(job, dbA.ownerUrl, nowAt(20 * DAY)));
        const stepsA = [step("cA2", "active", "past_due"), step("cA2", "past_due", "read_only"), step("cT2", "trialing", "read_only")];
        expect(a.changed, "(a) changed holds both steps of cA2, in order, then cT2's").toEqual(stepsA);
        expect(a.failed, "(a) failed").toEqual([]);
        const eventsOfA = await newEvents(dbA, eventsA, roleA);
        expect(eventsOfA.problems, "(a) the events' shape").toEqual([]);
        expect(eventsOfA.steps, "(a) the events, in id order").toEqual(stepsA);
        expect(await statuses(dbA), "(a) statuses").toMatchObject({ cA2: "read_only", cT2: "read_only" });

        // (b) Runs at E - 1 d (nothing), E + 3 d (one event), E + 4 d (nothing).
        const roleB = await sessionUserOn(b.ownerUrl);
        const eventsB = await lastEventId(b);
        expect(must(await runJob(job, b.ownerUrl, nowAt(-DAY))).changed, "(b) E - 1 d: changed").toEqual([]);
        expect(await lastEventId(b), "(b) E - 1 d: no event").toBe(eventsB);
        expect(must(await runJob(job, b.ownerUrl, nowAt(3 * DAY))).changed, "(b) E + 3 d: changed").toEqual([step("cM", "comped", "read_only")]);
        const afterB = await newEvents(b, eventsB, roleB);
        expect({ steps: afterB.steps, problems: afterB.problems }, "(b) E + 3 d: exactly one event").toEqual({
          steps: [step("cM", "comped", "read_only")],
          problems: [],
        });
        const eventsB2 = await lastEventId(b);
        expect(must(await runJob(job, b.ownerUrl, nowAt(4 * DAY))).changed, "(b) E + 4 d: changed").toEqual([]);
        expect(await lastEventId(b), "(b) E + 4 d: no event").toBe(eventsB2);

        // (c) Grace: one second short of 14 d stays, 14 d exactly goes.
        const roleC = await sessionUserOn(c.ownerUrl);
        const eventsC = await lastEventId(c);
        expect(must(await runJob(job, c.ownerUrl, nowAt(14 * DAY - 1000))).changed, "(c) E + 14 d - 1 s: changed").toEqual([]);
        expect(await statuses(c), "(c) E + 14 d - 1 s: cG stays").toMatchObject({ cG: "past_due" });
        expect(await lastEventId(c), "(c) E + 14 d - 1 s: no event").toBe(eventsC);
        expect(must(await runJob(job, c.ownerUrl, nowAt(14 * DAY))).changed, "(c) E + 14 d: changed").toEqual([step("cG", "past_due", "read_only")]);
        const afterC = await newEvents(c, eventsC, roleC);
        expect({ steps: afterC.steps, problems: afterC.problems }, "(c) E + 14 d: one event").toEqual({
          steps: [step("cG", "past_due", "read_only")],
          problems: [],
        });
      }),
    NO_SERVER_MS,
  );

  it(
    "SJ3: running again changes nothing: the second and third runs report no change, write no event and leave every subscription as it was",
    () =>
      withCleanup(async (defer) => {
        // Done-when "twice changes nothing". Template copy, no server. On main
        // the controls pass, then the import fails.
        const db = await templateCopy(defer, "sj3");
        await seed(db, sj1Fixtures());
        const role = await sessionUserOn(db.ownerUrl);
        expect(await statuses(db), "setup").toMatchObject({ cA: "active", cC: "comped", cP: "past_due" });
        const eventsBefore = await lastEventId(db);

        const job = await loadJob();
        const first = must(await runJob(job, db.ownerUrl, nowAt(0)));
        expect(first.changed, "first run, at E").toEqual(SJ1_STEPS);
        const afterFirst = await subscriptionState(db);
        const idAfterFirst = await lastEventId(db);
        expect((await newEvents(db, eventsBefore, role)).steps, "first run: one event per step").toEqual(SJ1_STEPS);

        for (const [label, now] of [
          ["E again", nowAt(0)],
          ["E + 1 h", nowAt(3_600_000)],
        ] as const) {
          const again = await runJob(job, db.ownerUrl, now);
          const result = must(again);
          expect({ changed: result.changed, failed: result.failed, reports: again.reports.length }, `${label}: nothing changes`).toEqual({
            changed: [],
            failed: [],
            reports: 0,
          });
          expect(await lastEventId(db), `${label}: no new event`).toBe(idAfterFirst);
          expect(await subscriptionState(db), `${label}: both tables unchanged`).toEqual(afterFirst);
        }
      }),
    NO_SERVER_MS,
  );

  it(
    "SJ4: two runs started together over the same due clinics record each step once: a run decides from the locked row, so none repeats a step or takes an already-moved clinic back",
    () =>
      withCleanup(async (defer) => {
        // Done-when "twice changes nothing", overlapping. Template copy, no
        // server. On main the controls pass, then the import fails.
        const db = await templateCopy(defer, "sj4");
        await seed(db, [
          { id: "cA", status: "active", end: endAt(-20 * DAY), plan: true },
          { id: "cB", status: "comped", end: endAt(0) },
          { id: "cC", status: "trialing", end: endAt(0) },
        ]);
        const role = await sessionUserOn(db.ownerUrl);
        const eventsBefore = await lastEventId(db);
        const held = await holdLock(db, "cA");
        // Control: the row lock is really held.
        const control = await triedAndRolledBack(db, "founder", `SELECT 1 FROM subscriptions WHERE clinic_id = 'cA' FOR NO KEY UPDATE NOWAIT`);
        expect(control?.code, "control: cA's row is locked").toBe("55P03");

        const job = await loadJob();
        let runs: Promise<Ran>[] = [];
        let waiting = 0;
        try {
          runs = [runJob(job, db.ownerUrl, nowAt(0)), runJob(job, db.ownerUrl, nowAt(0))];
          for (const r of runs) r.catch(() => {});
          waiting = await lockWaiters(db, 2);
        } finally {
          await held.release("ROLLBACK");
        }
        const ran = await Promise.all(runs);
        expect(waiting, "two job backends wait on cA's lock before it is released").toBe(2);
        const results = ran.map(must);

        const both = results.flatMap((r) => r.changed).sort((x, y) => (x.clinicId === y.clinicId ? x.from.localeCompare(y.from) : x.clinicId < y.clinicId ? -1 : 1));
        expect(both, "the two changed lists together: each step once").toEqual([
          step("cA", "active", "past_due"),
          step("cA", "past_due", "read_only"),
          step("cB", "comped", "read_only"),
          step("cC", "trialing", "read_only"),
        ]);
        expect(results.map((r) => r.failed), "both failed lists").toEqual([[], []]);
        const events = await newEvents(db, eventsBefore, role);
        expect(events.problems, "the events' shape").toEqual([]);
        expect(
          [...events.steps].sort((x, y) => (x.clinicId === y.clinicId ? x.from.localeCompare(y.from) : x.clinicId < y.clinicId ? -1 : 1)),
          "exactly four new events: two for cA, one each for cB and cC",
        ).toEqual(both);
        expect(events.steps.filter((s) => s.clinicId === "cA").map((s) => `${s.from}>${s.to}`), "cA's events, in id order").toEqual([
          "active>past_due",
          "past_due>read_only",
        ]);
        expect(await statuses(db), "final statuses").toMatchObject({ cA: "read_only", cB: "read_only", cC: "read_only" });
      }),
    LOCK_TEST_MS,
  );

  it(
    "SJ5: a change a founder commits while the job waits on the row's lock wins: the job re-reads the locked row and does not flip from the stale list",
    () =>
      withCleanup(async (defer) => {
        // Done-when "missed day caught up" (no stale overwrite). Template
        // copy, no server. On main the controls pass, then the import fails.
        const db = await templateCopy(defer, "sj5");
        await seed(db, [{ id: "cB", status: "comped", end: endAt(0) }]);
        const eventsBefore = await lastEventId(db);
        const held = await holdLock(db, "cB");
        const control = await triedAndRolledBack(db, "founder", `SELECT 1 FROM subscriptions WHERE clinic_id = 'cB' FOR NO KEY UPDATE NOWAIT`);
        expect(control?.code, "control: cB's row is locked").toBe("55P03");

        const job = await loadJob();
        let run: Promise<Ran> | undefined;
        let waiting = 0;
        try {
          run = runJob(job, db.ownerUrl, nowAt(DAY));
          run.catch(() => {});
          waiting = await lockWaiters(db, 1);
          await held.client.query(`UPDATE subscriptions SET current_period_end = $2, reason = $3 WHERE clinic_id = $1`, [
            "cB",
            "2031-06-01T00:00:00+03:00",
            "تمديد",
          ]);
          await held.release("COMMIT");
        } finally {
          await held.release("ROLLBACK");
        }
        const ran = await run;
        expect(waiting, "the job waits on cB's lock before the founder commits").toBe(1);
        const result = must(ran as Ran);
        expect(result.changed, "cB is not in changed").toEqual([]);
        expect(result.failed, "failed").toEqual([]);
        expect(await statuses(db), "cB is still comped").toMatchObject({ cB: "comped" });
        expect(await endIs(db, "cB", "2031-06-01T00:00:00+03:00"), "cB has the new end").toBe(true);
        expect(
          await db.query(`SELECT clinic_id, cause FROM subscription_events WHERE id > $1 ORDER BY id`, [eventsBefore]),
          "cB's only new event is the founder's",
        ).toEqual([{ clinic_id: "cB", cause: "founder" }]);
      }),
    LOCK_TEST_MS,
  );

  it(
    "SJ6: a failure for one clinic (a planted error, one mid-chain, a lost connection, a held lock, a silent query) fails that clinic only: it is reported and listed in failed, nothing of it is committed, and the others still move",
    () =>
      withCleanup(async (defer) => {
        // Done-when "one clinic's failure doesn't stop the others". Template
        // copies, no server. On main the controls pass, then the import fails.
        const due = (id: string): Fx => ({ id, status: "comped", end: endAt(0) });
        const flipped = (id: string) => step(id, "comped", "read_only");
        const reported = (ran: Ran) => ran.reports.map((r) => ({ context: r.context, code: codeOf(r.error) }));

        // Fixtures, triggers and controls of all five cases, before the import.
        const a = await templateCopy(defer, "sj6a");
        await seed(a, [due("cA"), due("cF"), due("cZ")]);
        await plant(a, "sj6_plant", `NEW.clinic_id = 'cF'`, RAISE_PLANTED);
        expect(
          await triedAndRolledBack(a, "founder", `UPDATE subscriptions SET status = 'read_only', reason = $1 WHERE clinic_id = 'cF'`, [FIXTURE_REASON]),
          "(a) control: the trigger fails cF's update with P0001",
        ).toMatchObject({ code: "P0001" });
        expect(
          await triedAndRolledBack(a, "founder", `UPDATE subscriptions SET status = 'read_only', reason = $1 WHERE clinic_id = 'cA'`, [FIXTURE_REASON]),
          "(a) control: cA's update is fine",
        ).toBeNull();

        const b = await templateCopy(defer, "sj6b");
        await seed(b, [due("cA"), { id: "cH", status: "active", end: endAt(-20 * DAY), plan: true }, due("cZ")]);
        await plant(b, "sj6_plant", `NEW.clinic_id = 'cH' AND NEW.status = 'read_only'`, RAISE_PLANTED);
        expect(
          await triedAndRolledBack(b, "founder", `UPDATE subscriptions SET status = 'past_due', reason = $1 WHERE clinic_id = 'cH'`, [FIXTURE_REASON]),
          "(b) control: cH's first step is fine",
        ).toBeNull();
        expect(
          await triedAndRolledBack(b, "founder", `UPDATE subscriptions SET status = 'read_only', reason = $1 WHERE clinic_id = 'cH'`, [FIXTURE_REASON]),
          "(b) control: cH's second step fails with P0001",
        ).toMatchObject({ code: "P0001" });

        const c = await templateCopy(defer, "sj6c");
        await seed(c, [due("cK"), due("cL")]);
        await plant(c, "sj6_kill", `NEW.clinic_id = 'cK'`, `PERFORM pg_terminate_backend(pg_backend_pid()); PERFORM pg_sleep(5);`);
        expect(
          await triedAndRolledBack(c, "founder", `UPDATE subscriptions SET status = 'read_only', reason = $1 WHERE clinic_id = 'cK'`, [FIXTURE_REASON]),
          "(c) control: cK's update ends the session",
        ).not.toBeNull();

        const d = await templateCopy(defer, "sj6d");
        await seed(d, [due("cA"), due("cB"), due("cC")]);
        const heldD = await holdLock(d, "cB");
        defer(() => heldD.release("ROLLBACK"));
        expect(
          (await triedAndRolledBack(d, "founder", `SELECT 1 FROM subscriptions WHERE clinic_id = 'cB' FOR NO KEY UPDATE NOWAIT`))?.code,
          "(d) control: cB's row is locked",
        ).toBe("55P03");

        const e = await templateCopy(defer, "sj6e");
        defer(() => terminateJobBackends(e));
        await seed(e, [due("cA"), due("cS"), due("cZ")]);
        await plant(e, "sj6_sleep", `NEW.clinic_id = 'cS'`, `PERFORM pg_sleep(60);`);
        expect(
          await e.query(`SELECT count(*) AS n FROM pg_trigger WHERE tgname = 'sj6_sleep' AND NOT tgisinternal`),
          "(e) control: the sleeping trigger exists",
        ).toEqual([{ n: "1" }]);

        const job = await loadJob();

        // (a) A planted error for cF.
        const roleA = await sessionUserOn(a.ownerUrl);
        const rowsA = await rowMap(a);
        const eventsA = await lastEventId(a);
        const ranA = await runJob(job, a.ownerUrl, nowAt(0));
        const resultA = must(ranA);
        expect(reported(ranA), "(a) report: once, for cF, with code P0001").toEqual([{ context: { clinicId: "cF" }, code: "P0001" }]);
        expect(resultA.failed, "(a) failed").toEqual([{ clinicId: "cF", code: "P0001" }]);
        expect(resultA.changed, "(a) changed: cA and cZ").toEqual([flipped("cA"), flipped("cZ")]);
        const evA = await newEvents(a, eventsA, roleA);
        expect({ steps: evA.steps, problems: evA.problems }, "(a) events: cA and cZ only").toEqual({ steps: [flipped("cA"), flipped("cZ")], problems: [] });
        expect((await rowMap(a)).cF, "(a) cF unchanged").toBe(rowsA.cF);

        // (b) A failure on the second step of cH's chain.
        const roleB = await sessionUserOn(b.ownerUrl);
        const rowsB = await rowMap(b);
        const eventsB = await lastEventId(b);
        const ranB = await runJob(job, b.ownerUrl, nowAt(0));
        const resultB = must(ranB);
        expect(resultB.failed, "(b) failed: cH").toEqual([{ clinicId: "cH", code: "P0001" }]);
        expect(resultB.changed, "(b) changed: cA and cZ, and none of cH's steps").toEqual([flipped("cA"), flipped("cZ")]);
        expect(reported(ranB), "(b) report: once, for cH").toEqual([{ context: { clinicId: "cH" }, code: "P0001" }]);
        const evB = await newEvents(b, eventsB, roleB);
        expect({ steps: evB.steps, problems: evB.problems }, "(b) events: cA and cZ only, none for cH").toEqual({
          steps: [flipped("cA"), flipped("cZ")],
          problems: [],
        });
        expect((await statuses(b)).cH, "(b) cH stays active").toBe("active");
        expect((await rowMap(b)).cH, "(b) cH unchanged").toBe(rowsB.cH);

        // (c) A connection that ends mid-update, then the rerun.
        const roleC = await sessionUserOn(c.ownerUrl);
        const rowsC = await rowMap(c);
        const eventsC = await lastEventId(c);
        const ranC = await runJob(job, c.ownerUrl, nowAt(0));
        const resultC = must(ranC);
        expect(resultC.failed.map((f) => f.clinicId), "(c) failed: cK").toEqual(["cK"]);
        expect(["57P01", null], "(c) cK's code").toContain(resultC.failed[0]?.code);
        expect(reported(ranC).map((r) => r.context), "(c) report: once, for cK").toEqual([{ clinicId: "cK" }]);
        expect(resultC.changed, "(c) changed: cL, the next clinic").toEqual([flipped("cL")]);
        expect((await rowMap(c)).cK, "(c) cK unchanged").toBe(rowsC.cK);
        const evC = await newEvents(c, eventsC, roleC);
        expect({ steps: evC.steps, problems: evC.problems }, "(c) events: cL only").toEqual({ steps: [flipped("cL")], problems: [] });
        await c.query(`DROP TRIGGER sj6_kill ON subscriptions`);
        const rerun = must(await runJob(job, c.ownerUrl, nowAt(0)));
        expect({ changed: rerun.changed, failed: rerun.failed }, "(c) rerun: only cK").toEqual({ changed: [flipped("cK")], failed: [] });

        // (d) A row lock held for the whole run.
        const roleD = await sessionUserOn(d.ownerUrl);
        const rowsD = await rowMap(d);
        const eventsD = await lastEventId(d);
        const ranD = await runJob(job, d.ownerUrl, nowAt(0));
        await heldD.release("ROLLBACK");
        const resultD = must(ranD);
        expect(ranD.ms, "(d) the run resolves within 30 s").toBeLessThan(30_000);
        expect(resultD.failed, "(d) failed: cB, 55P03").toEqual([{ clinicId: "cB", code: "55P03" }]);
        expect(reported(ranD), "(d) report: once, for cB").toEqual([{ context: { clinicId: "cB" }, code: "55P03" }]);
        expect(resultD.changed, "(d) changed: cA and cC").toEqual([flipped("cA"), flipped("cC")]);
        const evD = await newEvents(d, eventsD, roleD);
        expect({ steps: evD.steps, problems: evD.problems }, "(d) events: cA and cC only").toEqual({
          steps: [flipped("cA"), flipped("cC")],
          problems: [],
        });
        expect((await rowMap(d)).cB, "(d) cB unchanged").toBe(rowsD.cB);

        // (e) A query that never answers.
        const roleE = await sessionUserOn(e.ownerUrl);
        const rowsE = await rowMap(e);
        const eventsE = await lastEventId(e);
        const ranE = await runJob(job, e.ownerUrl, nowAt(0));
        const resultE = must(ranE);
        expect(ranE.ms, "(e) the run resolves in under 45 s").toBeLessThan(45_000);
        expect(resultE.failed, "(e) failed: cS, with no code").toEqual([{ clinicId: "cS", code: null }]);
        expect(reported(ranE).map((r) => r.context), "(e) report: once, for cS").toEqual([{ clinicId: "cS" }]);
        expect(resultE.changed, "(e) changed: cA and cZ, before and after cS").toEqual([flipped("cA"), flipped("cZ")]);
        const evE = await newEvents(e, eventsE, roleE);
        expect({ steps: evE.steps, problems: evE.problems }, "(e) events: cA and cZ only").toEqual({
          steps: [flipped("cA"), flipped("cZ")],
          problems: [],
        });
        expect((await rowMap(e)).cS, "(e) cS unchanged").toBe(rowsE.cS);
      }),
    SJ6_MS,
  );

  it(
    "SJ7: a run as mada_app or as a role without BYPASSRLS is refused and changes nothing, and a NOSUPERUSER BYPASSRLS role holding only SELECT and UPDATE on subscriptions and INSERT on subscription_events does the whole job",
    () =>
      withCleanup(async (defer) => {
        // Done-when "a silent no-op under RLS" and "least privilege". Template
        // copy, no server. On main the controls pass, then the import fails.
        // Roles are cluster-wide: a random name, dropped after the database.
        const role = `mada_sj7_${randomBytes(4).toString("hex")}`;
        defer(() => runOn(testDatabaseUrl(), `DROP ROLE IF EXISTS ${role}`));
        const db = await templateCopy(defer, "sj7");
        await seed(db, sj1Fixtures());
        const roleUrl = asRole(db.ownerUrl, role);

        // Controls: mada_app is neither superuser nor BYPASSRLS, and under
        // FORCE RLS with no clinic it sees no subscription at all.
        expect(
          await db.query(`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'mada_app'`),
          "control: mada_app's attributes",
        ).toEqual([{ rolsuper: false, rolbypassrls: false }]);
        expect(await runOn(db.url, `SELECT count(*) AS n FROM subscriptions`), "control: mada_app sees no subscription").toEqual([{ n: "0" }]);
        await db.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER BYPASSRLS`);
        await db.query(`GRANT SELECT, UPDATE ON subscriptions TO ${role}`);
        await db.query(`GRANT INSERT ON subscription_events TO ${role}`);
        expect(await sessionUserOn(roleUrl), "control: the role connects as itself").toBe(role);
        const state0 = await subscriptionState(db);
        const others0 = await otherTables(db);
        const eventsBefore = await lastEventId(db);

        const job = await loadJob();

        // (a) mada_app.
        const ranA = await runJob(job, db.url, nowAt(0));
        expect(ranA.result, "(a) the run rejects").toBeNull();
        expect(ranA.error, "(a) with an error").toBeInstanceOf(Error);
        expect(ranA.reports.map((r) => r.context), "(a) report: once, with no clinic").toEqual([{ clinicId: null }]);
        const messageA = (ranA.reports[0]?.error as Error | undefined)?.message ?? "";
        expect(messageA, "(a) the message names the role").toContain("mada_app");
        expect(messageA, "(a) the message names BYPASSRLS").toContain("BYPASSRLS");
        expect(await subscriptionState(db), "(a) nothing changes").toEqual(state0);

        // (b) The least-privilege role does the whole job.
        const ranB = await runJob(job, roleUrl, nowAt(0));
        const resultB = must(ranB);
        expect(resultB.changed, "(b) every due row flips").toEqual(SJ1_STEPS);
        expect(resultB.failed, "(b) failed").toEqual([]);
        expect(ranB.reports, "(b) report is never called").toEqual([]);
        const evB = await newEvents(db, eventsBefore, role);
        expect(evB.problems, "(b) the events' db_role is the role").toEqual([]);
        expect(evB.steps, "(b) one event per step").toEqual(SJ1_STEPS);
        expect(await otherTables(db), "(b) no other table changed").toEqual(others0);

        // (c) The same role without BYPASSRLS, with more due rows.
        await seed(db, [
          { id: "cY1", status: "comped", end: endAt(0) },
          { id: "cY2", status: "trialing", end: endAt(0) },
        ]);
        await db.query(`ALTER ROLE ${role} NOBYPASSRLS`);
        const state1 = await subscriptionState(db);
        const ranC = await runJob(job, roleUrl, nowAt(0));
        expect(ranC.result, "(c) the run rejects").toBeNull();
        expect(ranC.reports.map((r) => r.context), "(c) report: once, with no clinic").toEqual([{ clinicId: null }]);
        const messageC = (ranC.reports[0]?.error as Error | undefined)?.message ?? "";
        expect(messageC, "(c) the message names the role").toContain(role);
        expect(messageC, "(c) the message names BYPASSRLS").toContain("BYPASSRLS");
        expect(await subscriptionState(db), "(c) nothing changes").toEqual(state1);
      }),
    NO_SERVER_MS,
  );

  it(
    "SJ8: grace ends 14 x 24 hours after the period end whatever the session TimeZone: under America/New_York across the US clock change it neither ends an hour early nor lasts past 21:00 UTC",
    () =>
      withCleanup(async (defer) => {
        // Done-when "fixed clock". Template copy, no server. On main the
        // controls pass, then the import fails.
        const db = await templateCopy(defer, "sj8");
        await db.query(`ALTER DATABASE ${db.name} SET timezone = 'America/New_York'`);
        await seed(db, [{ id: "cD", status: "past_due", end: endAt(0), plan: true }]);
        expect(await db.query(`SHOW timezone`), "control: the session zone").toEqual([{ TimeZone: "America/New_York" }]);
        // Control: a day-interval in that zone ends at 20:00Z, an hour early;
        // 336 hours ends at 21:00Z.
        expect(
          await db.query(
            `SELECT current_period_end + interval '14 days' = '2031-03-14T20:00:00Z'::timestamptz AS naive_early,
                    current_period_end + interval '336 hours' = '2031-03-14T21:00:00Z'::timestamptz AS exact
             FROM subscriptions WHERE clinic_id = 'cD'`,
          ),
          "control: the naive interval is an hour early",
        ).toEqual([{ naive_early: true, exact: true }]);
        const role = await sessionUserOn(db.ownerUrl);
        const eventsBefore = await lastEventId(db);

        const job = await loadJob();
        const before = must(await runJob(job, db.ownerUrl, new Date("2031-03-14T20:30:00Z")));
        expect({ changed: before.changed, failed: before.failed }, "20:30Z: cD stays past_due").toEqual({ changed: [], failed: [] });
        expect((await statuses(db)).cD, "20:30Z: status").toBe("past_due");
        expect(await lastEventId(db), "20:30Z: no event").toBe(eventsBefore);

        const at = must(await runJob(job, db.ownerUrl, new Date("2031-03-14T21:00:00Z")));
        expect(at.changed, "21:00Z: cD goes read_only").toEqual([step("cD", "past_due", "read_only")]);
        expect((await statuses(db)).cD, "21:00Z: status").toBe("read_only");
        const events = await newEvents(db, eventsBefore, role);
        expect({ steps: events.steps, problems: events.problems }, "21:00Z: one event").toEqual({
          steps: [step("cD", "past_due", "read_only")],
          problems: [],
        });
      }),
    NO_SERVER_MS,
  );

  it(
    "SJ9: a comp ended with the founder's --comp-end stays comped through 23:59:59 Riyadh on its last day and goes read_only on the first run at 00:00 the next day, with one event",
    () =>
      withCleanup(async (defer) => {
        // Done-when "once, on the right day, recorded". Template copy, no
        // server; the founder command runs for real. On main the founder run
        // and the controls pass, then the import fails.
        const db = await templateCopy(defer, "sj9");
        await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('cQ', 'عيادة كيو', $1)`, [CREATED_AT]);
        const founder = await runFounder(
          ["--clinic-id", "cQ", "--reason", FIXTURE_REASON, "--by", "t", "--comped", "--comp-end", "2099-03-31"],
          db.ownerUrl,
        );
        expect({ code: founder.code, stderr: founder.stderr }, "founder --comp-end exits 0").toMatchObject({ code: 0 });
        expect(await statuses(db), "control: cQ is comped").toMatchObject({ cQ: "comped" });
        expect(await endIs(db, "cQ", "2099-03-31T21:00:00.000Z"), "control: the end is 00:00 Riyadh on 2099-04-01").toBe(true);
        const role = await sessionUserOn(db.ownerUrl);
        const eventsBefore = await lastEventId(db);

        const job = await loadJob();
        const last = must(await runJob(job, db.ownerUrl, new Date("2099-03-31T20:59:59Z")));
        expect({ changed: last.changed, failed: last.failed }, "23:59:59 Riyadh on the 31st: nothing").toEqual({ changed: [], failed: [] });
        expect((await statuses(db)).cQ, "23:59:59 Riyadh on the 31st: cQ stays comped").toBe("comped");
        expect(await lastEventId(db), "23:59:59 Riyadh: no event").toBe(eventsBefore);

        const next = must(await runJob(job, db.ownerUrl, new Date("2099-03-31T21:00:00Z")));
        expect(next.changed, "00:00 Riyadh on the 1st: cQ flips").toEqual([step("cQ", "comped", "read_only")]);
        expect((await statuses(db)).cQ, "00:00 Riyadh on the 1st: status").toBe("read_only");
        const events = await newEvents(db, eventsBefore, role);
        expect({ steps: events.steps, problems: events.problems }, "00:00 Riyadh on the 1st: one event").toEqual({
          steps: [step("cQ", "comped", "read_only")],
          problems: [],
        });
      }),
    NO_SERVER_MS,
  );

  it(
    "SJ10: after the job flips a clinic to read_only, the next write through the server is refused with clinic_read_only and reading still works",
    () =>
      withCleanup(async (defer) => {
        // Done-when "once, on the right day" (the status is the one #131 gates
        // on). Template copy and one server. On main the controls pass, then
        // the import fails.
        const db = await templateCopy(defer, "sj10");
        await seed(db, [{ id: "c1", existing: true, status: "trialing", end: endAt(0) }]);
        const dataDir = makeDataDir();
        defer(() => rmSync(dataDir, { recursive: true, force: true }));
        const server = await startServer({
          dataDir,
          env: {
            DATABASE_URL: db.url,
            DATABASE_OWNER_URL: db.ownerUrl,
            ANTHROPIC_API_KEY: "",
            RAILWAY_ENVIRONMENT_NAME: "",
            SENTRY_DEBUG_ROUTE: "",
            MADA_CLINIC_ID: undefined,
            FFMPEG_PATH: "/nonexistent/mada-test/ffmpeg",
          },
        });
        defer(server.stop);
        const o1 = (await signIn(server.base, db, { clinicId: "c1", role: "owner" })).cookie;
        const patient = { name: "مريض اختبار", caseKey: "back" };

        const before = await call(server, "POST", "/api/patients", o1, patient);
        expect(before.status, `control: a trialing clinic writes (${before.text.slice(0, 200)})`).toBe(201);

        const job = await loadJob();
        const flip = must(await runJob(job, db.ownerUrl, nowAt(0)));
        expect(flip.changed, "the run at E flips c1").toEqual([step("c1", "trialing", "read_only")]);

        const after = await call(server, "POST", "/api/patients", o1, patient);
        expect({ status: after.status, body: after.json }, "the same POST").toEqual({
          status: 403,
          body: { error: "clinic_read_only", message: REFUSED },
        });
        const read = await call(server, "GET", "/api/patients", o1);
        expect(read.status, "GET /api/patients").toBe(200);
      }),
    ONE_SERVER_MS,
  );

  it(
    "SJ11: the command exits 1 with one JSON line and one Sentry event (tagged, with no planted detail) when a clinic fails, exits 0 with no event when none does, exits 2 on an unusable DATABASE_OWNER_URL, and still ends with an unreachable Sentry, a Sentry that never answers or a silent database",
    () =>
      withCleanup(async (defer) => {
        // Done-when "reaches Sentry", "a failure doesn't stop the others". Real
        // clock: due ends are in 2020, not-due ends in 2099. Template copies,
        // no server; the CLI is spawned. On main every case's CLI exits 1
        // with "Cannot find module" and no JSON line.
        const SECRET_PASSWORD = "pw-133-secret";
        const cliFixtures = (): Fx[] => [
          { id: "cA", status: "comped", start: "2019-06-01T00:00:00Z", end: "2020-06-01T00:00:00Z" },
          {
            id: "cF",
            status: "comped",
            start: "2019-06-01T00:00:00Z",
            end: "2020-06-01T00:00:00Z",
            name: SECRET_NAME,
            reason: SECRET_DETAIL,
          },
          { id: "cZ", status: "comped", start: "2019-06-01T00:00:00Z", end: "2020-06-01T00:00:00Z" },
          { id: "cY", status: "comped", start: "2019-06-01T00:00:00Z", end: "2099-01-01T00:00:00Z" },
        ];
        const flipped = (id: string) => step(id, "comped", "read_only");
        const cliDb = async (tag: string, planted: boolean) => {
          const db = await templateCopy(defer, tag);
          await seed(db, cliFixtures());
          if (planted) await plant(db, "sj11_plant", `NEW.clinic_id = 'cF'`, RAISE_PLANTED);
          return db;
        };
        const ownerEnv = (db: Db) => ({ DATABASE_OWNER_URL: withSecret(db.ownerUrl, SECRET_PASSWORD) });
        const leaks = (db: Db) => [SECRET_NAME, SECRET_DETAIL, SECRET_PASSWORD, db.ownerUrl, withSecret(db.ownerUrl, SECRET_PASSWORD)];

        /** The planted failure's run: exit 1, one JSON line, the stderr line. */
        const expectPlanted = async (label: string, ran: Cli, db: Db) => {
          const json = jsonLine(ran);
          expect(ran.timedOut, `${label}: still running after 30 s`).toBe(false);
          expect(ran.code, `${label}: exit code (stderr: ${ran.stderr})`).toBe(1);
          expect(
            { database: json.target.database, role: json.target.role },
            `${label}: target`,
          ).toEqual({ database: db.name, role: await sessionUserOn(db.ownerUrl) });
          expect(json.changed, `${label}: changed: cA and cZ`).toEqual([flipped("cA"), flipped("cZ")]);
          expect(json.failed, `${label}: failed: cF`).toEqual([{ clinicId: "cF", code: "P0001" }]);
          expect(Math.abs(Date.parse(json.now) - Date.now()), `${label}: now is the process clock`).toBeLessThan(120_000);
          expect(ran.stderr, `${label}: stderr`).toContain("subscription-job: clinic cF failed (P0001).");
        };

        // (a) A planted failure for cF, with Sentry reachable.
        const dbA = await cliDb("sj11a", true);
        const ingestA = await startIngest(defer);
        const ranA = await runCli({ ...ownerEnv(dbA), SENTRY_DSN: ingestA.dsn, RAILWAY_ENVIRONMENT_NAME: "test-133" });
        await expectPlanted("(a)", ranA, dbA);
        expect(ingestA.events.length, "(a) exactly one event").toBe(1);
        const event = ingestA.events[0];
        expect(
          {
            job: event.tags?.job,
            clinic_id: event.tags?.clinic_id,
            environment: event.environment,
            planted: (event.exception?.values ?? []).some((v) => (v.value ?? "").includes(PLANTED_MESSAGE)),
          },
          "(a) the event: tags, environment, exception",
        ).toEqual({ job: "subscription-transitions", clinic_id: "cF", environment: "test-133", planted: true });
        for (const body of ingestA.bodies) {
          for (const leak of leaks(dbA)) expect(body, `(a) the envelope carries no "${leak}"`).not.toContain(leak);
        }

        // (b) No failure.
        const dbB = await cliDb("sj11b", false);
        const ingestB = await startIngest(defer);
        const ranB = await runCli({ ...ownerEnv(dbB), SENTRY_DSN: ingestB.dsn });
        const jsonB = jsonLine(ranB);
        expect({ code: ranB.code, timedOut: ranB.timedOut, stderr: ranB.stderr }, "(b) exit 0").toMatchObject({ code: 0, timedOut: false });
        expect(jsonB.failed, "(b) failed").toEqual([]);
        expect(jsonB.changed, "(b) changed: cA, cF and cZ").toEqual([flipped("cA"), flipped("cF"), flipped("cZ")]);
        expect(ingestB.events.length, "(b) no event").toBe(0);

        // (c) Sentry's port is closed: the same run.
        const dbC = await cliDb("sj11c", true);
        const closedPort = await freePort();
        const ranC = await runCli({ ...ownerEnv(dbC), SENTRY_DSN: `http://public@127.0.0.1:${closedPort}/1` });
        await expectPlanted("(c)", ranC, dbC);

        // (d) No DATABASE_OWNER_URL, an unusable one, a PG* environment.
        const dbD = await cliDb("sj11d", false);
        const stateD = await subscriptionState(dbD);
        const ingestD = await startIngest(defer);
        const u = new URL(dbD.ownerUrl);
        const ranD = await runCli({
          PGHOST: u.hostname,
          PGPORT: u.port,
          PGUSER: u.username,
          PGDATABASE: u.pathname.slice(1),
          SENTRY_DSN: ingestD.dsn,
        });
        expect(ranD.timedOut, "(d) PG* only: still running after 30 s").toBe(false);
        expect({ code: ranD.code, stdout: ranD.stdout }, "(d) PG* only: exit 2, empty stdout").toEqual({ code: 2, stdout: "" });
        expect(ranD.stderr.startsWith("subscription-job: DATABASE_OWNER_URL"), `(d) PG* only: stderr starts with the prefix (${ranD.stderr})`).toBe(true);
        expect(await subscriptionState(dbD), "(d) PG* only: nothing changed on the copy").toEqual(stateD);
        expect(ingestD.events.length, "(d) PG* only: one event").toBe(1);
        expect(ingestD.events[0]?.tags?.clinic_id, "(d) PG* only: no clinic_id tag").toBeUndefined();

        for (const [label, url] of [
          ["(d) mysql://x", "mysql://x"],
          ["(d) an unreadable URL", `postgres://u:${SECRET_PASSWORD}@127.0.0.1:notaport/db`],
        ] as const) {
          const ingest = await startIngest(defer);
          const ran = await runCli({ DATABASE_OWNER_URL: url, SENTRY_DSN: ingest.dsn });
          expect(ran.timedOut, `${label}: still running after 30 s`).toBe(false);
          expect({ code: ran.code, stdout: ran.stdout }, `${label}: exit 2, empty stdout`).toEqual({ code: 2, stdout: "" });
          expect(ran.stderr.startsWith("subscription-job: DATABASE_OWNER_URL"), `${label}: stderr starts with the prefix (${ran.stderr})`).toBe(true);
          expect(ran.stderr, `${label}: stderr carries no password`).not.toContain(SECRET_PASSWORD);
          for (const body of ingest.bodies) expect(body, `${label}: the envelope carries no password`).not.toContain(SECRET_PASSWORD);
        }

        // (e) A database that accepts and never answers.
        const silentDb = await startBlackHole(defer);
        const ingestE = await startIngest(defer);
        const ranE = await runCli({ DATABASE_OWNER_URL: `postgres://u@127.0.0.1:${silentDb}/db`, SENTRY_DSN: ingestE.dsn });
        expect(ranE.timedOut, "(e) still running after 30 s").toBe(false);
        expect(ranE.code, `(e) exit code (stderr: ${ranE.stderr})`).toBe(1);
        expect(ranE.stderr, "(e) stderr").toMatch(/^subscription-job: could not connect to the database/);
        expect(ingestE.events.length, "(e) one event").toBe(1);

        // (f) A Sentry that accepts and never answers.
        const dbF = await cliDb("sj11f", true);
        const silentSentry = await startBlackHole(defer);
        const ranF = await runCli({ ...ownerEnv(dbF), SENTRY_DSN: `http://public@127.0.0.1:${silentSentry}/1` });
        await expectPlanted("(f)", ranF, dbF);
      }),
    SJ11_MS,
  );
});

/** Spawns `node scripts/founder.mjs` with PATH and DATABASE_OWNER_URL only, in a new empty directory. A run still going after 30 s is killed. */
function runFounder(args: string[], ownerUrl: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const cwd = mkdtempSync(path.join(tmpdir(), "mada-founder-"));
  const childEnv: Record<string, string> = { PATH: process.env.PATH ?? "", DATABASE_OWNER_URL: ownerUrl };
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [FOUNDER_PATH, ...args], { cwd, env: childEnv as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (stdout += d));
    child.stderr.on("data", (d: string) => (stderr += d));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, 30_000);
    child.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error(`founder did not exit within 30 s.\nstdout: ${stdout}\nstderr: ${stderr}`));
      else resolve({ code, stdout, stderr });
    });
  }).finally(() => rmSync(cwd, { recursive: true, force: true }));
}
