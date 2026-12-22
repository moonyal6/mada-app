import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { describe, expect, it } from "vitest";
import {
  SERVER_START_MS,
  createTestDb,
  freePort,
  makeDataDir,
  migrate,
  startServer,
  testDatabaseUrl,
  withCleanup,
  type TestDb,
} from "./pg/harness.mjs";

// T21–T26 of #143 (Enterprise invoices paid by bank transfer), part 143c: the
// founder script's two new modes. Written before the implementation, in a
// separate session, from the approved spec (v2, D10 and T24). PR 143c-0 ships
// them with no script change, so they are red on main by design, until 143c
// merges.
//
// The command is spawned, as in pg-founder.test.ts, and judged by its exit
// code, stdout and stderr. The two modes are
//   --issue-enterprise-invoice --clinic-id <id> --seats <n> --price-per-seat-halalas <n> --by <name>
//   --record-bank-transfer --clinic-id <id> --invoice <n> --amount-halalas <n>
//     --received-on <YYYY-MM-DD> --bank-reference <text> --by <name>
// The database is the one the migrations in this repository build (0001–0032).
// The helpers are copies of pg-founder.test.ts's, and nothing is shared.
//
// What each test does on main, where founder.mjs has no such flag, so every
// run exits 2 with "unknown option" before it connects:
//  - T21, T22: the first run exits 2, not 0, so the first red is the exit code.
//    Setup uses only SQL that already works on main (0031 is applied).
//  - T24, T25, T26: the first run that must exit 1 or 0 exits 2.
//  - T23: every case that checks the first line fails, because it is
//    "unknown option…", which names none of the options. The controls (valid
//    arguments, closed port, exit 1 "could not connect") also fail, with
//    exit 2. Nothing in T23 is green on main.
//
// A run's JSON values are compared as text where the spec fixes no type
// (counts, halalas, ids), and the SAR strings as exact text.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = path.join(ROOT, "scripts", "founder.mjs");

/** Planted as the password of every usable DATABASE_OWNER_URL. No run may print it. */
const SECRET = "founder-test-secret";
/** Each spawned command's own limit. */
const RUN_LIMIT_MS = 30_000;
/** A test on a migrated database: the first one in a run also pays for the migrating server start. */
const MIGRATED_MS = SERVER_START_MS + 60_000;
const NO_SERVER_MS = 120_000;

const TARGET = "founder: target: ";
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const CREATED_AT = "2026-01-01T00:00:00.000Z";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Row = Record<string, unknown>;
type Db = {
  name: string;
  /** `mada_app` on it. */
  url: string;
  /** The admin on it. */
  ownerUrl: string;
  /** One statement as admin, on its own connection. */
  query: (sql: string, params?: unknown[]) => Promise<Row[]>;
};

/* ─── Connections and databases (copies of pg-founder.test.ts's) ───────── */

function adminUrl(): string {
  const url = testDatabaseUrl();
  if (new URL(url).username === "") {
    throw new Error(
      "TEST_DATABASE_URL names no user. The founder tests need one in the URL (such as " +
        "postgres://postgres@localhost:5432/postgres): the command is spawned with PATH only, " +
        "so pg has no default user.",
    );
  }
  return url;
}

function withSecret(url: string): string {
  const u = new URL(url);
  if (u.username === "") {
    throw new Error("a DATABASE_OWNER_URL for the founder command must name a user: the command gets PATH only.");
  }
  u.password = SECRET;
  return u.href;
}

const ownerEnv = (url: string) => ({ DATABASE_OWNER_URL: withSecret(url) });

async function runOn(connectionString: string, sql: string, params?: unknown[]): Promise<Row[]> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    return (await client.query(sql, params)).rows as Row[];
  } finally {
    await client.end();
  }
}

async function freshDb(defer: (cleanup: () => unknown) => void): Promise<TestDb> {
  adminUrl();
  const db = await createTestDb();
  defer(db.drop);
  return db;
}

let template: Promise<TestDb> | undefined;

/** One database a server migrates in this file; every migrated database is a copy of it. */
function migratedTemplate(): Promise<TestDb> {
  template ??= (async () => {
    adminUrl();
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

async function copyOf(db: TestDb, suffix: string): Promise<Db & { drop: () => Promise<unknown> }> {
  const admin = adminUrl();
  const name = `${db.name}_${suffix}`;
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

function withMigratedDb<T>(tag: string, fn: (ctx: { db: Db; defer: (cleanup: () => unknown) => void }) => Promise<T>) {
  return withCleanup(async (defer) => {
    const db = await copyOf(await migratedTemplate(), tag);
    defer(db.drop);
    return fn({ db, defer });
  });
}

const readMigration = (file: string) => readFileSync(path.join(ROOT, "migrations", file), "utf8");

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

async function applyAll(url: string, files: string[]): Promise<void> {
  for (const file of files) {
    try {
      await applyAs(url, readMigration(file));
    } catch (e) {
      const err = e as { code?: string; message: string };
      throw new Error(`fixture: ${file} did not apply: ${err.code} ${err.message}`);
    }
  }
}

/** The migration files numbered 0001 to 0030, in the runner's order. */
function migrationsUpTo0030(): string[] {
  const files = readdirSync(path.join(ROOT, "migrations"))
    .filter((f) => /^\d{4}_.*\.sql$/.test(f) && Number(f.slice(0, 4)) <= 30)
    .sort();
  if (files.length !== 30) throw new Error(`fixture: expected 30 migration files up to 0030, found ${files.length}`);
  return files;
}

/* ─── The command (copies of pg-founder.test.ts's) ─────────────────────── */

type Ran = {
  args: string[];
  env: Record<string, string>;
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

const clip = (s: string) => (s.length > 700 ? `${s.slice(0, 700)}…` : s);
const output = (ran: Ran) =>
  `exit ${ran.code ?? `none (${ran.signal})`}\nstdout: ${clip(ran.stdout) || "(empty)"}\nstderr: ${clip(ran.stderr) || "(empty)"}`;
const shown = (ran: Ran) => `founder ${JSON.stringify(ran.args)}\n${output(ran)}`;

/**
 * Spawns `node scripts/founder.mjs` with `args` as its argv, never through a
 * shell, in a new empty directory, with exactly PATH plus `env`. A run still
 * going after 30 s is killed, by its PID. Every run is checked here for the
 * planted password.
 */
async function start(args: string[], env: Record<string, string>): Promise<Ran> {
  const cwd = mkdtempSync(path.join(tmpdir(), "mada-founder-"));
  const childEnv: Record<string, string> = { PATH: process.env.PATH ?? "", ...env };
  let ran: Ran;
  try {
    ran = await new Promise<Ran>((resolve, reject) => {
      const child = spawn(process.execPath, [SCRIPT, ...args], {
        cwd,
        env: childEnv as NodeJS.ProcessEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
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
      }, RUN_LIMIT_MS);
      child.once("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        if (timedOut) {
          reject(
            new Error(
              `founder ${JSON.stringify(args)} did not exit within ${RUN_LIMIT_MS / 1000} s and was killed.\n` +
                `stdout so far: ${clip(stdout) || "(empty)"}\nstderr so far: ${clip(stderr) || "(empty)"}`,
            ),
          );
        } else {
          resolve({ args, env, code, signal, stdout, stderr });
        }
      });
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
  expect(ran.stdout + ran.stderr, `founder ${JSON.stringify(args)} printed the planted password`).not.toContain(SECRET);
  return ran;
}

/** stdout as exactly one line of JSON holding an object, or null. */
/** A parsed JSON line: any key reads as one more object (or undefined at run time). */
type Obj = { [key: string]: Obj };

function oneJsonLine(stdout: string): Obj | null {
  const body = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
  if (body === "" || body.includes("\n")) return null;
  try {
    const value: unknown = JSON.parse(body);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : null;
  } catch {
    return null;
  }
}

/** The last stderr line of an exit 1. */
type Last =
  /** The last line contains each of these texts. */
  | { is: "last line"; contains: string[] }
  /** `/could not connect/i` and the error's code. No connection opened, so no target line. */
  | { is: "could not connect"; code: string }
  /** `/permission denied/i` and the text DATABASE_OWNER_URL. */
  | { is: "permission denied" }
  /** `/not known/i`, and not the text `Nothing was written`. */
  | { is: "commit failed" };

type Want =
  | { exit: 0 }
  | { exit: 1; last: Last }
  /** `first`: texts the first stderr line must contain. `firstAny`: it must contain at least one of these. */
  | { exit: 2; first?: string[]; firstAny?: string[] };

function targetOf(url: string) {
  const u = new URL(url);
  return {
    host: u.hostname.replace(/^\[|\]$/g, ""),
    port: u.port || "5432",
    database: decodeURIComponent(u.pathname.slice(1)),
    role: decodeURIComponent(u.username),
  };
}

/**
 * What a run did and what `want` asks of it, as two objects to compare:
 *  - exit 0: stdout is exactly one JSON line; one target line.
 *  - exit 1: stdout is empty; the last stderr line starts `founder: ` and ends
 *    `Nothing was written.` (a failed COMMIT says "not known" instead); one
 *    target line, except for could-not-connect, which has none.
 *  - exit 2: stdout is empty; the first stderr line starts `founder: `, a
 *    later line starts `usage: `; no target line.
 */
function told(ran: Ran, want: Want) {
  const lines = ran.stderr === "" ? [] : ran.stderr.replace(/\n$/, "").split("\n");
  const first = lines[0] ?? "";
  const last = lines[lines.length - 1] ?? "";
  const targets = lines.filter((l) => l.startsWith(TARGET));
  const json = oneJsonLine(ran.stdout);

  const actual: Record<string, unknown> = { exit: ran.code ?? `none (${ran.signal})` };
  const expected: Record<string, unknown> = { exit: want.exit };
  const check = (name: string, got: unknown, wanted: unknown = true) => {
    actual[name] = got;
    expected[name] = wanted;
  };
  const lastContains = (text: string, wanted = true) =>
    check(`the last stderr line contains ${text}`, last.includes(text), wanted);

  const connected = () => {
    check("target lines", targets.length, 1);
    const url = ran.env.DATABASE_OWNER_URL;
    if (!url) throw new Error("test bug: a run that must connect was given no DATABASE_OWNER_URL");
    const to = targetOf(url);
    const named = (targets[0] ?? "").slice(TARGET.length);
    check(
      "the target line names the URL's",
      {
        host: named.includes(to.host),
        port: named.includes(to.port),
        database: named.includes(to.database),
        user: named.includes(to.role),
      },
      { host: true, port: true, database: true, user: true },
    );
  };
  const notConnected = () => check("target lines", targets.length, 0);

  if (want.exit === 0) {
    check("stdout is exactly one JSON line", json !== null);
    connected();
  } else if (want.exit === 1) {
    check("stdout is empty", ran.stdout === "");
    check("the last stderr line starts 'founder: '", last.startsWith("founder: "));
    const l = want.last;
    if (l.is === "commit failed") {
      check("the last stderr line matches /not known/i", /not known/i.test(last));
      lastContains("Nothing was written", false);
    } else {
      check("the last stderr line ends 'Nothing was written.'", last.endsWith("Nothing was written."));
    }
    if (l.is === "last line") {
      for (const text of l.contains) lastContains(text);
    } else if (l.is === "permission denied") {
      check("the last stderr line matches /permission denied/i", /permission denied/i.test(last));
      lastContains("DATABASE_OWNER_URL");
    } else if (l.is === "could not connect") {
      check("the last stderr line matches /could not connect/i", /could not connect/i.test(last));
      lastContains(l.code);
    }
    if (l.is === "could not connect") notConnected();
    else connected();
  } else {
    check("stdout is empty", ran.stdout === "");
    check("the first stderr line starts 'founder: '", first.startsWith("founder: "));
    check(
      "a later stderr line starts 'usage: '",
      lines.slice(1).some((line) => line.startsWith("usage: ")),
    );
    for (const text of want.first ?? []) check(`the first stderr line contains ${text}`, first.includes(text));
    if (want.firstAny !== undefined) {
      check(`the first stderr line contains one of ${want.firstAny.join(", ")}`, want.firstAny.some((t) => first.includes(t)));
    }
    notConnected();
  }
  return { actual, expected, json, target: targets[0] ?? "", lines };
}

function judge(label: string, ran: Ran, want: Want) {
  const t = told(ran, want);
  expect(t.actual, `${label}: ${shown(ran)}`).toEqual(t.expected);
  return t;
}

/** A run that must exit 0: its JSON, its target line and its stderr lines. */
async function succeeds(label: string, env: Record<string, string>, args: string[]) {
  const ran = await start(args, env);
  const t = judge(label, ran, { exit: 0 });
  if (t.json === null) throw new Error(`${label}: no JSON on stdout`);
  return { ran, json: t.json, target: t.target, lines: t.lines };
}

/** Many runs judged together, so one failure shows every case that is wrong. */
function tally() {
  const actual: Record<string, unknown> = {};
  const expected: Record<string, unknown> = {};
  const wrong: string[] = [];
  return {
    add(label: string, ran: Ran, want: Want) {
      const t = told(ran, want);
      actual[label] = t.actual;
      expected[label] = t.expected;
      if (JSON.stringify(t.actual) !== JSON.stringify(t.expected)) wrong.push(`${label}: ${shown(ran)}`);
    },
    /** Another fact about a case, compared with the rest. */
    note(label: string, got: unknown, wanted: unknown) {
      actual[label] = got;
      expected[label] = wanted;
      if (JSON.stringify(got) !== JSON.stringify(wanted)) wrong.push(`${label}: ${JSON.stringify(got)}`);
    },
    settle(title: string) {
      const more = wrong.length > 2 ? `\n… and ${wrong.length - 2} more` : "";
      expect(actual, `${title}\n${wrong.slice(0, 2).join("\n\n")}${more}`).toEqual(expected);
    },
  };
}

/* ─── What the database holds ──────────────────────────────────────────── */

/** Every row of every table in public, as text, by table. */
async function everything(db: Db): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  const tables = await db.query(
    `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`,
  );
  for (const { name } of tables) {
    out[name as string] = (await db.query(`SELECT x::text AS r FROM "${name as string}" x ORDER BY 1`)).map((r) => r.r as string);
  }
  return out;
}

/** The tables whose rows differ between two readings of `everything`, sorted. */
const changedTables = (a: Record<string, string[]>, b: Record<string, string[]>) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));

const dbClock = async (db: Db) => (await db.query(`SELECT clock_timestamp()::text AS t`))[0].t as string;

/** A clinic's subscription, as admin, with its two times as text and as milliseconds. */
const subOf = async (db: Db, clinic: string) =>
  (
    await db.query(
      `SELECT status, plan_code, plan_version, seats, price_per_seat_override_halalas AS override, reason,
              (extract(epoch FROM current_period_start) * 1000)::float8 AS start_ms,
              (extract(epoch FROM current_period_end) * 1000)::float8 AS end_ms
       FROM subscriptions WHERE clinic_id = $1`,
      [clinic],
    )
  )[0];

const limitOf = async (db: Db, clinic: string) =>
  (await db.query(`SELECT seat_limit FROM clinics WHERE id = $1`, [clinic]))[0]?.seat_limit as number | undefined;

/** A time the JSON prints, as "instant" when it is an ISO string within a millisecond of `ms`, else as printed. */
const instantOf = (printed: unknown, ms: unknown) => {
  if (printed === undefined) return "missing";
  if (printed === null) return null;
  if (typeof printed !== "string" || !ISO.test(printed)) return `not an ISO time: ${JSON.stringify(printed)}`;
  return typeof ms === "number" && Math.abs(Date.parse(printed) - ms) <= 1 ? "instant" : printed;
};

/** What the JSON's subscription should read for the row `r` (times as "instant"). */
const wantSub = (r: Row) => ({
  status: r.status,
  planCode: r.plan_code,
  planVersion: r.plan_version,
  seats: r.seats,
  pricePerSeatOverrideHalalas: r.override,
  pricePerSeatOverrideSar: r.override === null ? null : ((r.override as number) / 100).toFixed(2),
  currentPeriodStart: "instant",
  currentPeriodEnd: r.end_ms === null ? null : "instant",
  reason: r.reason,
});

/** The JSON's subscription with its two times compared to the row `r`'s. */
const gotSub = (s: Record<string, unknown> | undefined, r: Row) => ({
  ...(s ?? {}),
  currentPeriodStart: instantOf(s?.currentPeriodStart, r.start_ms),
  currentPeriodEnd: instantOf(s?.currentPeriodEnd, r.end_ms),
});

/** A scalar the spec gives no JSON type for, compared as text. */
const text = (v: unknown) => (v === undefined ? "missing" : String(v));

/* ─── Fixtures ─────────────────────────────────────────────────────────── */

const ENTERPRISE_NAME_AR = "المؤسسات";
/** The founder's name in the tests: written with its letters, never as escapes. */
const BY = "المؤسس";
const SEATS = 4;
const UNIT = 30000;
const TOTAL = SEATS * UNIT;

/** The active enterprise version 1, 1 to 9999 seats, as 199's worldDb seeds it (price 50000). */
async function enterprisePlan(db: Db): Promise<void> {
  await db.query(
    `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats,
                       report_allowance_per_seat, features, active, public, created_at)
     VALUES ('enterprise', 1, $1, 'Enterprise', 50000, 1, 9999, NULL, ARRAY[]::text[], true, false, $2)`,
    [ENTERPRISE_NAME_AR, CREATED_AT],
  );
}

/** A new clinic (the database gives it its trial), optionally with an active owner, as admin. */
async function newClinic(db: Db, id: string, withOwner = false): Promise<void> {
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [id, `عيادة ${id}`, CREATED_AT]);
  if (withOwner) {
    await db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, 'حساب اختبار', NULL, $2, $3)`, [
      `own_${id}`,
      `own_${id}@bank.test`,
      CREATED_AT,
    ]);
    await db.query(`INSERT INTO memberships(staff_id, clinic_id, role, "createdAt") VALUES ($1, $2, 'owner', $3)`, [
      `own_${id}`,
      id,
      CREATED_AT,
    ]);
  }
}

/** The founder's hand edit of one clinic's subscription, as admin (cause founder). */
async function founderSet(db: Db, clinic: string, set: string): Promise<void> {
  await db.query(
    `BEGIN;
     SELECT set_config('mada.subscription_cause', 'founder', true);
     UPDATE subscriptions SET reason = 'اختبار', ${set} WHERE clinic_id = '${clinic}';
     COMMIT`,
  );
}

/** `bank_invoice_issue` as admin: the answer. Exists on main, from 0031. */
/** What the two SQL functions answer, as far as the fixtures read it. */
type Answer = { result: string; invoice_number?: number };

async function issueSql(db: Db, clinic: string, seats = SEATS, unit = UNIT): Promise<Answer> {
  return (await db.query(`SELECT public.bank_invoice_issue($1, $2, $3, $4) AS r`, [clinic, seats, unit, BY]))[0].r as Answer;
}

/** `bank_transfer_record` as admin: the answer. */
async function recordSql(db: Db, clinic: string, invoice: number, amount: number, reference: string, receivedOn: string) {
  return (
    await db.query(`SELECT public.bank_transfer_record($1, $2, $3, $4, $5::date, $6) AS r`, [clinic, invoice, amount, reference, receivedOn, BY])
  )[0].r as Answer;
}

/** The Riyadh calendar day `plus` days from today, as YYYY-MM-DD. */
const riyadhDay = async (db: Db, plus: number) =>
  (await db.query(`SELECT ((now() AT TIME ZONE 'Asia/Riyadh')::date + $1::int)::text AS d`, [plus]))[0].d as string;

/** An issued invoice, as admin: its clinic, number and total. */
async function issued(db: Db, clinic: string): Promise<number> {
  const r = await issueSql(db, clinic);
  if (r.result !== "issued") throw new Error(`fixture: issuing for ${clinic} answered ${JSON.stringify(r)}`);
  return r.invoice_number as number;
}

const ISSUE_WITH = (clinic: string, seats: number, unit: number) => [
  "--issue-enterprise-invoice",
  "--clinic-id",
  clinic,
  "--seats",
  String(seats),
  "--price-per-seat-halalas",
  String(unit),
  "--by",
  BY,
];
const ISSUE = (clinic: string) => ISSUE_WITH(clinic, SEATS, UNIT);
const RECORD = (clinic: string, invoice: number, received: string, reference: string, amount = TOTAL) => [
  "--record-bank-transfer",
  "--clinic-id",
  clinic,
  "--invoice",
  String(invoice),
  "--amount-halalas",
  String(amount),
  "--received-on",
  received,
  "--bank-reference",
  reference,
  "--by",
  BY,
];

/** The exact SAR line of the issue mode, for SEATS seats at UNIT. */
const ISSUE_SAR_LINE = `founder: price per seat: 300.00 SAR per month (${UNIT} halalas), for ${SEATS} seats.`;
/** The exact SAR line of the record mode, for TOTAL. */
const RECORD_SAR_LINE = `founder: amount: 1200.00 SAR (${TOTAL} halalas).`;

/** The SAR line must be printed once, and before the one target line. */
function sarBeforeTarget(lines: string[], prefix: string, line: string) {
  const targetAt = lines.findIndex((l) => l.startsWith(TARGET));
  return {
    sarLines: lines.filter((l) => l.startsWith(prefix)),
    atLeastOneTargetLine: targetAt >= 0,
    sarIsBeforeTarget: lines.indexOf(line) >= 0 && lines.indexOf(line) < targetAt,
  };
}

const keysOf = (v: unknown) => (v !== null && typeof v === "object" ? Object.keys(v as object).sort() : v);

describe("the founder script's bank-transfer modes (#143)", () => {
  /* ─── T21 ────────────────────────────────────────────────────────────── */

  it(
    "T21: --issue-enterprise-invoice on a trialing clinic exits 0, prints the SAR line before the one target line and one JSON line that matches the stored rows, and writes exactly what bank_invoice_issue writes",
    () =>
      withMigratedDb("t21", async ({ db }) => {
        // On main the run exits 2 ("unknown option"), not 0.
        await enterprisePlan(db);
        await newClinic(db, "kt", true);
        const env = ownerEnv(db.ownerUrl);
        const before = await everything(db);
        const t0 = await dbClock(db);
        const { json, lines } = await succeeds("T21", env, ISSUE("kt"));
        const t1 = await dbClock(db);
        const after = await everything(db);

        expect(sarBeforeTarget(lines, "founder: price per seat:", ISSUE_SAR_LINE), "T21: the SAR line").toEqual({
          sarLines: [ISSUE_SAR_LINE],
          atLeastOneTargetLine: true,
          sarIsBeforeTarget: true,
        });

        // The JSON: exactly D10's keys.
        expect(
          { top: keysOf(json), clinic: keysOf(json.clinic), invoice: keysOf(json.invoice), plan: keysOf(json.plan) },
          `T21: the JSON keys of ${JSON.stringify(json)}`,
        ).toEqual({
          top: ["clinic", "invoice", "issuedBy", "plan", "voided"],
          clinic: ["id", "name"],
          invoice: [
            "kind",
            "number",
            "periodEnd",
            "periodStart",
            "seats",
            "status",
            "totalHalalas",
            "totalSar",
            "unitPriceHalalas",
            "unitPriceSar",
          ],
          plan: ["code", "version"],
        });

        // The stored rows.
        const rows = await db.query(
          `SELECT i.number::int AS number, i.status, i.subtotal_halalas, i.vat_halalas, i.vat_rate_basis_points, i.total_halalas,
                  (extract(epoch FROM i.period_start) * 1000)::float8 AS start_ms,
                  (extract(epoch FROM i.period_end) * 1000)::float8 AS end_ms,
                  (i.period_start BETWEEN $1::timestamptz AND $2::timestamptz) AS starts_at_issue,
                  (i.period_end = public.billing_period_end(i.period_start)) AS ends_by_rule,
                  b.kind, b.plan_code, b.plan_version, b.seats, b.issued_by, b.created_at IS NOT NULL AS has_created_at
           FROM subscription_invoices i JOIN subscription_bank_invoices b ON b.invoice_number = i.number AND b.clinic_id = i.clinic_id
           WHERE i.clinic_id = 'kt'`,
          [t0, t1],
        );
        expect(rows.length, "T21: one bank invoice for kt").toBe(1);
        const s = rows[0];
        const lineRows = await db.query(
          `SELECT line_no::int AS line_no, kind, description, quantity::int AS quantity, unit_price_halalas::int AS unit, amount_halalas::int AS amount
           FROM subscription_invoice_lines WHERE clinic_id = 'kt' ORDER BY line_no`,
        );
        const name = (await db.query(`SELECT name FROM clinics WHERE id = 'kt'`))[0].name;

        expect(
          {
            clinic: { id: json.clinic?.id, name: json.clinic?.name },
            invoice: {
              number: text(json.invoice?.number),
              kind: json.invoice?.kind,
              status: json.invoice?.status,
              periodStart: instantOf(json.invoice?.periodStart, s.start_ms),
              periodEnd: instantOf(json.invoice?.periodEnd, s.end_ms),
              seats: text(json.invoice?.seats),
              unitPriceHalalas: text(json.invoice?.unitPriceHalalas),
              unitPriceSar: json.invoice?.unitPriceSar,
              totalHalalas: text(json.invoice?.totalHalalas),
              totalSar: json.invoice?.totalSar,
            },
            plan: { code: json.plan?.code, version: text(json.plan?.version) },
            voided: json.voided,
            issuedBy: json.issuedBy,
          },
          "T21: the JSON against the stored rows",
        ).toEqual({
          clinic: { id: "kt", name },
          invoice: {
            number: String(s.number),
            kind: "start",
            status: "open",
            periodStart: "instant",
            periodEnd: "instant",
            seats: "4",
            unitPriceHalalas: "30000",
            unitPriceSar: "300.00",
            totalHalalas: "120000",
            totalSar: "1200.00",
          },
          plan: { code: "enterprise", version: "1" },
          voided: [],
          issuedBy: BY,
        });

        // The database effect is T3's.
        expect(
          {
            invoice: {
              status: s.status,
              subtotal: s.subtotal_halalas,
              vat: s.vat_halalas,
              vatRate: s.vat_rate_basis_points,
              total: s.total_halalas,
              startsAtIssue: s.starts_at_issue,
              endsByRule: s.ends_by_rule,
            },
            lines: lineRows,
            bank: { kind: s.kind, plan: s.plan_code, version: s.plan_version, seats: s.seats, by: s.issued_by, created: s.has_created_at },
            changed: changedTables(before, after),
          },
          "T21: the invoice, its one line, the bank invoice row and the tables that changed",
        ).toEqual({
          invoice: { status: "open", subtotal: TOTAL, vat: 0, vatRate: 0, total: TOTAL, startsAtIssue: true, endsByRule: true },
          lines: [{ line_no: 1, kind: "seats", description: `اشتراك مدى الشهري: ${ENTERPRISE_NAME_AR}`, quantity: SEATS, unit: UNIT, amount: TOTAL }],
          bank: { kind: "start", plan: "enterprise", version: 1, seats: SEATS, by: BY, created: true },
          changed: ["subscription_bank_invoices", "subscription_invoice_lines", "subscription_invoices"],
        });
      }),
    MIGRATED_MS,
  );

  /* ─── T22 ────────────────────────────────────────────────────────────── */

  it(
    "T22: --record-bank-transfer exits 0, prints the SAR line before the target line and one JSON line with the payment and the old and new subscription, writes what bank_transfer_record writes, and stores a --by and a --bank-reference carrying format characters and spaces cleaned",
    () =>
      withMigratedDb("t22", async ({ db }) => {
        // On main the run exits 2 ("unknown option"), not 0. The invoice is
        // issued in SQL (0031 is applied on main), so the first red is the run.
        await enterprisePlan(db);
        await newClinic(db, "kt", true);
        const number = await issued(db, "kt");
        const env = ownerEnv(db.ownerUrl);
        const received = await riyadhDay(db, -1);
        // U+200F and U+202E are format characters (\p{Cf}), never written as escapes.
        const typedReference = `  TRF-${String.fromCodePoint(0x200f)}001  `;
        const typedBy = ` ${String.fromCodePoint(0x202e)}${BY} `;
        const subBefore = await subOf(db, "kt");
        const limitBefore = await limitOf(db, "kt");
        const countOf = async (table: string) =>
          Number((await db.query(`SELECT count(*) AS n FROM ${table} WHERE clinic_id = 'kt'`))[0].n);
        const eventsBefore = await countOf("subscription_events");
        const seatEventsBefore = await countOf("seat_limit_events");
        const before = await everything(db);
        const t0 = await dbClock(db);
        const { json, lines } = await succeeds("T22", env, [
          ...RECORD("kt", number, received, typedReference).slice(0, -1),
          typedBy,
        ]);
        const t1 = await dbClock(db);
        const after = await everything(db);
        const subAfter = await subOf(db, "kt");

        expect(sarBeforeTarget(lines, "founder: amount:", RECORD_SAR_LINE), "T22: the SAR line").toEqual({
          sarLines: [RECORD_SAR_LINE],
          atLeastOneTargetLine: true,
          sarIsBeforeTarget: true,
        });
        expect(
          {
            top: keysOf(json),
            clinic: keysOf(json.clinic),
            invoice: keysOf(json.invoice),
            payment: keysOf(json.payment),
            subscription: keysOf(json.subscription),
          },
          `T22: the JSON keys of ${JSON.stringify(json)}`,
        ).toEqual({
          top: ["clinic", "invoice", "payment", "subscription"],
          clinic: ["id", "name"],
          invoice: ["number", "paidAt", "status", "totalHalalas", "totalSar"],
          payment: ["amountHalalas", "amountSar", "attemptId", "method", "receivedOn", "recordedBy", "reference"],
          subscription: ["new", "old"],
        });

        // The stored rows.
        const attempts = await db.query(
          `SELECT id::text AS id, method, reference, amount_halalas, status, failure_code, started_at = finished_at AS same_instant,
                  (started_at BETWEEN $1::timestamptz AND $2::timestamptz) AS at_record
           FROM subscription_invoice_attempts WHERE invoice_number = $3`,
          [t0, t1, number],
        );
        expect(attempts.length, "T22: one attempt").toBe(1);
        const a = attempts[0];
        const invoice = (
          await db.query(
            `SELECT status, paid_at IS NOT NULL AS has_paid_at, (extract(epoch FROM paid_at) * 1000)::float8 AS paid_ms,
                    (extract(epoch FROM period_start) * 1000)::float8 AS start_ms, (extract(epoch FROM period_end) * 1000)::float8 AS end_ms
             FROM subscription_invoices WHERE number = $1`,
            [number],
          )
        )[0];
        const transfer = (
          await db.query(`SELECT attempt_id::text AS attempt_id, clinic_id, received_on::text AS received_on, recorded_by FROM subscription_bank_transfers WHERE invoice_number = $1`, [number])
        )[0];
        const name = (await db.query(`SELECT name FROM clinics WHERE id = 'kt'`))[0].name;

        expect(
          {
            clinic: { id: json.clinic?.id, name: json.clinic?.name },
            invoice: {
              number: text(json.invoice?.number),
              status: json.invoice?.status,
              paidAt: instantOf(json.invoice?.paidAt, invoice.paid_ms),
              totalHalalas: text(json.invoice?.totalHalalas),
              totalSar: json.invoice?.totalSar,
            },
            payment: {
              attemptId: text(json.payment?.attemptId),
              method: json.payment?.method,
              reference: json.payment?.reference,
              amountHalalas: text(json.payment?.amountHalalas),
              amountSar: json.payment?.amountSar,
              receivedOn: json.payment?.receivedOn,
              recordedBy: json.payment?.recordedBy,
            },
            subscription: { old: gotSub(json.subscription?.old, subBefore), new: gotSub(json.subscription?.new, subAfter) },
          },
          "T22: the JSON against the stored rows",
        ).toEqual({
          clinic: { id: "kt", name },
          invoice: { number: String(number), status: "paid", paidAt: "instant", totalHalalas: "120000", totalSar: "1200.00" },
          payment: {
            attemptId: a.id,
            method: "bank_transfer",
            reference: "TRF-001",
            amountHalalas: "120000",
            amountSar: "1200.00",
            receivedOn: received,
            recordedBy: BY,
          },
          subscription: { old: wantSub(subBefore), new: wantSub(subAfter) },
        });

        // The database effect is T7's.
        const events = await db.query(
          `SELECT cause, actor, old_values->>'status' AS old_status, new_values->>'status' AS new_status
           FROM subscription_events WHERE clinic_id = 'kt' ORDER BY id`,
        );
        const seatEvents = await db.query(
          `SELECT old_limit, new_limit, actor, source FROM seat_limit_events WHERE clinic_id = 'kt' ORDER BY id`,
        );
        expect(
          {
            attempt: { method: a.method, reference: a.reference, amount: a.amount_halalas, status: a.status, failure: a.failure_code, same: a.same_instant, atRecord: a.at_record },
            transfer: { attempt: transfer?.attempt_id, clinic: transfer?.clinic_id, received: transfer?.received_on, by: transfer?.recorded_by },
            invoice: { status: invoice.status, paidAt: invoice.has_paid_at },
            subscription: {
              status: subAfter.status,
              plan: subAfter.plan_code,
              version: subAfter.plan_version,
              seats: subAfter.seats,
              override: subAfter.override,
              reason: subAfter.reason,
              periodIsInvoices: subAfter.start_ms === invoice.start_ms && subAfter.end_ms === invoice.end_ms,
            },
            seatLimit: await limitOf(db, "kt"),
            newSeatEvents: seatEvents.slice(seatEventsBefore),
            newEvents: events.slice(eventsBefore),
            changed: changedTables(before, after),
          },
          "T22: the attempt, the transfer, the invoice, the subscription, the seat limit, the history and the tables that changed",
        ).toEqual({
          attempt: { method: "bank_transfer", reference: "TRF-001", amount: TOTAL, status: "succeeded", failure: null, same: true, atRecord: true },
          transfer: { attempt: a.id, clinic: "kt", received, by: BY },
          invoice: { status: "paid", paidAt: true },
          subscription: {
            status: "active",
            plan: "enterprise",
            version: 1,
            seats: SEATS,
            override: UNIT,
            reason: null,
            periodIsInvoices: true,
          },
          seatLimit: SEATS,
          newSeatEvents: [{ old_limit: limitBefore, new_limit: SEATS, actor: BY, source: "payment" }],
          newEvents: [{ cause: "payment", actor: BY, old_status: "trialing", new_status: "active" }],
          changed: [
            "clinics",
            "seat_limit_events",
            "subscription_bank_transfers",
            "subscription_events",
            "subscription_invoice_attempts",
            "subscription_invoices",
            "subscriptions",
          ],
        });
      }),
    MIGRATED_MS,
  );

  /* ─── T23 ────────────────────────────────────────────────────────────── */

  it(
    "T23: a run of either mode with a missing, foreign, repeated or malformed option, or both flags, exits 2 naming the option before any connection is tried, and valid ones go on to fail to connect",
    async () => {
      // No database: nothing listens on the URL's port, so exit 2 rather than
      // 1 proves no connection was tried, and the two controls prove the port
      // really refuses. Every refusal case is a base with exactly one thing
      // changed. The SAR lines are not asserted here: the spec doesn't say
      // whether a refused run prints one.
      // On main every run exits 2 with "unknown option…", which names none of
      // the options, so every refusal case fails on its first line, and the
      // two controls exit 2, not 1. Nothing in T23 is green on main.
      const port = await freePort();
      const env = { DATABASE_OWNER_URL: `postgres://founder:${SECRET}@127.0.0.1:${port}/nodb` };
      const ISSUE_FLAG = "--issue-enterprise-invoice";
      const RECORD_FLAG = "--record-bank-transfer";
      const ISSUE_BASE = ISSUE("c1");
      const RECORD_BASE = RECORD("c1", 7, "2026-02-01", "TRF-1");
      // U+200F and U+202E are format characters (\p{Cf}), never written as escapes.
      const RLM = String.fromCodePoint(0x200f);
      const RLO = String.fromCodePoint(0x202e);

      /** `args` without `name` and its value. */
      const drop = (args: string[], name: string) => {
        const i = args.indexOf(name);
        if (i < 0) throw new Error(`fixture: no ${name} in ${JSON.stringify(args)}`);
        return args.filter((_, j) => j !== i && j !== i + 1);
      };
      /** `args` with `name`'s value replaced. */
      const set = (args: string[], name: string, value: string) => {
        const i = args.indexOf(name);
        if (i < 0) throw new Error(`fixture: no ${name} in ${JSON.stringify(args)}`);
        return args.map((a, j) => (j === i + 1 ? value : a));
      };
      /** The options (not the flag) of a base. */
      const optionsOf = (base: string[]) => base.filter((a) => a.startsWith("--") && a !== ISSUE_FLAG && a !== RECORD_FLAG);

      const cases: { label: string; args: string[]; want: Want }[] = [];
      const refused = (label: string, args: string[], first: string) => cases.push({ label, args, want: { exit: 2, first: [first] } });

      // Each required option missing (4 + 6).
      for (const name of optionsOf(ISSUE_BASE)) refused(`issue: missing ${name}`, drop(ISSUE_BASE, name), name);
      for (const name of optionsOf(RECORD_BASE)) refused(`record: missing ${name}`, drop(RECORD_BASE, name), name);

      // Both flags (1): every option of both modes is valid and given once, so only the flags conflict.
      // The first line must name at least one of the two flags.
      cases.push({
        label: "both flags, with every option of both modes",
        args: [...RECORD_BASE, ISSUE_FLAG, "--seats", "4", "--price-per-seat-halalas", "30000"],
        want: { exit: 2, firstAny: [ISSUE_FLAG, RECORD_FLAG] },
      });

      // Foreign options in each mode (8), and the other mode's own options (2).
      for (const [mode, base] of [
        ["issue", ISSUE_BASE],
        ["record", RECORD_BASE],
      ] as const) {
        refused(`${mode}: plus --reason`, [...base, "--reason", "r"], "--reason");
        refused(`${mode}: plus --comped`, [...base, "--comped"], "--comped");
        refused(`${mode}: plus --plan-code`, [...base, "--plan-code", "clinic"], "--plan-code");
        refused(`${mode}: plus --owner-name`, [...base, "--owner-name", "م"], "--owner-name");
      }
      refused("issue: plus --invoice", [...ISSUE_BASE, "--invoice", "7"], "--invoice");
      refused("record: plus --seats", [...RECORD_BASE, "--seats", "4"], "--seats");

      // Each option given twice, the second with another value (4 + 6).
      for (const name of optionsOf(ISSUE_BASE)) refused(`issue: ${name} twice`, [...ISSUE_BASE, name, "9"], name);
      for (const name of optionsOf(RECORD_BASE)) refused(`record: ${name} twice`, [...RECORD_BASE, name, "9"], name);

      // --seats: 1 to 9999, no sign or leading zero (4).
      for (const v of ["0", "10000", "01", "+1"]) refused(`issue: --seats ${JSON.stringify(v)}`, set(ISSUE_BASE, "--seats", v), "--seats");
      // --price-per-seat-halalas: 1 to 9 digits, no leading zero or point (4).
      for (const v of ["0", "0100", "1000000000", "1.5"]) {
        refused(`issue: --price-per-seat-halalas ${JSON.stringify(v)}`, set(ISSUE_BASE, "--price-per-seat-halalas", v), "--price-per-seat-halalas");
      }
      // --invoice (2) and --amount-halalas (1).
      for (const v of ["0", "x"]) refused(`record: --invoice ${JSON.stringify(v)}`, set(RECORD_BASE, "--invoice", v), "--invoice");
      refused('record: --amount-halalas "0"', set(RECORD_BASE, "--amount-halalas", "0"), "--amount-halalas");
      // --received-on: a real date from the year 2000 (3).
      for (const v of ["2026-02-30", "1999-12-31", "2026-1-1"]) {
        refused(`record: --received-on ${JSON.stringify(v)}`, set(RECORD_BASE, "--received-on", v), "--received-on");
      }
      // An empty, format-characters-only or control-character reference (3), and by in both modes (6).
      for (const v of ["", `${RLM}${RLO}`, "a\nb"]) {
        refused(`record: --bank-reference ${JSON.stringify(v)}`, set(RECORD_BASE, "--bank-reference", v), "--bank-reference");
        refused(`issue: --by ${JSON.stringify(v)}`, set(ISSUE_BASE, "--by", v), "--by");
        refused(`record: --by ${JSON.stringify(v)}`, set(RECORD_BASE, "--by", v), "--by");
      }
      // An empty clinic id (2).
      refused('issue: --clinic-id ""', set(ISSUE_BASE, "--clinic-id", ""), "--clinic-id");
      refused('record: --clinic-id ""', set(RECORD_BASE, "--clinic-id", ""), "--clinic-id");

      // Controls (2): valid input reaches the connection attempt, which is refused.
      const refusedConnection: Want = { exit: 1, last: { is: "could not connect", code: "ECONNREFUSED" } };
      cases.push({ label: "control: the issue base", args: ISSUE_BASE, want: refusedConnection });
      cases.push({ label: "control: the record base", args: RECORD_BASE, want: refusedConnection });

      expect(cases.length, "fixture: the number of T23 cases").toBe(58);

      const all = tally();
      for (const c of cases) all.add(c.label, await start(c.args, env), c.want);
      all.settle("T23");
    },
    NO_SERVER_MS,
  );

  /* ─── T24 ────────────────────────────────────────────────────────────── */

  it(
    "T24: each refusal exits 1, writes nothing and ends with the text its answer needs, then \"Nothing was written.\"",
    () =>
      withMigratedDb("t24", async ({ db, defer }) => {
        // Every case is judged first (exit 1, the last line, one target line);
        // then the tables are compared with their state before the run. Each
        // case has its own clinic. On main every run exits 2 ("unknown option"),
        // not 1. The setup uses SQL that exists on main (0031 is applied).
        await enterprisePlan(db);
        const env = ownerEnv(db.ownerUrl);
        const received = await riyadhDay(db, -1);
        const all = tally();
        const unchanged: Record<string, string[]> = {};
        const wantUnchanged: Record<string, string[]> = {};

        const refusesWith = async (label: string, args: string[], last: Last, on: Db = db, runEnv: Record<string, string> = env) => {
          const before = await everything(on);
          all.add(label, await start(args, runEnv), { exit: 1, last });
          unchanged[label] = changedTables(before, await everything(on));
          wantUnchanged[label] = [];
        };
        const refuses = (label: string, args: string[], contains: string[], on: Db = db) =>
          refusesWith(label, args, { is: "last line", contains }, on);

        // Unknown clinic, in both modes.
        await refuses("issue: unknown clinic", ISSUE("no-such"), ['no clinic with id "no-such"']);
        await refuses("record: unknown clinic", RECORD("no-such", 1, received, "TRF-U"), ['no clinic with id "no-such"']);

        // not_allowed: a cancelled clinic. The status and the word enterprise.
        await newClinic(db, "kn");
        await founderSet(db, "kn", `status = 'cancelled'`);
        await refuses("issue: not allowed", ISSUE("kn"), ["cancelled", "enterprise"]);

        // payment_in_progress: a pending card attempt, started five minutes ago, on an open invoice.
        await newClinic(db, "kp");
        await db.query(`
          DO $$
          DECLARE n integer;
          BEGIN
            INSERT INTO subscription_invoices(clinic_id, period_start, period_end, subtotal_halalas, vat_rate_basis_points, vat_halalas, total_halalas, status)
            VALUES ('kp', now(), now() + interval '1 month', 10000, 0, 0, 10000, 'open') RETURNING number INTO n;
            INSERT INTO subscription_invoice_lines(invoice_number, clinic_id, line_no, kind, description, quantity, unit_price_halalas, amount_halalas)
            VALUES (n, 'kp', 1, 'seats', 'x', 1, 10000, 10000);
            INSERT INTO subscription_invoice_attempts(invoice_number, clinic_id, method, reference, amount_halalas, status, started_at, finished_at)
            VALUES (n, 'kp', 'card', 'pay_kp', 10000, 'pending', now() - interval '5 minutes', NULL);
          END
          $$`);
        await refuses("issue: payment in progress", ISSUE("kp"), ["card payment", "in progress"]);

        // unknown_invoice: a number that doesn't exist.
        await newClinic(db, "ku");
        await refuses("record: unknown invoice", RECORD("ku", 987654, received, "TRF-N"), ["no enterprise invoice 987654"]);

        // already_paid.
        await newClinic(db, "ka");
        const nA = await issued(db, "ka");
        expect((await recordSql(db, "ka", nA, TOTAL, "TRF-A", received)).result, "fixture: ka's transfer is recorded").toBe("recorded");
        await refuses("record: already paid", RECORD("ka", nA, received, "TRF-A2"), ["already paid"]);

        // void: the first of two invoices, voided by the second.
        await newClinic(db, "kv");
        const nV = await issued(db, "kv");
        await issued(db, "kv");
        await refuses("record: void invoice", RECORD("kv", nV, received, "TRF-V"), ["void"]);

        // amount_mismatch: half the total, and the total in halalas.
        await newClinic(db, "km");
        const nM = await issued(db, "km");
        await refuses("record: partial amount", RECORD("km", nM, received, "TRF-M", TOTAL / 2), ["partial", String(TOTAL)]);

        // reference_used: a reference recorded at another clinic.
        await newClinic(db, "kr");
        const nR = await issued(db, "kr");
        await newClinic(db, "ks");
        const nS = await issued(db, "ks");
        expect((await recordSql(db, "ks", nS, TOTAL, "TRF-USED", received)).result, "fixture: ks's transfer is recorded").toBe("recorded");
        await refuses("record: bank reference used", RECORD("kr", nR, received, "TRF-USED"), ["bank reference", "already"]);

        // received_in_future: two days after today in Riyadh.
        await newClinic(db, "kf");
        const nF = await issued(db, "kf");
        await refuses("record: received in the future", RECORD("kf", nF, await riyadhDay(db, 2), "TRF-F"), ["--received-on"]);

        // expired: an invoice issued 60 days ago, with the clock put back for the issue only.
        await newClinic(db, "ke");
        const original = (await db.query(`SELECT pg_get_functiondef('public.billing_now'::regproc) AS d`))[0].d as string;
        const past = (
          await db.query(`SELECT to_char((now() - interval '60 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS t`)
        )[0].t as string;
        let nE: number;
        await db.query(
          `CREATE OR REPLACE FUNCTION public.billing_now() RETURNS timestamptz LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$ BEGIN RETURN '${past}'::timestamptz; END $$`,
        );
        try {
          nE = await issued(db, "ke");
        } finally {
          await db.query(original);
        }
        await refuses("record: period has ended", RECORD("ke", nE, received, "TRF-E"), ["period has ended"]);

        // not_applicable: the clinic was cancelled after the invoice was issued.
        await newClinic(db, "ko");
        const nO = await issued(db, "ko");
        await founderSet(db, "ko", `status = 'cancelled'`);
        await refuses("record: moved on", RECORD("ko", nO, received, "TRF-O"), ["moved on"]);

        // The app role's URL: permission denied, in both modes.
        await newClinic(db, "kd");
        const nD = await issued(db, "kd");
        const appEnv = ownerEnv(db.url);
        await refusesWith("issue: the app role's URL", ISSUE("kd"), { is: "permission denied" }, db, appEnv);
        await refusesWith("record: the app role's URL", RECORD("kd", nD, received, "TRF-D"), { is: "permission denied" }, db, appEnv);

        // plan_retired: an invoice on enterprise v1, then v1 retired.
        await newClinic(db, "kx");
        const nX = await issued(db, "kx");
        await db.query(`UPDATE plans SET active = false WHERE code = 'enterprise' AND version = 1`);
        await refuses("record: plan retired", RECORD("kx", nX, received, "TRF-X"), ["retired"]);

        // no_plan: no active enterprise version at all (v1 is retired and there is no v2 yet).
        await newClinic(db, "kz");
        await refuses("issue: no active enterprise plan", ISSUE("kz"), ["no active enterprise"]);

        // seats_out_of_range: an active enterprise v2 of 13 to 4321 seats; the message holds both numbers.
        await db.query(
          `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats,
                             report_allowance_per_seat, features, active, public, created_at)
           VALUES ('enterprise', 2, $1, 'Enterprise', 50000, 13, 4321, NULL, ARRAY[]::text[], true, false, $2)`,
          [ENTERPRISE_NAME_AR, CREATED_AT],
        );
        await refuses("issue: too few seats", ISSUE_WITH("kz", 1, UNIT), ["13", "4321"]);
        await refuses("issue: too many seats", ISSUE_WITH("kz", 4322, UNIT), ["13", "4321"]);

        // A database migrated only to 0030: the functions are missing.
        const old = await freshDb(defer);
        await applyAll(old.ownerUrl, migrationsUpTo0030());
        const oldDb: Db = { name: old.name, url: old.url, ownerUrl: old.ownerUrl, query: (sql, params) => runOn(old.ownerUrl, sql, params) };
        const oldEnv = ownerEnv(old.ownerUrl);
        await refusesWith("issue: migrated only to 0030", ISSUE("c1"), { is: "last line", contains: ["not migrated"] }, oldDb, oldEnv);
        await refusesWith("record: migrated only to 0030", RECORD("c1", 1, received, "TRF-0"), { is: "last line", contains: ["not migrated"] }, oldDb, oldEnv);

        all.settle("T24");
        expect(unchanged, "T24: no table changed in any case").toEqual(wantUnchanged);
        expect(Object.keys(unchanged).length, "fixture: the number of T24 cases").toBe(20);
      }),
    MIGRATED_MS * 3,
  );

  /* ─── T25 ────────────────────────────────────────────────────────────── */

  it(
    "T25: two record runs started together on one invoice, with different references: one exits 0 and the other exits 1 \"already paid\"; one attempt, one transfer and one event result",
    () =>
      withMigratedDb("t25", async ({ db }) => {
        // On main both runs exit 2 ("unknown option").
        await enterprisePlan(db);
        await newClinic(db, "kt", true);
        const number = await issued(db, "kt");
        const env = ownerEnv(db.ownerUrl);
        const received = await riyadhDay(db, -1);
        const countOf = async (table: string) =>
          Number((await db.query(`SELECT count(*) AS n FROM ${table} WHERE clinic_id = 'kt'`))[0].n);
        const eventsBefore = await countOf("subscription_events");

        const [a, b] = await Promise.all([
          start(RECORD("kt", number, received, "TRF-A"), env),
          start(RECORD("kt", number, received, "TRF-B"), env),
        ]);
        const [won, lost] = a.code === 0 ? [a, b] : [b, a];
        judge("T25: the run that wins", won, { exit: 0 });
        judge("T25: the run that loses", lost, { exit: 1, last: { is: "last line", contains: ["already paid"] } });

        const winningReference = won.args[won.args.indexOf("--bank-reference") + 1];
        const attempts = await db.query(
          `SELECT method, reference, status FROM subscription_invoice_attempts WHERE invoice_number = $1`,
          [number],
        );
        const events = await db.query(`SELECT cause, actor FROM subscription_events WHERE clinic_id = 'kt' ORDER BY id`);
        expect(
          { attempts, transfers: await countOf("subscription_bank_transfers"), newEvents: events.slice(eventsBefore) },
          "T25: one attempt, one transfer and one event",
        ).toEqual({
          attempts: [{ method: "bank_transfer", reference: winningReference, status: "succeeded" }],
          transfers: 1,
          newEvents: [{ cause: "payment", actor: BY }],
        });
      }),
    MIGRATED_MS,
  );

  /* ─── T26 ────────────────────────────────────────────────────────────── */

  it(
    "T26: when the connection is lost during COMMIT a record run exits 1 saying the outcome is not known, never \"Nothing was written.\"; without the trigger it commits",
    () =>
      withMigratedDb("t26", async ({ db }) => {
        // pg-founder's F29 trigger, on subscription_bank_transfers: it ends the
        // command's own session at COMMIT, after the run wrote its row. Here
        // the server did roll back; the command can't tell. On main the run
        // exits 2 ("unknown option"), not 1.
        await enterprisePlan(db);
        await newClinic(db, "kt", true);
        const number = await issued(db, "kt");
        const env = ownerEnv(db.ownerUrl);
        const args = RECORD("kt", number, await riyadhDay(db, -1), "TRF-1");
        await db.query(`CREATE FUNCTION founder_test_drop_at_commit_transfers() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_terminate_backend(pg_backend_pid());
  RETURN NULL;
END $$`);
        await db.query(`CREATE CONSTRAINT TRIGGER founder_test_drop_at_commit_transfers AFTER INSERT ON subscription_bank_transfers
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION founder_test_drop_at_commit_transfers()`);
        const before = await everything(db);

        judge("T26", await start(args, env), { exit: 1, last: { is: "commit failed" } });
        expect(await everything(db), "T26: the rows are unchanged").toEqual(before);

        // Control: without the trigger the same command commits.
        await db.query(`DROP TRIGGER founder_test_drop_at_commit_transfers ON subscription_bank_transfers`);
        await succeeds("T26 control: the same command with the trigger dropped", env, args);
        expect(
          (await db.query(`SELECT status FROM subscription_invoices WHERE number = $1`, [number]))[0].status,
          "T26 control: the invoice is paid",
        ).toBe("paid");
      }),
    MIGRATED_MS,
  );
});
