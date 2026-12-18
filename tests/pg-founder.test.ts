import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import {
  APP_ROLE,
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
import { CONTROL, FORMAT_ONLY, KEPT, STRIPPED, points, type StoredCase } from "./staff-name-cases";

// F1–F15 of #44 (founder script: create a clinic and its owner), written
// before the implementation, in a separate session, from the approved spec
// (v2, with the approval's amendments 5–7). PR 44-0 ships them with no
// script, so every one is red on main by design.
//
// The tests never import the command. Each run spawns
// `node scripts/founder.mjs` the way an operator would, and judges it by its
// exit code, stdout and stderr (D13).
//
// What each does on main, where the script doesn't exist and Node exits 1
// with "Cannot find module":
//  - F1, F2, F12, F13: the first run exits 1, not 0.
//  - F3, F9: the setup run that must exit 0 exits 1.
//  - F5: neither run exits 0.
//  - F10, F11: exit 1, not 2.
//  - F4, F6, F7, F8, F15: the exit code is 1 as expected, but stderr is
//    Node's error: no `founder: ` last line with the stated pattern, and no
//    target line.
//  - F14: (a)–(c) exit 1, not 2; (d) and (e) exit 1 as expected, with Node's
//    error instead of the could-not-connect line.
//
// F19–F21 of #109 (the seat-limit mode) were removed by #130 (PR 130-0): from
// 130a that mode no longer exists, because the seat limit follows the
// subscription's seats. F26–F29 of #130, at the end of this file, test the
// subscription mode that replaces it. They are red on main by design, until
// 130a merges: every run exits 2 ("unknown option").
//
// "As admin" is the harness's admin URL (`db.query`, `db.ownerUrl`), a
// superuser. "As mada_app" is `db.url`.
//
// The helpers `runOn`, `copyOf`, `asRole`, `applyAs` and `dbOwnedByNewRole`
// follow the ones in pg-staff.test.ts, and nothing is shared. A migrated
// database here is a template copy of one database migrated once in this
// file, by a server start, the first time a test asks for one.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = path.join(ROOT, "scripts", "founder.mjs");

/** Planted as the password of every usable DATABASE_OWNER_URL. No run may print it. */
const SECRET = "founder-test-secret";

/** Each spawned command's own limit. */
const RUN_LIMIT_MS = 30_000;

/** A test on a migrated database: the first one in a run also pays for the migrating server start. */
const MIGRATED_MS = SERVER_START_MS + 60_000;
/** A test with no server. */
const NO_SERVER_MS = 120_000;

const TARGET = "founder: target: ";
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const NOW = "2026-11-25T09:00:00.000Z";
const C1_NAME = "عيادة العلاج الطبيعي";

/** A new clinic's seat limit, and c1's after 0012's backfill (#109, Q2). */
const STARTING_LIMIT = 5;
/** #134 (PR 134-0): a new clinic's trial has 3 seats, and the clinic's limit follows. */
const TRIAL_SEATS = 3;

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

/* ─── Connections ──────────────────────────────────────────────────────── */

/**
 * TEST_DATABASE_URL, which must also name a user (amendment 6): the command
 * is spawned with PATH only, so `pg` has no USER to fall back on.
 */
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

/** `url` with the planted password. Trust auth locally and in CI, so it is ignored by the server. */
function withSecret(url: string): string {
  const u = new URL(url);
  if (u.username === "") {
    throw new Error("a DATABASE_OWNER_URL for the founder command must name a user: the command gets PATH only.");
  }
  u.password = SECRET;
  return u.href;
}

/** The command's environment (besides PATH) for a usable owner URL. */
const ownerEnv = (url: string) => ({ DATABASE_OWNER_URL: withSecret(url) });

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

/** `url` with another role as its user. Trust auth locally and in CI, so no password. */
function asRole(url: string, role: string) {
  const u = new URL(url);
  u.username = role;
  u.password = "";
  return u.href;
}

/* ─── Databases ────────────────────────────────────────────────────────── */

/** A fresh, empty database: nothing applied. Dropped by `defer`. */
async function freshDb(defer: (cleanup: () => unknown) => void): Promise<TestDb> {
  adminUrl();
  const db = await createTestDb();
  defer(db.drop);
  return db;
}

/** The one database a server migrates in this file; every migrated database is a copy of it. */
let template: Promise<TestDb> | undefined;

/**
 * A fresh database migrated (and seeded with c1 and the demo rows) by one
 * server start and migrate() (GET /api/auth/session), as pg-staff's `withMigratedDb` does.
 * Built once, by the first test that needs it; a failed build fails every
 * such test with the same error.
 */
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

/**
 * A copy of `db` (CREATE DATABASE … TEMPLATE): schema, grants, policies and
 * rows.
 */
async function copyOf(db: TestDb, suffix: string): Promise<Db & { drop: () => Promise<unknown> }> {
  const admin = adminUrl();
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

/**
 * One migrated database for one test: it holds c1, the demo seed, and empty
 * `staff` and `memberships`. `tag` keeps the copies' names apart.
 */
function withMigratedDb<T>(tag: string, fn: (ctx: { db: Db; defer: (cleanup: () => unknown) => void }) => Promise<T>) {
  return withCleanup(async (defer) => {
    const db = await copyOf(await migratedTemplate(), tag);
    defer(db.drop);
    return fn({ db, defer });
  });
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

/** Applies the named files in order as `url`. A failure names its file. */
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

/**
 * A fresh database owned by a new, random-named role with the given
 * attributes. Roles are cluster-wide and test files run in parallel, hence
 * the random name. Cleanups run in reverse: the database is dropped first,
 * then the role, which by then owns nothing.
 */
async function dbOwnedByNewRole(defer: (cleanup: () => unknown) => void, attributes: string) {
  const admin = adminUrl();
  const role = `mada_test_owner_${randomBytes(4).toString("hex")}`;
  await runOn(admin, `CREATE ROLE ${role} ${attributes}`);
  defer(() => runOn(admin, `DROP ROLE IF EXISTS ${role}`));
  const db = await createTestDb();
  defer(db.drop);
  await runOn(admin, `ALTER DATABASE ${db.name} OWNER TO ${role}`);
  return { db, role, url: asRole(db.ownerUrl, role) };
}

/* ─── The command ──────────────────────────────────────────────────────── */

type Ran = {
  args: string[];
  /** What the command got besides PATH. */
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
 * Spawns `node scripts/founder.mjs` with `args` as its argv, byte for byte
 * and never through a shell. Its `cwd` is a new empty directory, its
 * environment is exactly PATH plus `env` (nothing inherited: no
 * TEST_DATABASE_URL, DATABASE_URL or PG*), and stdin is ignored. A run that
 * is still going after 30 s is killed, by its PID, and fails the test with a
 * message saying so.
 *
 * Every run, whatever the test expects of it, is checked here for the
 * planted password. What else a run must look like is in `told`.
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

/** The success JSON (exit 0). */
type Success = {
  clinic: { id: string; name: string; created: boolean };
  owner: { id: string; name: string; phone: string | null; email: string | null };
  role: string;
};

/** stdout as exactly one line of JSON holding an object, or null. The line's own terminator is not a second line. */
function oneJsonLine(stdout: string): Success | null {
  const body = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
  if (body === "" || body.includes("\n")) return null;
  try {
    const value: unknown = JSON.parse(body);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Success) : null;
  } catch {
    return null;
  }
}

/** The last stderr line of an exit 1, by the cases of the spec's table. */
type Last =
  /** `/phone/i` and `/already/i`, and not `/email/i`. */
  | { is: "phone already stored" }
  /** `/email/i` and `/already/i`, and not `/phone/i`. */
  | { is: "email already stored" }
  /** F3(a), where both collide: `/already/i` and `/phone|email/i`. */
  | { is: "already stored" }
  /** `/no clinic/i` and the id in double quotes. */
  | { is: "no clinic"; id: string }
  /** A table is missing (42P01): `/migrat/i`. */
  | { is: "not migrated"; names?: string }
  /** 42501: `/permission denied/i` and the text DATABASE_OWNER_URL. */
  | { is: "permission denied" }
  /** `/could not connect/i` and the error's code. No connection opened, so no target line. */
  | { is: "could not connect"; code: string }
  /** `/not known/i`, and not the text `Nothing was written`. */
  | { is: "commit failed" }
  /** F28(e) and (f): the last line contains each of these texts (#130). */
  | { is: "last line"; contains: string[] }
  /** Any other database error: its SQLSTATE. */
  | { is: "sqlstate"; code: string }
  /** F24(1), a retire of a plan version that doesn't exist: `no plan "<code>" version <n>`. */
  | { is: "no plan"; code: string; version: string }
  /** Only what every exit 1 must look like. */
  | { is: "refused" };

type Want =
  | { exit: 0 }
  /** `absent`: texts stderr must not contain (amendment 5). */
  | { exit: 1; last: Last; absent?: string[]; first?: string[] }
  /** `first`: texts the first stderr line must contain. `anywhere`: texts stderr must contain. `absent`: texts stderr must not contain. */
  | { exit: 2; first?: string[]; anywhere?: string[]; absent?: string[] };

type Refusal = Exclude<Want, { exit: 0 }>;

/** Where a usable URL points, in the target line's terms. */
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
 * What a run did and what `want` asks of it, as two objects to compare. The
 * spec's Conventions are here and nowhere else, so no run can skip them:
 *  - exit 0: stdout is exactly one JSON line.
 *  - exit 1: stdout is empty; the last stderr line starts `founder: ` and
 *    ends `Nothing was written.` (a failed COMMIT says "not known" instead),
 *    and matches its case's patterns.
 *  - exit 2: stdout is empty; the first stderr line starts `founder: `, and
 *    a later line starts `usage: `.
 *  - Target lines (stderr lines starting `founder: target: `): exactly one
 *    on a run that opened a connection (every exit 0, and every exit 1 but
 *    could-not-connect), naming the host, port, database and user of the
 *    URL the test passed; none on any other run.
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
  const lastMatches = (re: RegExp, wanted = true) => check(`the last stderr line matches ${re}`, re.test(last), wanted);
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
      lastMatches(/not known/i);
      lastContains("Nothing was written", false);
    } else {
      check("the last stderr line ends 'Nothing was written.'", last.endsWith("Nothing was written."));
    }
    if (l.is === "phone already stored") {
      lastMatches(/phone/i);
      lastMatches(/already/i);
      lastMatches(/email/i, false);
    } else if (l.is === "email already stored") {
      lastMatches(/email/i);
      lastMatches(/already/i);
      lastMatches(/phone/i, false);
    } else if (l.is === "already stored") {
      lastMatches(/already/i);
      lastMatches(/phone|email/i);
    } else if (l.is === "no clinic") {
      lastMatches(/no clinic/i);
      lastContains(`"${l.id}"`);
    } else if (l.is === "not migrated") {
      lastMatches(/migrat/i);
      if (l.names !== undefined) lastContains(l.names);
    } else if (l.is === "last line") {
      for (const text of l.contains) lastContains(text);
    } else if (l.is === "permission denied") {
      lastMatches(/permission denied/i);
      lastContains("DATABASE_OWNER_URL");
    } else if (l.is === "could not connect") {
      lastMatches(/could not connect/i);
      lastContains(l.code);
    } else if (l.is === "sqlstate") {
      lastContains(l.code);
    } else if (l.is === "no plan") {
      lastContains(`no plan "${l.code}" version ${l.version}`);
    }
    for (const text of want.first ?? []) check(`the first stderr line contains ${text}`, first.includes(text));
    for (const text of want.absent ?? []) check(`stderr contains ${text}`, ran.stderr.includes(text), false);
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
    for (const text of want.anywhere ?? []) check(`stderr contains ${text}`, ran.stderr.includes(text));
    for (const text of want.absent ?? []) check(`stderr contains ${text}`, ran.stderr.includes(text), false);
    notConnected();
  }
  return { actual, expected, json, target: targets[0] ?? "" };
}

/** Fails the test unless the run did what `want` says. */
function judge(label: string, ran: Ran, want: Want) {
  const t = told(ran, want);
  expect(t.actual, `${label}: ${shown(ran)}`).toEqual(t.expected);
  return t;
}

/** A run that must exit 0: its JSON and its target line. */
function judgeSuccess(label: string, ran: Ran) {
  const { json, target } = judge(label, ran, { exit: 0 });
  if (json === null) throw new Error(`${label}: no JSON on stdout`);
  return { json, target };
}

/** `founder <args>` that must exit 0. */
async function succeeds(label: string, env: Record<string, string>, args: string[]) {
  return judgeSuccess(label, await start(args, env));
}

/** `founder <args>` that must exit 1 or 2 as `want` says. Returns its target line ("" when it has none). */
async function fails(label: string, env: Record<string, string>, args: string[], want: Refusal) {
  return judge(label, await start(args, env), want).target;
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
    settle(title: string) {
      const more = wrong.length > 2 ? `\n… and ${wrong.length - 2} more` : "";
      expect(actual, `${title}\n${wrong.slice(0, 2).join("\n\n")}${more}`).toEqual(expected);
    },
  };
}

/* ─── What the database holds ──────────────────────────────────────────── */

const TABLES = ["clinics", "staff", "memberships"] as const;
type Rows = Record<(typeof TABLES)[number], Row[]>;

/** "Rows": all rows of `clinics`, `staff` and `memberships`, read as admin, in a fixed order. */
async function readRows(db: Db): Promise<Rows> {
  return {
    clinics: await db.query(`SELECT * FROM clinics ORDER BY id`),
    staff: await db.query(`SELECT * FROM staff ORDER BY id`),
    memberships: await db.query(`SELECT * FROM memberships ORDER BY staff_id, clinic_id`),
  };
}

/**
 * The rows `after` holds that `before` didn't. Everything `before` held must
 * still be there, unchanged.
 */
function gained(label: string, before: Rows, after: Rows): Rows {
  const out = {} as Rows;
  for (const table of TABLES) {
    const had = new Set(before[table].map((r) => JSON.stringify(r)));
    out[table] = after[table].filter((r) => !had.has(JSON.stringify(r)));
    expect(
      after[table].filter((r) => had.has(JSON.stringify(r))),
      `${label}: the ${table} rows that were there before`,
    ).toEqual(before[table]);
  }
  return out;
}

const counts = (rows: Rows) => ({
  clinics: rows.clinics.length,
  staff: rows.staff.length,
  memberships: rows.memberships.length,
});

const ONE_OF_EACH = { clinics: 1, staff: 1, memberships: 1 };

/** "Lookup": sign_in_lookup as `mada_app`, with no clinic context. */
const lookup = (db: Db, identifier: string) => runOn(db.url, "SELECT * FROM sign_in_lookup($1)", [identifier]);

const lookupRow = (json: Success) => [{ staff_id: json.owner.id, clinic_id: json.clinic.id, role: "owner" }];

/** One transaction as `mada_app` with the clinic set the way the app sets it. */
async function asClinic<T>(db: Db, clinic: string, body: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: db.url });
  await client.connect();
  try {
    const [who] = (await client.query("SELECT current_user AS who")).rows;
    if (who.who !== APP_ROLE) throw new Error(`setup: connected as ${who.who}, not ${APP_ROLE}`);
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.clinic_id', $1, true)", [clinic]);
    const out = await body(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/**
 * What one statement inside a transaction was refused with. It runs under a
 * savepoint that is rolled back either way, so a refusal doesn't abort the
 * transaction and a write that wrongly succeeds is undone.
 */
async function refusal(client: pg.Client, sql: string, params: unknown[]) {
  await client.query("SAVEPOINT attempt");
  let said: { code: string | null; message: string } = { code: null, message: "accepted" };
  try {
    await client.query(sql, params);
  } catch (e) {
    const err = e as { code?: string; message: string };
    said = { code: err.code ?? null, message: err.message };
  }
  await client.query("ROLLBACK TO SAVEPOINT attempt");
  await client.query("RELEASE SAVEPOINT attempt");
  return said;
}

/* ─── F9's snapshot ────────────────────────────────────────────────────── */

type Snapshot = Record<string, Row[]>;

/**
 * Everything that decides what `mada_app` may do in this database, read as
 * admin on one connection: the role itself, every relation, column, function
 * and policy in `public`, the schema, the default privileges and the
 * database's own ACL.
 */
async function privilegeSnapshot(db: Db): Promise<Snapshot> {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  const read = async (sql: string, params?: unknown[]) => (await client.query(sql, params)).rows as Row[];
  try {
    return {
      "mada_app's role attributes": await read(
        `SELECT rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication, rolbypassrls,
                rolconnlimit, rolvaliduntil::text AS rolvaliduntil, rolconfig
         FROM pg_roles WHERE rolname = $1`,
        [APP_ROLE],
      ),
      "roles mada_app is a member of": await read(
        `SELECT r.rolname AS role, m.admin_option
         FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid
         WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = $1) ORDER BY 1`,
        [APP_ROLE],
      ),
      "relations in public": await read(
        `SELECT c.relname, c.relkind, pg_get_userbyid(c.relowner) AS owner, c.relacl::text AS relacl,
                c.relrowsecurity, c.relforcerowsecurity,
                CASE WHEN c.relkind IN ('r', 'p', 'v', 'm', 'f') THEN ARRAY(
                  SELECT p FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'])
                    WITH ORDINALITY AS t(p, n)
                  WHERE has_table_privilege($1::name, c.oid, p) ORDER BY n
                ) END AS app_table_privileges,
                CASE WHEN c.relkind = 'S' THEN ARRAY(
                  SELECT p FROM unnest(ARRAY['USAGE', 'SELECT', 'UPDATE']) WITH ORDINALITY AS t(p, n)
                  WHERE has_sequence_privilege($1::name, c.oid, p) ORDER BY n
                ) END AS app_sequence_privileges
         FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace ORDER BY c.relname`,
        [APP_ROLE],
      ),
      "column ACLs": await read(
        `SELECT c.relname, a.attname, a.attacl::text AS attacl
         FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
         WHERE c.relnamespace = 'public'::regnamespace AND a.attacl IS NOT NULL ORDER BY 1, 2`,
      ),
      "functions in public": await read(
        `SELECT p.oid::regprocedure::text AS fn, pg_get_userbyid(p.proowner) AS owner, p.proacl::text AS proacl,
                p.prosecdef, p.prosrc, has_function_privilege($1::name, p.oid, 'EXECUTE') AS app_may_execute
         FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace ORDER BY 1`,
        [APP_ROLE],
      ),
      "schema public": await read(
        `SELECT pg_get_userbyid(n.nspowner) AS owner, n.nspacl::text AS nspacl,
                has_schema_privilege($1::name, n.oid, 'CREATE') AS app_create,
                has_schema_privilege($1::name, n.oid, 'USAGE') AS app_usage
         FROM pg_namespace n WHERE n.nspname = 'public'`,
        [APP_ROLE],
      ),
      "pg_policies for public": await read(
        `SELECT schemaname, tablename, policyname, permissive, roles::text AS roles, cmd, qual, with_check
         FROM pg_policies WHERE schemaname = 'public' ORDER BY tablename, policyname`,
      ),
      pg_default_acl: await read(
        `SELECT pg_get_userbyid(d.defaclrole) AS role, d.defaclnamespace::regnamespace::text AS schema,
                d.defaclobjtype::text AS objtype, d.defaclacl::text AS acl
         FROM pg_default_acl d ORDER BY 1, 2, 3`,
      ),
      "the database's ACL": await read(`SELECT datacl::text AS datacl FROM pg_database WHERE datname = current_database()`),
    };
  } finally {
    await client.end();
  }
}

/** `mada_app`'s effective privileges on the three tables the command writes, from a snapshot. */
const appPrivileges = (snapshot: Snapshot) =>
  Object.fromEntries(
    TABLES.map((table) => [
      table,
      snapshot["relations in public"].find((r) => r.relname === table)?.app_table_privileges ?? "no such table",
    ]),
  );

const SELECT_ONLY = { clinics: ["SELECT"], staff: ["SELECT"], memberships: ["SELECT"] };

/* ─── Commands used by more than one test ──────────────────────────────── */

/** F1(a). Also F3's setup and first case, and F9's first run. */
const F1A = [
  "--clinic-name",
  "  عيادة الاختبار  ",
  "--owner-name",
  "  د. سارة الأحمد  ",
  "--phone",
  "+966511110001",
  "--email",
  "Owner.One@Clinic.Test",
];

/** F2's first command. Also F9's second run. */
const F2_FIRST = ["--clinic-id", "c1", "--owner-name", "مالك العيادة", "--email", "c1.owner@clinic.test"];

/** F3(b): F1(a)'s phone with a new email. Also F9's third run. */
const F3B = ["--clinic-name", "أخرى", "--owner-name", "آخر", "--phone", "+966511110001", "--email", "new.one@clinic.test"];

/** F6's command. Also F9's fourth run. */
const F6_UNKNOWN = ["--clinic-id", "zz", "--owner-name", "مالك", "--phone", "+966511110007"];

/** F7's two commands: create, and --clinic-id c1. F8 runs the same two. */
const F7_CREATE = ["--clinic-name", "عيادة", "--owner-name", "مالك", "--phone", "+966511110008"];
const F7_C1 = ["--clinic-id", "c1", "--owner-name", "مالك", "--phone", "+966511110008"];

/** F10, F11 and F14: valid arguments naming a clinic that doesn't exist, so a run that wrongly connects can only read. */
const NO_SUCH_CLINIC = ["--clinic-id", "zz-no-such-clinic", "--owner-name", "مالك", "--email", "nobody@clinic.test"];

/** F15's trigger, exactly as the spec gives it. Deferred, so it fires at COMMIT and ends the command's own session there. */
const DROP_AT_COMMIT = `CREATE FUNCTION founder_test_drop_at_commit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_terminate_backend(pg_backend_pid());
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER founder_test_drop_at_commit AFTER INSERT ON memberships
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION founder_test_drop_at_commit();`;

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("founder script: create a clinic and its owner (#44)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "F1: --clinic-name creates a clinic, its owner account and an owner membership in one run, names trimmed and email lower-cased, and prints them as one JSON line",
    () =>
      withMigratedDb("f1", async ({ db }) => {
        // Done-when 1. Three runs on one database: phone and email, phone
        // only, email only.
        // On main the first run exits 1 (Cannot find module), not 0.
        const started = new Date().toISOString();
        const env = ownerEnv(db.ownerUrl);
        const cases = [
          { tag: "F1(a)", args: F1A, clinic: "عيادة الاختبار", owner: "د. سارة الأحمد", phone: "+966511110001", email: "owner.one@clinic.test" },
          {
            tag: "F1(b)",
            args: ["--clinic-name", "عيادة ثانية", "--owner-name", "مالك ثان", "--phone", "+966511110002"],
            clinic: "عيادة ثانية",
            owner: "مالك ثان",
            phone: "+966511110002",
            email: null,
          },
          {
            tag: "F1(c)",
            args: ["--clinic-name", "عيادة ثالثة", "--owner-name", "مالك ثالث", "--email", "owner.three@clinic.test"],
            clinic: "عيادة ثالثة",
            owner: "مالك ثالث",
            phone: null,
            email: "owner.three@clinic.test",
          },
        ];

        for (const c of cases) {
          const before = await readRows(db);
          const { json, target } = await succeeds(c.tag, env, c.args);
          expect(json, `${c.tag}: the JSON on stdout`).toEqual({
            clinic: { id: expect.stringMatching(/^c[0-9a-f]{12}$/), name: c.clinic, created: true },
            owner: { id: expect.stringMatching(/^u[0-9a-f]{12}$/), name: c.owner, phone: c.phone, email: c.email },
            role: "owner",
          });

          const added = gained(c.tag, before, await readRows(db));
          const ended = new Date().toISOString();
          expect(added, `${c.tag}: the rows gained`).toEqual({
            // seat_limit: 0012_seat_limit.sql (#109, PR 109-0) adds the
            // column, 5 for a new clinic. Red on main until 109a merges, by
            // design.
            // #134 (PR 134-0): red on main until 134a merges, by design. The
            // new clinic's limit is the trial's 3 seats (c1 keeps
            // STARTING_LIMIT).
            clinics: [
              { id: json.clinic.id, name: json.clinic.name, createdAt: expect.stringMatching(ISO), seat_limit: TRIAL_SEATS },
            ],
            staff: [
              {
                id: json.owner.id,
                name: json.owner.name,
                phone: json.owner.phone,
                email: json.owner.email,
                createdAt: expect.stringMatching(ISO),
              },
            ],
            memberships: [
              // deactivated_at: 0008_manage_staff.sql (#49, PR 49-0) adds the
              // column, NULL for an active account. Red on main until 49a
              // merges, by design.
              {
                staff_id: json.owner.id,
                clinic_id: json.clinic.id,
                role: "owner",
                createdAt: expect.stringMatching(ISO),
                deactivated_at: null,
              },
            ],
          });
          for (const table of TABLES) {
            const at = String(added[table][0].createdAt);
            expect(
              started <= at && at <= ended,
              `${c.tag}: ${table}.createdAt ${at} lies between the test's start ${started} and ${ended}`,
            ).toBe(true);
          }

          if (c.tag !== "F1(a)") continue;

          // After (a): sign-in finds the account by the stored forms only.
          expect(await lookup(db, "+966511110001"), "F1(a): lookup of the phone").toEqual(lookupRow(json));
          expect(await lookup(db, "owner.one@clinic.test"), "F1(a): lookup of the stored email").toEqual(lookupRow(json));
          expect(await lookup(db, "Owner.One@Clinic.Test"), "F1(a): lookup of the email as typed").toEqual([]);

          // The account is visible from its own clinic and from no other.
          const staffSeenFrom = (clinic: string) =>
            asClinic(db, clinic, async (client) =>
              (await client.query("SELECT id FROM staff ORDER BY id")).rows.map((r) => r.id as string),
            );
          expect(
            { "the new clinic": await staffSeenFrom(json.clinic.id), c1: await staffSeenFrom("c1") },
            `F1(a): SELECT id FROM staff as ${APP_ROLE}, by clinic context`,
          ).toEqual({ "the new clinic": [json.owner.id], c1: [] });

          // The target line names the test database, the port and the admin role.
          const admin = targetOf(db.ownerUrl);
          expect(
            {
              "the test database": target.includes(db.name),
              "the port": target.includes(admin.port),
              "the admin role": target.includes(admin.role),
            },
            `F1(a): the target line: ${target}`,
          ).toEqual({ "the test database": true, "the port": true, "the admin role": true });
        }
      }),
    MIGRATED_MS,
  );

  it(
    "F2: --clinic-id c1 gives the existing clinic an owner without changing it, and a second owner is accepted",
    () =>
      withMigratedDb("f2", async ({ db }) => {
        // On main the first run exits 1, not 0.
        const env = ownerEnv(db.ownerUrl);
        const before = await readRows(db);

        const first = await succeeds("F2, first owner", env, F2_FIRST);
        expect(first.json.clinic, "F2: the JSON's clinic").toEqual({ id: "c1", name: C1_NAME, created: false });
        const after = await readRows(db);
        expect(after.clinics, "F2: the clinics rows are unchanged").toEqual(before.clinics);
        const added = gained("F2, first owner", before, after);
        expect(
          {
            clinics: added.clinics,
            staff: added.staff.map((r) => r.id),
            memberships: added.memberships.map((r) => [r.staff_id, r.clinic_id, r.role]),
          },
          "F2: one new account and one membership",
        ).toEqual({
          clinics: [],
          staff: [first.json.owner.id],
          memberships: [[first.json.owner.id, "c1", "owner"]],
        });
        expect(await lookup(db, "c1.owner@clinic.test"), "F2: lookup of the email").toEqual([
          { staff_id: first.json.owner.id, clinic_id: "c1", role: "owner" },
        ]);

        const second = await succeeds("F2, second owner", env, [
          "--clinic-id",
          "c1",
          "--owner-name",
          "شريك",
          "--phone",
          "+966511110003",
        ]);
        const owners = await db.query(`SELECT staff_id, role FROM memberships WHERE clinic_id = 'c1' ORDER BY staff_id`);
        expect(owners, "F2: c1's memberships after the second run").toEqual(
          [first.json.owner.id, second.json.owner.id].sort().map((id) => ({ staff_id: id, role: "owner" })),
        );
      }),
    MIGRATED_MS,
  );

  it(
    "F3: a phone or an email that is already stored exits 1, says which one, and leaves the rows unchanged",
    () =>
      withMigratedDb("f3", async ({ db }) => {
        // Done-when 2. On main the setup run exits 1, not 0.
        const env = ownerEnv(db.ownerUrl);
        await succeeds("F3 setup: F1(a)", env, F1A);
        const before = await readRows(db);

        const cases: { tag: string; args: string[]; last: Last }[] = [
          { tag: "F3(a): F1(a) again, identical", args: F1A, last: { is: "already stored" } },
          { tag: "F3(b): the same phone, a new email", args: F3B, last: { is: "phone already stored" } },
          {
            tag: "F3(c): a new phone, the same email in capitals",
            args: ["--clinic-name", "أخرى", "--owner-name", "آخر", "--phone", "+966511110009", "--email", "OWNER.ONE@CLINIC.TEST"],
            last: { is: "email already stored" },
          },
          {
            tag: "F3(d): --clinic-id c1 with the same phone",
            args: ["--clinic-id", "c1", "--owner-name", "آخر", "--phone", "+966511110001"],
            last: { is: "phone already stored" },
          },
          {
            tag: "F3(e): --clinic-id c1 with the same email",
            args: ["--clinic-id", "c1", "--owner-name", "آخر", "--email", "owner.one@clinic.test"],
            last: { is: "email already stored" },
          },
        ];
        for (const c of cases) {
          await fails(c.tag, env, c.args, { exit: 1, last: c.last });
          expect(await readRows(db), `${c.tag}: the rows are unchanged`).toEqual(before);
        }
      }),
    MIGRATED_MS,
  );

  it(
    "F4: when the last write fails, the clinic and the account are rolled back with it, and the same command succeeds once the block is lifted",
    () =>
      withMigratedDb("f4", async ({ db }) => {
        // Done-when 2: the three writes are one transaction. The CHECK lets
        // the clinic and the account in and refuses the membership.
        // On main the exit code is 1 as expected, but stderr is Node's
        // "Cannot find module", with no `founder: ` line and no 23514.
        const env = ownerEnv(db.ownerUrl);
        await db.query(`ALTER TABLE memberships ADD CONSTRAINT founder_test_block CHECK (false) NOT VALID`);
        const before = await readRows(db);
        const create = ["--clinic-name", "عيادة", "--owner-name", "مالك", "--phone", "+966511110004", "--email", "four@clinic.test"];

        await fails("F4, create", env, create, { exit: 1, last: { is: "sqlstate", code: "23514" } });
        expect(await readRows(db), "F4, create: the rows are unchanged").toEqual(before);

        await fails("F4, --clinic-id c1", env, ["--clinic-id", "c1", "--owner-name", "مالك", "--phone", "+966511110005"], {
          exit: 1,
          last: { is: "refused" },
        });
        expect(await readRows(db), "F4, --clinic-id c1: the rows are unchanged").toEqual(before);

        // Control: without the block the first command writes all three.
        await db.query(`ALTER TABLE memberships DROP CONSTRAINT founder_test_block`);
        await succeeds("F4 control: create with the constraint dropped", env, create);
        expect(counts(gained("F4 control", before, await readRows(db))), "F4 control: the rows gained").toEqual(ONE_OF_EACH);
      }),
    MIGRATED_MS,
  );

  it(
    "F5: of two runs started together with the same phone, exactly one exits 0 and the other exits 1 with the phone message, leaving one clinic, one account and one membership",
    () =>
      withMigratedDb("f5", async ({ db }) => {
        // On main neither run exits 0.
        const env = ownerEnv(db.ownerUrl);
        const before = await readRows(db);
        const [a, b] = await Promise.all([
          start(["--clinic-name", "سباق أ", "--owner-name", "أ", "--phone", "+966511110006", "--email", "race.a@clinic.test"], env),
          start(["--clinic-name", "سباق ب", "--owner-name", "ب", "--phone", "+966511110006", "--email", "race.b@clinic.test"], env),
        ]);
        expect(
          [a.code, b.code].sort(),
          `F5: the two exit codes, sorted\nrun A: ${shown(a)}\n\nrun B: ${shown(b)}`,
        ).toEqual([0, 1]);

        const [winner, loser] = a.code === 0 ? [a, b] : [b, a];
        const { json } = judgeSuccess("F5, the run that exited 0", winner);
        judge("F5, the run that exited 1", loser, { exit: 1, last: { is: "phone already stored" } });

        const added = gained("F5", before, await readRows(db));
        expect(
          {
            clinics: added.clinics.map((r) => r.id),
            staff: added.staff.map((r) => r.id),
            memberships: added.memberships.map((r) => [r.staff_id, r.clinic_id]),
          },
          "F5: the rows gained carry the winner's ids",
        ).toEqual({
          clinics: [json.clinic.id],
          staff: [json.owner.id],
          memberships: [[json.owner.id, json.clinic.id]],
        });
      }),
    MIGRATED_MS,
  );

  it(
    'F6: --clinic-id with an unknown id exits 1 with a "no clinic" line that quotes the id, names its target, and writes nothing',
    () =>
      withMigratedDb("f6", async ({ db }) => {
        // The run that can't write, which manual check 2 relies on to show
        // the target before the real run.
        // On main the exit code is 1 as expected, but stderr is Node's
        // "Cannot find module": no `founder: ` line, no target line.
        const before = await readRows(db);
        const target = await fails("F6", ownerEnv(db.ownerUrl), F6_UNKNOWN, { exit: 1, last: { is: "no clinic", id: "zz" } });
        expect(target.startsWith(TARGET), `F6: the refused run has its target line: ${target}`).toBe(true);
        expect(await readRows(db), "F6: the rows are unchanged").toEqual(before);
      }),
    MIGRATED_MS,
  );

  it(
    "F7: on a database that isn't migrated the command exits 1 saying so, and creates no table, runs no migration and leaves no clinic",
    () =>
      withCleanup(async (defer) => {
        // No server. On main the exit code is 1 as expected, but stderr is
        // Node's "Cannot find module", not a `founder: ` line with /migrat/i.
        const relations = (db: Db) =>
          db
            .query(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace ORDER BY 1`)
            .then((rows) => rows.map((r) => r.relname as string));
        const notMigrated: Refusal = { exit: 1, last: { is: "not migrated" } };

        // (a) Nothing applied.
        const a = await freshDb(defer);
        await fails("F7(a), create", ownerEnv(a.ownerUrl), F7_CREATE, notMigrated);
        await fails("F7(a), --clinic-id c1", ownerEnv(a.ownerUrl), F7_C1, notMigrated);
        expect(await relations(a), "F7(a): relations in public afterwards").toEqual([]);

        // (b) 0001–0003 applied as admin, the way M8 applies them: `clinics`
        // exists, `staff` doesn't.
        const b = await freshDb(defer);
        await applyAll(b.ownerUrl, ["0001_init.sql", "0002_clinics.sql", "0003_rls.sql"]);
        const before = await relations(b);
        await fails("F7(b), create", ownerEnv(b.ownerUrl), F7_CREATE, notMigrated);
        expect(
          { clinics: (await b.query(`SELECT id FROM clinics ORDER BY id`)).map((r) => r.id), relations: await relations(b) },
          "F7(b): the clinics and the relation names in public afterwards",
        ).toEqual({ clinics: ["c1"], relations: before });
      }),
    NO_SERVER_MS,
  );

  it(
    "F8: with the app role's URL as DATABASE_OWNER_URL both commands exit 1 with the permission-denied line, write nothing, and name mada_app in the target line",
    () =>
      withMigratedDb("f8", async ({ db }) => {
        // On main the exit code is 1 as expected, but stderr is Node's
        // "Cannot find module": no `founder: ` line, no target line.
        const env = ownerEnv(db.url);
        const before = await readRows(db);
        const runs: [string, string[]][] = [
          ["F8, create", F7_CREATE],
          ["F8, --clinic-id c1", F7_C1],
        ];
        for (const [label, args] of runs) {
          const target = await fails(label, env, args, { exit: 1, last: { is: "permission denied" } });
          expect(target, `${label}: the target line names the role`).toContain(APP_ROLE);
          expect(await readRows(db), `${label}: the rows are unchanged`).toEqual(before);
        }
      }),
    MIGRATED_MS,
  );

  it(
    "F9: the app role's privileges, the ACLs, the RLS flags and the policies are the same after the command as before, and mada_app still can't insert into clinics, staff or memberships",
    () =>
      withMigratedDb("f9", async ({ db }) => {
        // Done-when 3. On main the two runs that must exit 0 exit 1 (the
        // test stops at the first).
        const env = ownerEnv(db.ownerUrl);
        const first = await privilegeSnapshot(db);

        const { json } = await succeeds("F9: F1(a)", env, F1A);
        await succeeds("F9: F2's first command", env, F2_FIRST);
        await fails("F9: F3(b)", env, F3B, { exit: 1, last: { is: "phone already stored" } });
        await fails("F9: F6's command", env, F6_UNKNOWN, { exit: 1, last: { is: "no clinic", id: "zz" } });

        expect(await privilegeSnapshot(db), "F9: the snapshot after the four runs").toEqual(first);
        expect(appPrivileges(first), `F9: ${APP_ROLE}'s effective privileges in the first snapshot`).toEqual(SELECT_ONLY);

        // As mada_app with the new clinic's context: no write privilege.
        const refused = await asClinic(db, json.clinic.id, async (client) => ({
          clinics: await refusal(client, `INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, ["c9", "عيادة تاسعة", NOW]),
          staff: await refusal(client, `INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, $2, $3, $4, $5)`, [
            "u9",
            "موظف جديد",
            "+966511110099",
            null,
            NOW,
          ]),
          memberships: await refusal(
            client,
            `INSERT INTO memberships(staff_id, clinic_id, role, "createdAt") VALUES ($1, $2, $3, $4)`,
            [json.owner.id, json.clinic.id, "therapist", NOW],
          ),
        }));
        expect(refused, `F9: inserts as ${APP_ROLE} with the new clinic's context`).toEqual({
          clinics: { code: "42501", message: "permission denied for table clinics" },
          staff: { code: "42501", message: "permission denied for table staff" },
          memberships: { code: "42501", message: "permission denied for table memberships" },
        });

        // Controls: the snapshot sees each kind of change, and its undo.
        const controls = [
          { change: `GRANT INSERT ON clinics TO ${APP_ROLE}`, undo: `REVOKE INSERT ON clinics FROM ${APP_ROLE}` },
          { change: `GRANT INSERT ON staff TO PUBLIC`, undo: `REVOKE INSERT ON staff FROM PUBLIC` },
          { change: `ALTER TABLE staff NO FORCE ROW LEVEL SECURITY`, undo: `ALTER TABLE staff FORCE ROW LEVEL SECURITY` },
          { change: `CREATE POLICY f9_open ON memberships FOR SELECT USING (true)`, undo: `DROP POLICY f9_open ON memberships` },
        ];
        for (const { change, undo } of controls) {
          await db.query(change);
          expect(await privilegeSnapshot(db), `F9 control: the snapshot after ${change}`).not.toEqual(first);
          await db.query(undo);
          expect(await privilegeSnapshot(db), `F9 control: the snapshot after ${undo}`).toEqual(first);
        }
      }),
    MIGRATED_MS,
  );

  it(
    "F10: invalid arguments, names, phones and emails exit 2 with a usage line before any connection is tried, and valid ones go on to fail to connect",
    async () => {
      // No database. Nothing listens on the URL's port, so exit 2 rather
      // than 1 proves no connection was tried, and the two controls prove
      // the port really refuses.
      // On main every case exits 1 (Cannot find module), not 2.
      const port = await freePort();
      const env = { DATABASE_OWNER_URL: `postgres://founder:${SECRET}@127.0.0.1:${port}/nodb` };
      const P = ["--phone", "+966501234567"];
      const ID = ["--clinic-id", "c1"];
      const OWNER = ["--owner-name", "م"];
      const email255 = `${"a".repeat(243)}@clinic.test`;
      const email254 = `${"a".repeat(242)}@clinic.test`;
      expect([email255.length, email254.length], "fixture: the two long emails").toEqual([255, 254]);

      const cases: { label: string; args: string[]; want: Want }[] = [];
      const refused = (label: string, args: string[], first?: string) =>
        cases.push({ label, args, want: { exit: 2, first: first === undefined ? [] : [first] } });

      // Arguments.
      refused("no arguments", []);
      refused("both --clinic-name and --clinic-id", ["--clinic-name", "ع", ...ID, ...OWNER, ...P]);
      refused("neither --clinic-name nor --clinic-id", [...OWNER, ...P]);
      refused("no --owner-name", [...ID, ...P]);
      refused("neither --phone nor --email", [...ID, ...OWNER]);
      refused("an option that doesn't exist: --role therapist", [...ID, ...OWNER, ...P, "--role", "therapist"]);
      refused("a positional argument", [...ID, ...OWNER, ...P, "extra"]);
      refused("--phone twice", [...ID, ...OWNER, ...P, "--phone", "+966501234568"]);
      refused("--clinic-id ''", ["--clinic-id", "", ...OWNER, ...P]);

      // Names: empty, blank, and with a control character.
      for (const name of ["", "   ", "a\nb"]) {
        refused(`--owner-name ${JSON.stringify(name)}`, [...ID, "--owner-name", name, ...P], "--owner-name");
        refused(`--clinic-name ${JSON.stringify(name)}`, ["--clinic-name", name, ...OWNER, ...P], "--clinic-name");
      }

      // Phones: used exactly as typed, E.164 or refused.
      const phones: [string, string][] = [
        ["0501234567", "local form"],
        ["966501234567", "no plus"],
        ["00966501234567", "00 prefix"],
        ["+966 50 123 4567", "spaces"],
        ["+0501234567", "leading zero"],
        ["+9665012", "too short"],
        ["+9665012345678901", "too long"],
        ["", "empty"],
        [" +966501234567", "leading space"],
        ["+٩٦٦٥٠١٢٣٤٥٦٧", "Arabic-Indic digits"],
        ["\uFF0B966501234567", "fullwidth plus U+FF0B"],
        ["+966501234567\u200F", "trailing U+200F"],
      ];
      for (const [phone, why] of phones) {
        refused(`--phone ${JSON.stringify(phone)} (${why})`, [...ID, ...OWNER, "--phone", phone], "--phone");
      }

      // Emails: plain ASCII, one @, a dotted domain, at most 254 characters.
      const emails: [string, string][] = [
        ["xclinic.test", "no @"],
        ["x@y@clinic.test", "two @"],
        ["@clinic.test", "no local part"],
        ["x@", "no domain"],
        ["", "empty"],
        [" x@clinic.test", "leading space"],
        ["x@clinic.test ", "trailing space"],
        ["x@localhost", "no dot in the domain"],
        ["x@clinic..test", "empty domain label"],
        ["x\u200B@clinic.test", "U+200B"],
        ["x\u202E@clinic.test", "U+202E"],
        ["x\u0001@clinic.test", "U+0001"],
        ["مالك@clinic.test", "Arabic local part"],
        ["\u212A@clinic.test", "U+212A, which lower-cases to k"],
        [email255, "255 characters: only the length limit refuses it"],
      ];
      for (const [email, why] of emails) {
        const label = email === email255 ? "--email a×243@clinic.test" : `--email ${JSON.stringify(email)}`;
        refused(`${label} (${why})`, [...ID, ...OWNER, "--email", email], "--email");
      }
      refused("a valid --phone with --email xclinic.test", [...ID, ...OWNER, ...P, "--email", "xclinic.test"], "--email");

      // Controls: valid input reaches the connection attempt, which is
      // refused. The line names neither the host nor the port (amendment 5).
      const refusedConnection: Want = {
        exit: 1,
        last: { is: "could not connect", code: "ECONNREFUSED" },
        absent: ["127.0.0.1", String(port)],
      };
      cases.push({
        label: "control: --email Owner.Name+tag@Clinic.Test with a valid phone",
        args: [...ID, ...OWNER, ...P, "--email", "Owner.Name+tag@Clinic.Test"],
        want: refusedConnection,
      });
      cases.push({
        label: "control: --email a×242@clinic.test (254 characters, the longest allowed)",
        args: [...ID, ...OWNER, "--email", email254],
        want: refusedConnection,
      });
      expect(cases.length, "fixture: the number of F10 cases").toBe(45);

      const all = tally();
      for (const c of cases) all.add(c.label, await start(c.args, env), c.want);
      all.settle("F10");
    },
    NO_SERVER_MS,
  );

  it(
    "F11: with DATABASE_OWNER_URL absent or empty the command exits 2 naming the variable, and never falls back to DATABASE_URL",
    () =>
      withMigratedDb("f11", async ({ db }) => {
        // DATABASE_URL points at a database the command could write to. The
        // clinic id doesn't exist on purpose: a wrong implementation that
        // connects anywhere can only read.
        // On main both runs exit 1, not 2.
        const before = await readRows(db);
        const cases: [string, Record<string, string>][] = [
          ["F11(a): DATABASE_OWNER_URL absent", { DATABASE_URL: db.ownerUrl }],
          ["F11(b): DATABASE_OWNER_URL empty", { DATABASE_URL: db.ownerUrl, DATABASE_OWNER_URL: "" }],
        ];
        for (const [label, env] of cases) {
          await fails(label, env, NO_SUCH_CLINIC, { exit: 2, anywhere: ["DATABASE_OWNER_URL"] });
          expect(await readRows(db), `${label}: the rows are unchanged`).toEqual(before);
        }
      }),
    MIGRATED_MS,
  );

  it(
    "F12: under an owner that is BYPASSRLS but not a superuser both commands exit 0, name that role in the target line, and the lookup finds each account",
    () =>
      withCleanup(async (defer) => {
        // No server, as in M8(b): 0001–0004 applied as the new role, so this
        // database has no schema_migrations for the command to read.
        // On main the first run exits 1, not 0.
        const b = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        await applyAll(b.url, ["0001_init.sql", "0002_clinics.sql", "0003_rls.sql", "0004_staff.sql"]);
        const env = ownerEnv(b.url);

        const created = await succeeds("F12, create", env, ["--clinic-name", "عيادة", "--owner-name", "مالك", "--phone", "+966511110010"]);
        const given = await succeeds("F12, --clinic-id c1", env, [
          "--clinic-id",
          "c1",
          "--owner-name",
          "مالك",
          "--email",
          "bypass@clinic.test",
        ]);

        // The role comes from the connection, not from a fixed string.
        expect(created.target, "F12, create: the target line names the random role").toContain(b.role);
        expect(given.target, "F12, --clinic-id c1: the target line names the random role").toContain(b.role);

        expect(await lookup(b.db, "+966511110010"), "F12: lookup of the phone").toEqual(lookupRow(created.json));
        expect(await lookup(b.db, "bypass@clinic.test"), "F12: lookup of the email").toEqual([
          { staff_id: given.json.owner.id, clinic_id: "c1", role: "owner" },
        ]);
      }),
    NO_SERVER_MS,
  );

  it(
    "F13: quotes, semicolons and SQL in a name or an id are stored as text and never run",
    () =>
      withMigratedDb("f13", async ({ db }) => {
        // D17: every value is a bound parameter. The values are exact argv
        // strings. Only the stored rows and the grants show a statement
        // built by concatenation: such a draft exits 0 on (b) with the right
        // JSON, stores `x` and grants INSERT.
        // On main (a) exits 1, not 0.
        const env = ownerEnv(db.ownerUrl);
        const cases = [
          { tag: "F13(a)", clinic: `عيادة O'Neil "الفرع"; -- x`, owner: `د. سارة' "م"; -- y`, phone: "+966511110011" },
          { tag: "F13(b)", clinic: `x', 'y'); GRANT INSERT ON clinics TO mada_app; --`, owner: "مالك", phone: "+966511110012" },
          {
            tag: "F13(c)",
            clinic: "عيادة",
            owner: `x', NULL, NULL, 'y'); GRANT INSERT ON staff TO mada_app; --`,
            phone: "+966511110013",
          },
        ];
        for (const c of cases) {
          const before = await readRows(db);
          const { json } = await succeeds(c.tag, env, ["--clinic-name", c.clinic, "--owner-name", c.owner, "--phone", c.phone]);
          const added = gained(c.tag, before, await readRows(db));
          expect(
            {
              "JSON clinic.name": json.clinic.name,
              "JSON owner.name": json.owner.name,
              "stored clinics.name": added.clinics.map((r) => r.name),
              "stored staff.name": added.staff.map((r) => r.name),
              "rows gained": counts(added),
            },
            `${c.tag}: the names, as printed and as stored`,
          ).toEqual({
            "JSON clinic.name": c.clinic,
            "JSON owner.name": c.owner,
            "stored clinics.name": [c.clinic],
            "stored staff.name": [c.owner],
            "rows gained": ONE_OF_EACH,
          });
        }

        // (d) An id that a concatenated lookup would read as `… OR id='c1'`.
        const id = `zz' OR id='c1`;
        const before = await readRows(db);
        await fails("F13(d)", env, ["--clinic-id", id, "--owner-name", "دخيل", "--phone", "+966511110014"], {
          exit: 1,
          last: { is: "no clinic", id },
        });
        expect(await readRows(db), "F13(d): the rows are unchanged by this run").toEqual(before);
        expect(
          await db.query(`SELECT staff_id FROM memberships WHERE clinic_id = 'c1'`),
          "F13(d): c1's memberships",
        ).toEqual([]);

        // After all four: no GRANT hidden in a value ran.
        expect(
          appPrivileges(await privilegeSnapshot(db)),
          `F13: ${APP_ROLE}'s effective privileges after all four runs`,
        ).toEqual(SELECT_ONLY);
      }),
    MIGRATED_MS,
  );

  it(
    "F14: a DATABASE_OWNER_URL that can't be used exits 2 without a connection, one that can't connect exits 1 with only the error's code, and nothing of its value is printed",
    async () => {
      // No server, no migrated database. The arguments are valid in every
      // case, so only the URL decides the outcome. Each URL carries the
      // planted password somewhere a careless message would repeat it.
      // On main (a)–(c) exit 1, not 2; (d) and (e) exit 1 as expected, but
      // stderr is Node's "Cannot find module".
      const port = await freePort();
      const unusable: Want = { exit: 2, first: ["DATABASE_OWNER_URL"] };

      // (d) connects to the test cluster and asks for a database that
      // doesn't exist. The server's own message names that database. It is
      // never created.
      const missing = new URL(adminUrl());
      missing.pathname = `/nodb_${SECRET}`;

      const cases: { label: string; url: string; want: Want }[] = [
        {
          label: "F14(a): a port that isn't a number",
          url: `postgres://founder:${SECRET}@127.0.0.1:notaport/nodb`,
          want: unusable,
        },
        {
          label: "F14(b): an unencoded / in the password",
          url: `postgres://founder:${SECRET}/x@127.0.0.1:${port}/nodb`,
          want: unusable,
        },
        { label: "F14(c): a password pasted where the URL belongs", url: SECRET, want: unusable },
        {
          label: "F14(d): a database that doesn't exist, named after the password",
          url: missing.href,
          want: { exit: 1, last: { is: "could not connect", code: "3D000" } },
        },
        {
          label: "F14(e): the password parsed as the database name, on a port nothing listens on",
          url: `postgres://127.0.0.1:${port}/${SECRET}@127.0.0.1:${port}/nodb`,
          want: {
            exit: 1,
            last: { is: "could not connect", code: "ECONNREFUSED" },
            absent: ["127.0.0.1", String(port)],
          },
        },
      ];

      const all = tally();
      for (const c of cases) all.add(c.label, await start(NO_SUCH_CLINIC, { DATABASE_OWNER_URL: c.url }), c.want);
      all.settle("F14");
    },
    NO_SERVER_MS,
  );

  it(
    'F15: when the connection is lost during COMMIT the command exits 1 saying the outcome is not known, never "Nothing was written."',
    () =>
      withMigratedDb("f15", async ({ db }) => {
        // D16. The deferred trigger ends the command's own session at
        // COMMIT. Here the server did roll back; the command can't tell,
        // which is the point.
        // On main the exit code is 1 as expected, but stderr is Node's
        // "Cannot find module", and there is no target line.
        const env = ownerEnv(db.ownerUrl);
        await db.query(DROP_AT_COMMIT);
        const before = await readRows(db);
        const create = ["--clinic-name", "عيادة", "--owner-name", "مالك", "--phone", "+966511110015"];

        await fails("F15", env, create, { exit: 1, last: { is: "commit failed" } });
        expect(await readRows(db), "F15: the rows are unchanged").toEqual(before);

        // Control: without the trigger the same command commits.
        await db.query(`DROP TRIGGER founder_test_drop_at_commit ON memberships`);
        await succeeds("F15 control: the same command with the trigger dropped", env, create);
        expect(counts(gained("F15 control", before, await readRows(db))), "F15 control: the rows gained").toEqual(ONE_OF_EACH);
      }),
    MIGRATED_MS,
  );

  /* ─── #71: invisible format characters in a name ─────────────────────── */

  // F16–F18 of #71 (T5–T7 of the approved spec v2), written before the
  // implementation. The cases come from tests/staff-name-cases.ts, the same
  // table T1, T2, O11 and O12 use, so the founder script and the API are held
  // to one rule. Every name is compared by its code points.
  //
  // What each does on main, where storedName only trims and refuses \p{Cc}:
  //  - F16 is red: every run exits 0, but S1's JSON owner.name (and the
  //    stored names) keep U+202E.
  //  - F17 is red: a name made only of format characters passes the name
  //    rule, so the run goes on to connect and exits 1 with "could not
  //    connect" instead of 2.
  //  - F18 is green: the K rows are stored as today and the C rows are
  //    refused as today.

  /** Names compared by code points, judged together after every run. */
  function nameChecks() {
    const actual: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    return {
      note(label: string, got: unknown, want: unknown) {
        actual[label] = got;
        expected[label] = want;
      },
      settle(title: string) {
        expect(actual, title).toEqual(expected);
      },
    };
  }

  /** A string field of the JSON, as code points, or what was there instead. */
  const pointsOf = (value: unknown) => (typeof value === "string" ? points(value) : `not a string: ${JSON.stringify(value)}`);

  /**
   * `--clinic-name <typed> --owner-name <typed> --phone <phone>`, which must
   * exit 0 and print and store both names as `c.stored`.
   */
  async function storesBoth(
    db: Db,
    env: Record<string, string>,
    runs: ReturnType<typeof tally>,
    names: ReturnType<typeof nameChecks>,
    c: StoredCase,
    phone: string,
  ) {
    const label = `${c.label} (${c.why})`;
    const before = await readRows(db);
    const ran = await start(["--clinic-name", c.typed, "--owner-name", c.typed, "--phone", phone], env);
    runs.add(label, ran, { exit: 0 });
    const json = oneJsonLine(ran.stdout);
    const added = gained(label, before, await readRows(db));
    names.note(
      label,
      {
        "JSON clinic.name": pointsOf(json?.clinic?.name),
        "JSON owner.name": pointsOf(json?.owner?.name),
        "stored clinics.name": added.clinics.map((r) => pointsOf(r.name)),
        "stored staff.name": added.staff.map((r) => pointsOf(r.name)),
      },
      {
        "JSON clinic.name": points(c.stored),
        "JSON owner.name": points(c.stored),
        "stored clinics.name": [points(c.stored)],
        "stored staff.name": [points(c.stored)],
      },
    );
  }

  it(
    "F16: --clinic-name and --owner-name have every invisible format character (\\p{Cf}) removed before trimming, in the JSON and in the rows, with --clinic-name and with --clinic-id c1",
    () =>
      withMigratedDb("f16", async ({ db }) => {
        // T5 of #71: S1–S7, then S1 again with --clinic-id c1.
        // On main every run exits 0, and S1's JSON owner.name keeps U+202E.
        const env = ownerEnv(db.ownerUrl);
        const runs = tally();
        const names = nameChecks();
        for (const [i, c] of STRIPPED.entries()) await storesBoth(db, env, runs, names, c, `+96651111201${i}`);

        // S1 as the owner of the existing clinic c1.
        const S1 = STRIPPED[0];
        const label = `${S1.label} with --clinic-id c1`;
        const before = await readRows(db);
        const ran = await start(["--clinic-id", "c1", "--owner-name", S1.typed, "--phone", "+966511112017"], env);
        runs.add(label, ran, { exit: 0 });
        const json = oneJsonLine(ran.stdout);
        const after = await readRows(db);
        const added = gained(label, before, after);
        const c1Row = (rows: Rows) => rows.clinics.filter((r) => r.id === "c1");
        names.note(
          label,
          {
            "JSON owner.name": pointsOf(json?.owner?.name),
            "stored staff.name": added.staff.map((r) => pointsOf(r.name)),
            "c1's clinics row": c1Row(after),
          },
          {
            "JSON owner.name": points(S1.stored),
            "stored staff.name": [points(S1.stored)],
            "c1's clinics row": c1Row(before),
          },
        );

        runs.settle("F16");
        names.settle("F16: the names, as printed and as stored, by code points");
      }),
    MIGRATED_MS,
  );

  it(
    "F17: a --owner-name or --clinic-name made only of invisible format characters exits 2 naming the option, before any connection is tried",
    async () => {
      // T6 of #71: E1 and E2, each as --owner-name and as --clinic-name. No
      // database: nothing listens on the URL's port (F10's pattern), so exit
      // 2 with no target line proves no connection was tried.
      // On main the name passes, the run tries the connection and exits 1
      // with "could not connect", not 2.
      const port = await freePort();
      const env = { DATABASE_OWNER_URL: `postgres://founder:${SECRET}@127.0.0.1:${port}/nodb` };
      const P = ["--phone", "+966501234567"];
      const runs = tally();
      for (const c of FORMAT_ONLY) {
        runs.add(`${c.label} (${c.why}) as --owner-name`, await start(["--clinic-id", "c1", "--owner-name", c.typed, ...P], env), {
          exit: 2,
          first: ["--owner-name"],
        });
        runs.add(`${c.label} (${c.why}) as --clinic-name`, await start(["--clinic-name", c.typed, "--owner-name", "م", ...P], env), {
          exit: 2,
          first: ["--clinic-name"],
        });
      }
      runs.settle("F17");
    },
    NO_SERVER_MS,
  );

  it(
    "F18: the founder script keeps marks, tatweel and an inner NBSP, trims Cc at the ends, and still refuses a control character inside with exit 2 and no row",
    () =>
      withMigratedDb("f18", async ({ db }) => {
        // T7 of #71: K1–K3 and C1–C3, the controls. Green on main.
        const env = ownerEnv(db.ownerUrl);
        const runs = tally();
        const names = nameChecks();
        for (const [i, c] of KEPT.entries()) await storesBoth(db, env, runs, names, c, `+96651111202${i}`);

        for (const c of CONTROL) {
          const label = `${c.label} (${c.why}) as --owner-name`;
          const before = await readRows(db);
          runs.add(label, await start(["--clinic-id", "c1", "--owner-name", c.typed, "--phone", "+966511112029"], env), {
            exit: 2,
            first: ["--owner-name"],
          });
          names.note(`${label}: the rows`, await readRows(db), before);
        }

        runs.settle("F18");
        names.settle("F18: the names, as printed and as stored, by code points, and the rows after each refused run");
      }),
    MIGRATED_MS,
  );

  /* ─── #109: the seat-limit mode, replaced by #130 ───────────────────── */

  // F19–F21 of #109 tested `--clinic-id --seat-limit --by`, the founder's
  // mode that wrote `clinics.seat_limit` directly. #130 (PR 130-0) removes
  // them (E11 of its spec): from 130a that option is gone, because the seat
  // limit follows the subscription's seats and nothing else may write it. F26
  // to F29 below test its replacement, the subscription mode. What F22 to F25
  // still use from here is kept: `eventsOf`, `dbClock` and the lists of
  // migrations.

  /** Every seat-limit event, as admin, in id order. */
  const eventsOf = (db: Db) => db.query(`SELECT clinic_id, old_limit, new_limit, actor, db_role FROM seat_limit_events ORDER BY id`);

  /** The database clock, as text (compared in SQL, never as a JS Date). */
  const dbClock = async (db: Db) => (await db.query(`SELECT clock_timestamp()::text AS t`))[0].t as string;

  /** The migrations before 0012, in the runner's order. */
  const BEFORE_0012 = [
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
  ];

  /** The migrations before 0017, in the runner's order (#128). */
  const BEFORE_0017 = [
    ...BEFORE_0012,
    "0012_seat_limit.sql",
    "0013_seat_enforce.sql",
    "0014_audit_events.sql",
    "0015_audit_changes.sql",
    "0016_audit_reads.sql",
  ];

  /* ─── #128: plan versions ────────────────────────────────────────────── */

  // F22–F25 of #128 (plans with per-seat prices, created and retired by the
  // founder script), written before the implementation, in a separate
  // session, from the approved spec (v2, with the approval's nits N1–N5).
  // PR 128-0 ships them with no migration and no script change, so each is
  // red on main by design, until 128a merges. The plan modes are
  //   --plan-code … (create a version, retiring the code's active one)
  //   --retire-plan <code> --plan-version <n>
  // and print one JSON line (see PlanCreated, PlanRetired).
  //
  // What each does on main, where founder.mjs has no plan modes and there is
  // no `plans` table:
  //  - F22: the first run exits 2 ("unknown option"), not 0. Every run is
  //    judged (exit code, JSON, target line) before any read of `plans`, as
  //    F19 and F21 do, so the first red is the exit code and never 42P01.
  //  - F23: every refusal's first line is "unknown option…", which doesn't
  //    contain the expected text, and the four controls exit 2, not 1.
  //  - F24: fails with 42P01 (relation "plans" does not exist) in its own
  //    admin setup, before the founder runs.
  //  - F25: (a) and (b) exit 2 ("unknown option"), not 1. (c) is last and
  //    fails with 42P01 in its own admin setup, before the founder runs.
  //
  // F22 compares times in SQL, as F19 does. F23 follows F20's pattern: no
  // database, a URL whose port nothing listens on.

  /** U+200F (right-to-left mark), never written as a character. */
  const RLM = String.fromCodePoint(0x200f);

  /** The first stderr line of a plan-creating run, up to the price (D18). */
  const SAR_PREFIX = "founder: price per seat: ";

  /** What a create run prints (spec: Create success JSON). */
  type PlanShape = {
    code: string;
    version: number;
    nameAr: string;
    nameEn: string;
    pricePerSeatHalalas: number;
    pricePerSeatSar: string;
    minSeats: number;
    maxSeats: number;
    reportAllowancePerSeat: number | null;
    features: string[];
    active: boolean;
    public: boolean;
  };
  type PlanCreated = { plan: PlanShape; retiredVersion: number | null };
  type PlanRetired = { plan: { code: string; version: number }; active: { old: boolean; new: boolean } };

  /** Every plan version, as admin, in key order, keyed as the JSON is (without the price in SAR). */
  const plansOf = async (db: Db) =>
    (
      await db.query(
        `SELECT code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats,
                report_allowance_per_seat, features, active, public, created_at::text AS created_at
         FROM plans ORDER BY code, version`,
      )
    ).map((r) => ({
      code: r.code as string,
      version: r.version as number,
      nameAr: r.name_ar as string,
      nameEn: r.name_en as string,
      pricePerSeatHalalas: r.price_per_seat_halalas as number,
      minSeats: r.min_seats as number,
      maxSeats: r.max_seats as number,
      reportAllowancePerSeat: r.report_allowance_per_seat as number | null,
      features: r.features as string[],
      active: r.active as boolean,
      public: r.public as boolean,
      createdAt: r.created_at as string,
    }));

  /** The create JSON's `plan` without its SAR string, or a stored row without its time: the fields both hold. */
  const withoutSar = (p: Omit<PlanShape, "pricePerSeatSar">) => ({
    code: p.code,
    version: p.version,
    nameAr: p.nameAr,
    nameEn: p.nameEn,
    pricePerSeatHalalas: p.pricePerSeatHalalas,
    minSeats: p.minSeats,
    maxSeats: p.maxSeats,
    reportAllowancePerSeat: p.reportAllowancePerSeat,
    features: p.features,
    active: p.active,
    public: p.public,
  });

  /** `plan_subscriber_standin` rows, as text. */
  const standinText = async (db: Db) => (await db.query(`SELECT s::text AS r FROM plan_subscriber_standin s ORDER BY 1`)).map((r) => r.r);

  /** The stand-in for a later subscription (as in pg-plans.test.ts). */
  const STANDIN_SQL = `CREATE TABLE plan_subscriber_standin(
    clinic_id text NOT NULL REFERENCES clinics(id),
    plan_code text NOT NULL,
    plan_version integer NOT NULL,
    PRIMARY KEY (clinic_id, plan_code, plan_version),
    FOREIGN KEY (plan_code, plan_version) REFERENCES plans(code, version)
  )`;

  /** A clinic plan version written as admin, with bound parameters for what varies. */
  const seedClinicPlan = (db: Db, version: number, active: boolean) =>
    db.query(
      `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats,
                         report_allowance_per_seat, features, active, public, created_at)
       VALUES ('clinic', $1, 'عيادة', 'Clinic', 2000, 2, 50, NULL, ARRAY['impact_dashboard']::text[], $2, true, '2026-01-01T00:00:00.000Z')`,
      [version, active],
    );

  /** The create mode's arguments. */
  const planArgs = (p: {
    code: string;
    nameAr: string;
    nameEn: string;
    price: string;
    min: string;
    max: string;
    allowance: string;
    features: string;
    isPublic: string;
  }) => [
    "--plan-code",
    p.code,
    "--name-ar",
    p.nameAr,
    "--name-en",
    p.nameEn,
    "--price-halalas",
    p.price,
    "--min-seats",
    p.min,
    "--max-seats",
    p.max,
    "--report-allowance",
    p.allowance,
    "--features",
    p.features,
    "--public",
    p.isPublic,
  ];

  /** The retire mode's arguments. */
  const retireArgs = (code: string, version: string) => ["--retire-plan", code, "--plan-version", version];

  /** The first stderr line of a run. */
  const firstLine = (ran: Ran) => (ran.stderr === "" ? "" : ran.stderr.split("\n")[0]);

  /** What the first stderr line of a create run must be: the SAR line, with the price in SAR and halalas and the plan's code. */
  const sarLineOf = (ran: Ran, sar: string, halalas: string, code: string) => {
    const line = firstLine(ran);
    return {
      "starts with the SAR prefix": line.startsWith(SAR_PREFIX),
      [`has ${sar} SAR`]: line.includes(`${sar} SAR`),
      [`has ${halalas} halalas`]: line.includes(`${halalas} halalas`),
      [`has "${code}"`]: line.includes(`"${code}"`),
    };
  };
  const sarLineWanted = (sar: string, halalas: string, code: string) => ({
    "starts with the SAR prefix": true,
    [`has ${sar} SAR`]: true,
    [`has ${halalas} halalas`]: true,
    [`has "${code}"`]: true,
  });

  it(
    "F22: --plan-code creates a plan version, prints the price in SAR first and the stored version as one JSON line, retires the code's active version, and changes no other table",
    () =>
      withMigratedDb("f22", async ({ db }) => {
        // Done-when "the founder can create versions of the three tiers".
        // On main the first run exits 2 ("unknown option"), not 0.
        const env = ownerEnv(db.ownerUrl);
        const rows0 = await readRows(db);
        const events0 = await eventsOf(db);

        /**
         * One create run, judged first (exit 0, one JSON line, one target
         * line, the SAR line first); only then does anything read `plans`.
         */
        const creates = async (tag: string, args: string[], sar: string, halalas: string, code: string) => {
          const t0 = await dbClock(db);
          const ran = await start(args, env);
          const t1 = await dbClock(db);
          const { json } = judgeSuccess(tag, ran);
          expect(sarLineOf(ran, sar, halalas, code), `${tag}: the first stderr line: ${firstLine(ran)}`).toEqual(sarLineWanted(sar, halalas, code));
          return { out: json as unknown as PlanCreated, t0, t1 };
        };

        /** The stored row of `out`'s plan, which must be what `want` says and what the JSON printed. */
        const stored = async (tag: string, c: { out: PlanCreated; t0: string; t1: string }, want: PlanShape) => {
          expect(c.out, `${tag}: the JSON on stdout`).toEqual({ plan: want, retiredVersion: tag === "F22(d)" ? 1 : null });
          const row = (await plansOf(db)).find((r) => r.code === want.code && r.version === want.version);
          expect(row, `${tag}: the stored row`).toBeDefined();
          expect(row && withoutSar(row), `${tag}: the stored row, as the JSON prints it`).toEqual(withoutSar(want));
          const [within] = await db.query(`SELECT $1::timestamptz BETWEEN $2::timestamptz AND $3::timestamptz AS "in"`, [
            row?.createdAt,
            c.t0,
            c.t1,
          ]);
          expect(within.in, `${tag}: created_at ${row?.createdAt} lies in [${c.t0}, ${c.t1}]`).toBe(true);
        };

        // (a) Individual, with a format character and spaces around the names.
        const a = await creates(
          "F22(a)",
          planArgs({
            code: "individual",
            nameAr: `  ${RLM}خطة فردية  `,
            nameEn: "  Individual  ",
            price: "12345",
            min: "1",
            max: "1",
            allowance: "30",
            features: "none",
            isPublic: "yes",
          }),
          "123.45",
          "12345",
          "individual",
        );
        await stored("F22(a)", a, {
          code: "individual",
          version: 1,
          nameAr: "خطة فردية",
          nameEn: "Individual",
          pricePerSeatHalalas: 12345,
          pricePerSeatSar: "123.45",
          minSeats: 1,
          maxSeats: 1,
          reportAllowancePerSeat: 30,
          features: [],
          active: true,
          public: true,
        });

        // (b) Clinic: unlimited allowance is NULL.
        const clinicArgs = (price: string) =>
          planArgs({
            code: "clinic",
            nameAr: "خطة العيادة",
            nameEn: "Clinic",
            price,
            min: "2",
            max: "50",
            allowance: "unlimited",
            features: "impact_dashboard",
            isPublic: "yes",
          });
        const clinicShape = (version: number, price: number, sar: string): PlanShape => ({
          code: "clinic",
          version,
          nameAr: "خطة العيادة",
          nameEn: "Clinic",
          pricePerSeatHalalas: price,
          pricePerSeatSar: sar,
          minSeats: 2,
          maxSeats: 50,
          reportAllowancePerSeat: null,
          features: ["impact_dashboard"],
          active: true,
          public: true,
        });
        const b = await creates("F22(b)", clinicArgs("100"), "1.00", "100", "clinic");
        await stored("F22(b)", b, clinicShape(1, 100, "1.00"));

        // (c) Enterprise, not public.
        const c = await creates(
          "F22(c)",
          planArgs({
            code: "enterprise",
            nameAr: "خطة المؤسسات",
            nameEn: "Enterprise",
            price: "1",
            min: "1",
            max: "9999",
            allowance: "unlimited",
            features: "impact_dashboard",
            isPublic: "no",
          }),
          "0.01",
          "1",
          "enterprise",
        );
        await stored("F22(c)", c, {
          code: "enterprise",
          version: 1,
          nameAr: "خطة المؤسسات",
          nameEn: "Enterprise",
          pricePerSeatHalalas: 1,
          pricePerSeatSar: "0.01",
          minSeats: 1,
          maxSeats: 9999,
          reportAllowancePerSeat: null,
          features: ["impact_dashboard"],
          active: true,
          public: false,
        });

        // (d) Clinic again at a new price: version 2, version 1 retired and otherwise unchanged.
        const before = await plansOf(db);
        const d = await creates("F22(d)", clinicArgs("120"), "1.20", "120", "clinic");
        await stored("F22(d)", d, clinicShape(2, 120, "1.20"));
        const after = await plansOf(db);
        expect(
          after.filter((r) => !(r.code === "clinic" && r.version === 2)),
          "F22(d): every earlier row, with clinic v1 retired and nothing else changed",
        ).toEqual(before.map((r) => (r.code === "clinic" && r.version === 1 ? { ...r, active: false } : r)));
        expect(
          after.map((r) => `${r.code} v${r.version} ${r.active}`),
          "F22(d): which versions are active",
        ).toEqual(["clinic v1 false", "clinic v2 true", "enterprise v1 true", "individual v1 true"]);

        // (f) mada_app reads all four rows.
        expect(
          (await runOn(db.url, `SELECT p::text AS r FROM plans p ORDER BY code, version`)).map((r) => r.r),
          `F22(f): SELECT as ${APP_ROLE}`,
        ).toEqual((await db.query(`SELECT p::text AS r FROM plans p ORDER BY code, version`)).map((r) => r.r));

        // (g) No other table changed.
        expect(await readRows(db), "F22(g): clinics, staff and memberships").toEqual(rows0);
        expect(await eventsOf(db), "F22(g): seat_limit_events").toEqual(events0);
      }),
    MIGRATED_MS,
  );

  it(
    "F23: a plan run with a missing or foreign option, a bad code, name, price, seat count, allowance, feature list, visibility or version, a tier or dashboard rule broken, or an option given twice exits 2 naming the option before any connection is tried, and valid ones print the SAR line and fail to connect",
    async () => {
      // 72 cases, F20's pattern: nothing listens on the URL's port, so exit
      // 2 rather than 1 proves no connection was tried, and the four
      // controls prove the port really refuses. Options are checked in the
      // spec table's order, so --min-seats comes before --max-seats (N3).
      // No refusal prints the SAR line; each control that creates does,
      // first.
      // On main every refusal's first line is "unknown option…", which
      // doesn't contain the expected text, and the controls exit 2, not 1.
      const port = await freePort();
      const env = { DATABASE_OWNER_URL: `postgres://founder:${SECRET}@127.0.0.1:${port}/nodb` };

      const IND = planArgs({ code: "individual", nameAr: "ع", nameEn: "X", price: "100", min: "1", max: "1", allowance: "30", features: "none", isPublic: "yes" });
      const CLI = planArgs({ code: "clinic", nameAr: "ع", nameEn: "X", price: "100", min: "2", max: "5", allowance: "unlimited", features: "impact_dashboard", isPublic: "yes" });
      const ENT = planArgs({ code: "enterprise", nameAr: "ع", nameEn: "X", price: "100", min: "1", max: "9999", allowance: "unlimited", features: "none", isPublic: "no" });
      const RET = retireArgs("clinic", "1");

      /** `args` with `name`'s value replaced. */
      const set = (args: string[], name: string, value: string) => {
        const i = args.indexOf(name);
        if (i < 0) throw new Error(`fixture: no ${name} in ${JSON.stringify(args)}`);
        return args.map((a, j) => (j === i + 1 ? value : a));
      };
      /** `args` without `name` and its value. */
      const drop = (args: string[], name: string) => {
        const i = args.indexOf(name);
        if (i < 0) throw new Error(`fixture: no ${name} in ${JSON.stringify(args)}`);
        return args.filter((_, j) => j !== i && j !== i + 1);
      };

      const cases: { label: string; args: string[]; want: Want }[] = [];
      const refused = (label: string, args: string[], first: string) =>
        cases.push({ label, args, want: { exit: 2, first: [first], absent: [SAR_PREFIX] } });

      // Missing (11).
      for (const name of ["--plan-code", "--name-ar", "--name-en", "--price-halalas", "--min-seats", "--max-seats", "--report-allowance", "--features", "--public"]) {
        refused(`missing ${name}`, drop(CLI, name), "--plan-code");
      }
      refused("retire with only --retire-plan", ["--retire-plan", "clinic"], "--retire-plan");
      refused("retire with only --plan-version", ["--plan-version", "1"], "--retire-plan");

      // Mixed (8).
      refused("create plus --clinic-name", [...CLI, "--clinic-name", "x"], "--plan-code");
      refused("create plus --seat-limit", [...CLI, "--seat-limit", "5"], "--plan-code");
      refused("create plus --by", [...CLI, "--by", "x"], "--plan-code");
      refused("create plus --retire-plan", [...CLI, "--retire-plan", "clinic"], "--retire-plan");
      refused("create plus --plan-version", [...CLI, "--plan-version", "1"], "--retire-plan");
      refused("retire plus --plan-code", [...RET, "--plan-code", "clinic"], "--retire-plan");
      refused("retire plus --clinic-id", [...RET, "--clinic-id", "c1"], "--retire-plan");
      refused("retire plus --price-halalas", [...RET, "--price-halalas", "100"], "--retire-plan");

      // Code (4).
      for (const code of ["Clinic", "pro", ""]) refused(`--plan-code ${JSON.stringify(code)}`, set(IND, "--plan-code", code), "--plan-code");
      refused("--retire-plan x", retireArgs("x", "1"), "--retire-plan");

      // Price (12).
      for (const price of ["10.50", "1.5", "0", "+5", "05", "1e3", "٥", " 5", "1000000000", "abc", ""]) {
        refused(`--price-halalas ${JSON.stringify(price)}`, set(IND, "--price-halalas", price), "--price-halalas");
      }
      refused("--price-halalas=-1", [...drop(IND, "--price-halalas"), "--price-halalas=-1"], "--price-halalas");

      // Seats (5).
      refused("--min-seats 0", set(CLI, "--min-seats", "0"), "--min-seats");
      refused("--max-seats 0", set(CLI, "--max-seats", "0"), "--max-seats");
      refused("--max-seats 10000", set(CLI, "--max-seats", "10000"), "--max-seats");
      refused("--min-seats 10000 --max-seats 10000", set(set(CLI, "--min-seats", "10000"), "--max-seats", "10000"), "--min-seats");
      refused("--min-seats 5 --max-seats 3", set(set(CLI, "--min-seats", "5"), "--max-seats", "3"), "--max-seats");

      // Allowance (6).
      for (const allowance of ["0", "1.5", "Unlimited", "", "1000000"]) {
        refused(`--report-allowance ${JSON.stringify(allowance)}`, set(IND, "--report-allowance", allowance), "--report-allowance");
      }
      refused("--report-allowance=-1", [...drop(IND, "--report-allowance"), "--report-allowance=-1"], "--report-allowance");

      // Features (7).
      for (const features of ["Impact_dashboard", "impact_dashboard,impact_dashboard", "x", "", "impact_dashboard,"]) {
        refused(`--features ${JSON.stringify(features)}`, set(CLI, "--features", features), "--features");
      }
      refused("clinic with --features none (the dashboard is missing)", set(CLI, "--features", "none"), "--features");
      refused("individual with --features impact_dashboard (the dashboard is refused)", set(IND, "--features", "impact_dashboard"), "--features");

      // Public (3).
      for (const isPublic of ["true", "YES", ""]) refused(`--public ${JSON.stringify(isPublic)}`, set(IND, "--public", isPublic), "--public");

      // Tier (5).
      refused("individual with --max-seats 2", set(IND, "--max-seats", "2"), "--plan-code");
      refused("individual with --report-allowance unlimited", set(IND, "--report-allowance", "unlimited"), "--plan-code");
      refused("clinic with --min-seats 1", set(CLI, "--min-seats", "1"), "--plan-code");
      refused("clinic with --report-allowance 10", set(CLI, "--report-allowance", "10"), "--plan-code");
      refused("enterprise with --public yes", set(ENT, "--public", "yes"), "--plan-code");

      // Names (3).
      refused('--name-ar ""', set(IND, "--name-ar", ""), "--name-ar");
      refused("--name-ar U+200F only", set(IND, "--name-ar", RLM), "--name-ar");
      refused("--name-en with a newline", set(IND, "--name-en", "a\nb"), "--name-en");

      // Given twice (1).
      refused("--price-halalas twice", [...IND, "--price-halalas", "200"], "--price-halalas");

      // Retire version (3).
      for (const version of ["0", "1.0", "1000000000"]) refused(`--plan-version ${version}`, retireArgs("clinic", version), "--plan-version");

      // Controls (4): valid input reaches the connection attempt, which is
      // refused. The line names neither the host nor the port.
      const refusedConnection = (first?: string[], absent: string[] = []): Want => ({
        exit: 1,
        last: { is: "could not connect", code: "ECONNREFUSED" },
        absent: ["127.0.0.1", String(port), ...absent],
        ...(first === undefined ? {} : { first }),
      });
      for (const [label, args] of [
        ["individual", IND],
        ["clinic", CLI],
        ["enterprise", ENT],
      ] as const) {
        cases.push({ label: `control: the ${label} base`, args, want: refusedConnection([SAR_PREFIX, "1.00 SAR"]) });
      }
      cases.push({ label: "control: the retire base", args: RET, want: refusedConnection(undefined, [SAR_PREFIX]) });

      expect(cases.length, "fixture: the number of F23 cases").toBe(72);

      const all = tally();
      for (const c of cases) all.add(c.label, await start(c.args, env), c.want);
      all.settle("F23");
    },
    NO_SERVER_MS,
  );

  it(
    "F24: --retire-plan --plan-version sets only that version's active flag to false: an unknown version exits 1, and retiring twice, or a version that is already retired, exits 0 and changes nothing",
    () =>
      withMigratedDb("f24", async ({ db }) => {
        // On main the admin setup fails: 42P01, relation "plans" does not exist.
        // Clinic v1 (active) and v2 (retired) are written as admin, with a
        // stand-in subscriber on v1. Steps in this order; each run is
        // judged first, then the rows are read.
        await seedClinicPlan(db, 1, true);
        await seedClinicPlan(db, 2, false);
        await db.query(STANDIN_SQL);
        await db.query(`INSERT INTO plan_subscriber_standin(clinic_id, plan_code, plan_version) VALUES ('c1', 'clinic', 1)`);
        const env = ownerEnv(db.ownerUrl);
        const start0 = await plansOf(db);
        const standin0 = await standinText(db);

        // (1) A version that doesn't exist: the first step, so a run that ignores --plan-version exits 0.
        await fails("F24(1)", env, retireArgs("clinic", "9"), { exit: 1, last: { is: "no plan", code: "clinic", version: "9" } });
        expect({ plans: await plansOf(db), standin: await standinText(db) }, "F24(1): nothing was written").toEqual({
          plans: start0,
          standin: standin0,
        });

        // (2) Retire v1.
        const two = judgeSuccess("F24(2)", await start(retireArgs("clinic", "1"), env));
        expect(two.json as unknown as PlanRetired, "F24(2): the JSON on stdout").toEqual({
          plan: { code: "clinic", version: 1 },
          active: { old: true, new: false },
        });
        const retired = start0.map((r) => (r.version === 1 ? { ...r, active: false } : r));
        expect({ plans: await plansOf(db), standin: await standinText(db) }, "F24(2): only v1's active changed").toEqual({
          plans: retired,
          standin: standin0,
        });

        // (3) Retire v1 again.
        const three = judgeSuccess("F24(3)", await start(retireArgs("clinic", "1"), env));
        expect(three.json as unknown as PlanRetired, "F24(3): the JSON on stdout").toEqual({
          plan: { code: "clinic", version: 1 },
          active: { old: false, new: false },
        });
        expect({ plans: await plansOf(db), standin: await standinText(db) }, "F24(3): nothing changed").toEqual({
          plans: retired,
          standin: standin0,
        });

        // (4) Retire v2, which is already inactive.
        const four = judgeSuccess("F24(4)", await start(retireArgs("clinic", "2"), env));
        expect(four.json as unknown as PlanRetired, "F24(4): the JSON on stdout").toEqual({
          plan: { code: "clinic", version: 2 },
          active: { old: false, new: false },
        });
        expect({ plans: await plansOf(db), standin: await standinText(db) }, "F24(4): nothing changed").toEqual({
          plans: retired,
          standin: standin0,
        });
      }),
    MIGRATED_MS,
  );

  it(
    "F25: both plan modes exit 1 and write nothing for the app role's URL and on a database without 0017, saying which, and two creates started together both succeed, one after the other",
    () =>
      withMigratedDb("f25", async ({ db, defer }) => {
        // Each run is judged first (exit 1, the last line, the target line);
        // only then is SQL read. Steps in this order: (a), (b), (c).
        // On main (a) and (b) exit 2 ("unknown option"), not 1. (c) fails
        // last, with 42P01 in its admin setup, before the founder runs.
        const CLINIC_RUN = (price: string) =>
          planArgs({
            code: "clinic",
            nameAr: "خطة العيادة",
            nameEn: "Clinic",
            price,
            min: "2",
            max: "50",
            allowance: "unlimited",
            features: "impact_dashboard",
            isPublic: "yes",
          });

        // (a) The app role's URL: permission denied, naming the role.
        const before = await readRows(db);
        const createTarget = await fails("F25(a) create", ownerEnv(db.url), CLINIC_RUN("100"), { exit: 1, last: { is: "permission denied" } });
        expect(createTarget, "F25(a) create: the target line names the role").toContain(APP_ROLE);
        const retireTarget = await fails("F25(a) retire", ownerEnv(db.url), retireArgs("clinic", "1"), {
          exit: 1,
          last: { is: "permission denied" },
        });
        expect(retireTarget, "F25(a) retire: the target line names the role").toContain(APP_ROLE);
        expect(
          { rows: await readRows(db), plans: await plansOf(db) },
          "F25(a): nothing was written (the database held no plan)",
        ).toEqual({ rows: before, plans: [] });

        // (b) 0001–0016 applied as admin: no `plans`.
        const noPlans = await freshDb(defer);
        await applyAll(noPlans.ownerUrl, BEFORE_0017);
        const noPlansBefore = await readRows(noPlans);
        await fails("F25(b) create", ownerEnv(noPlans.ownerUrl), CLINIC_RUN("100"), { exit: 1, last: { is: "not migrated" } });
        await fails("F25(b) retire", ownerEnv(noPlans.ownerUrl), retireArgs("clinic", "1"), { exit: 1, last: { is: "not migrated" } });
        expect(await readRows(noPlans), "F25(b): the rows").toEqual(noPlansBefore);

        // (c) Two creates started while the admin holds ACCESS EXCLUSIVE on
        // plans: both wait on the lock, and once it is released they take
        // turns.
        await seedClinicPlan(db, 1, true);
        const holder = new pg.Client({ connectionString: db.ownerUrl });
        await holder.connect();
        let held = false;
        const env = ownerEnv(db.ownerUrl);
        let runs: Promise<Ran>[] = [];
        try {
          await holder.query("BEGIN");
          await holder.query("LOCK TABLE plans IN ACCESS EXCLUSIVE MODE");
          held = true;
          runs = [start(CLINIC_RUN("100"), env), start(CLINIC_RUN("200"), env)];

          // Wait, as admin on another connection, until both backends wait on a lock.
          const waiting = async () =>
            Number(
              (
                await db.query(
                  `SELECT count(*) AS n FROM pg_stat_activity
                   WHERE datname = $1 AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
                  [db.name],
                )
              )[0].n,
            );
          const deadline = Date.now() + 20_000;
          let seen = await waiting();
          while (seen < 2 && Date.now() < deadline) {
            await sleep(50);
            seen = await waiting();
          }
          expect(seen, "F25(c): backends waiting on a lock while the admin holds ACCESS EXCLUSIVE on plans").toBe(2);
          await holder.query("COMMIT");
          held = false;
        } finally {
          if (held) await holder.query("ROLLBACK").catch(() => {});
          await holder.end();
        }

        const ran = await Promise.all(runs);
        const outs = ran.map((r, i) => judgeSuccess(`F25(c) run ${i + 1}`, r).json as unknown as PlanCreated);
        const stored = await plansOf(db);
        expect(
          { versions: stored.map((r) => r.version), active: stored.filter((r) => r.active).length },
          "F25(c): the versions stored, and how many are active",
        ).toEqual({ versions: [1, 2, 3], active: 1 });
        expect(
          outs.map((o) => o.plan.version).sort(),
          "F25(c): the versions the two runs printed",
        ).toEqual([2, 3]);
        for (const [i, o] of outs.entries()) {
          const row = stored.find((r) => r.version === o.plan.version);
          // The JSON is the row as inserted (active); the later run retires the earlier version.
          expect(o.plan.active, `F25(c) run ${i + 1}: its JSON says active`).toBe(true);
          expect({ plan: row && withoutSar(row), retiredVersion: o.retiredVersion }, `F25(c) run ${i + 1}: its JSON and its row`).toEqual({
            plan: { ...withoutSar(o.plan), active: o.plan.version === 3 },
            retiredVersion: o.plan.version - 1,
          });
        }
      }),
    MIGRATED_MS,
  );

  /* ─── #130: the subscription mode ────────────────────────────────────── */

  // F26–F29 of #130 (the subscription sets the seat limit), written before
  // the implementation, in a separate session, from the approved spec (v3).
  // PR 130-0 ships them with no script change and no migration, so each is
  // red on main by design, until 130a merges. The mode is
  //   --clinic-id <id> --reason <text> --by <name> [--seats <n>]
  //     [--comped [--comp-end <YYYY-MM-DD>]] [--price-override-halalas <n|none>]
  // and prints one JSON line (see SubscriptionJson). F19–F21, the old
  // seat-limit mode's tests, are gone (above).
  //
  // What each does on main, where founder.mjs has no subscription mode:
  //  - F26: the first run (a) exits 2 ("unknown option"), not 0. Every run is
  //    judged (exit code, JSON, target line) before any SQL that names a
  //    column of seat_limit_events that main lacks.
  //  - F27: every refusal's first line is "unknown option…", which doesn't
  //    contain the expected text, the controls exit 2, not 1, and
  //    `--clinic-id c1 --seat-limit 5 --by x` still connects (exit 1).
  //  - F28: (a)–(f) exit 2 ("unknown option"), not 1.
  //  - F29: the run exits 2 ("unknown option"), not 1.
  //
  // F26 uses `--comp-end 2099-03-31` in every run that connects, never a
  // nearer year: the script refuses a day that has passed, and 130a can't
  // edit tests. The day is stored as the start of the next day in Riyadh,
  // 2099-03-31T21:00:00.000Z. F27 follows F20 and F23's pattern: no database,
  // a URL whose port nothing listens on, and the fixture's count asserted.
  // Times are compared in SQL; a JSON timestamp is compared as an instant,
  // within a millisecond of the row's.

  /** The first stderr line of a run with a number for the price override (D7), up to the price. */
  const OVERRIDE_PREFIX = "founder: price per seat override: ";
  /** The last comped day 2099-03-31, as D8 stores it: the start of the next day in Asia/Riyadh. */
  const COMP_END_ISO = "2099-03-31T21:00:00.000Z";
  /** U+202E (right-to-left override), never written as a character. */
  const RLO = String.fromCodePoint(0x202e);

  /** `S` of the spec: a subscription as the JSON prints it. */
  type SubJson = {
    status: string;
    planCode: string | null;
    planVersion: number | null;
    seats: number;
    pricePerSeatOverrideHalalas: number | null;
    pricePerSeatOverrideSar: string | null;
    currentPeriodStart: string;
    currentPeriodEnd: string | null;
    reason: string | null;
  };
  type SubscriptionJson = {
    clinic: { id: string; name: string; created: boolean };
    subscription: { old: SubJson; new: SubJson };
    seatLimit: { old: number; new: number };
  };

  /** A clinic's subscription, as admin, with its two times as text and as milliseconds. */
  const subOf = async (db: Db, clinic = "c1") =>
    (
      await db.query(
        `SELECT status, plan_code, plan_version, seats, price_per_seat_override_halalas AS override, reason,
                current_period_start::text AS start_text, current_period_end::text AS end_text,
                (extract(epoch FROM current_period_start) * 1000)::float8 AS start_ms,
                (extract(epoch FROM current_period_end) * 1000)::float8 AS end_ms
         FROM subscriptions WHERE clinic_id = $1`,
        [clinic],
      )
    )[0];

  /** A clinic's seat limit, as admin. */
  const limitOf = async (db: Db, clinic = "c1") =>
    (await db.query(`SELECT seat_limit FROM clinics WHERE id = $1`, [clinic]))[0]?.seat_limit as number | undefined;

  /** The admin's session_user on `db`. */
  const adminOf = async (db: Db) => (await db.query(`SELECT session_user AS r`))[0].r as string;

  /** A time the JSON prints, as "instant" when it is an ISO string within a millisecond of the row's, else as printed. */
  const instantOf = (printed: unknown, ms: unknown) => {
    if (printed === undefined) return "missing";
    if (printed === null) return null;
    if (typeof printed !== "string" || !ISO.test(printed)) return `not an ISO time: ${JSON.stringify(printed)}`;
    return typeof ms === "number" && Math.abs(Date.parse(printed) - ms) <= 1 ? "instant" : printed;
  };

  /** What the JSON's `S` should read for the row `r` (times as "instant"). */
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

  /** The JSON's `S` with its two times compared to the row `r`'s. */
  const gotSub = (s: SubJson | undefined, r: Row) => ({
    ...(s ?? {}),
    currentPeriodStart: instantOf(s?.currentPeriodStart, r.start_ms),
    currentPeriodEnd: instantOf(s?.currentPeriodEnd, r.end_ms),
  });

  /** Every table in public that a subscription run doesn't change by design, as text, by table. */
  const BY_RUN = ["subscriptions", "subscription_events", "seat_limit_events", "clinics"];

  /** Every row of every table in public, as text, by table. */
  async function everything(db: Db, except: string[] = []): Promise<Record<string, string[]>> {
    const out: Record<string, string[]> = {};
    const tables = await db.query(
      `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`,
    );
    for (const { name } of tables) {
      if (except.includes(name as string)) continue;
      out[name as string] = (await db.query(`SELECT x::text AS r FROM "${name as string}" x ORDER BY 1`)).map((r) => r.r as string);
    }
    return out;
  }

  /** What a subscription run may change, read as admin: c1's subscription and limit, the event tables' last ids, and everything else. */
  async function stateOf(db: Db) {
    return {
      sub: await subOf(db),
      limit: await limitOf(db),
      subscriptionEvent: Number((await db.query(`SELECT coalesce(max(id), 0) AS n FROM subscription_events`))[0].n),
      limitEvent: Number((await db.query(`SELECT coalesce(max(id), 0) AS n FROM seat_limit_events`))[0].n),
      untouched: {
        tables: await everything(db, BY_RUN),
        clinics: (
          await db.query(`SELECT CASE WHEN c.id = 'c1' THEN to_jsonb(c) - 'seat_limit' ELSE to_jsonb(c) END AS j FROM clinics c ORDER BY c.id`)
        ).map((r) => r.j),
        "other subscriptions": (await db.query(`SELECT s::text AS r FROM subscriptions s WHERE s.clinic_id <> 'c1' ORDER BY 1`)).map(
          (r) => r.r,
        ),
      },
    };
  }

  /**
   * One subscription-mode run that must exit 0, judged first (exit code, one
   * JSON line, one target line). Then: the JSON is D7's shape, with `old` and
   * `new` the rows read before and after; nothing but c1's subscription and
   * limit changed; and the events the run wrote are returned for the caller.
   */
  async function runsOk(label: string, db: Db, env: Record<string, string>, args: string[]) {
    const before = await stateOf(db);
    const t0 = await dbClock(db);
    const ran = await start(args, env);
    const t1 = await dbClock(db);
    const { json: printed, target } = judgeSuccess(label, ran);
    const json = printed as unknown as SubscriptionJson;
    const after = await stateOf(db);

    expect(
      {
        clinic: json.clinic,
        subscription: { old: gotSub(json.subscription?.old, before.sub), new: gotSub(json.subscription?.new, after.sub) },
        seatLimit: json.seatLimit,
      },
      `${label}: the JSON on stdout ${JSON.stringify(printed)}`,
    ).toEqual({
      clinic: { id: "c1", name: C1_NAME, created: false },
      subscription: { old: wantSub(before.sub), new: wantSub(after.sub) },
      seatLimit: { old: before.limit, new: after.limit },
    });
    expect(after.untouched, `${label}: everything but c1's subscription and limit`).toEqual(before.untouched);

    return {
      json,
      ran,
      target,
      before,
      after,
      subscriptionEvents: await db.query(`SELECT clinic_id, cause FROM subscription_events WHERE id > $1 ORDER BY id`, [before.subscriptionEvent]),
      limitEvents: await db.query(
        `SELECT clinic_id, old_limit, new_limit, actor, db_role, source, (at BETWEEN $2::timestamptz AND $3::timestamptz) AS in_window
         FROM seat_limit_events WHERE id > $1 ORDER BY id`,
        [before.limitEvent, t0, t1],
      ),
      t0,
      t1,
    };
  }

  const ONE_FOUNDER_EVENT = [{ clinic_id: "c1", cause: "founder" }];

  it(
    "F26: the subscription mode changes c1's seats, comped state, comp end and price override with a reason, prints the old and new subscription and limit as one JSON line, records one founder event, and changes nothing else; the same run again records nothing",
    () =>
      withMigratedDb("f26", async ({ db }) => {
        // Done-when 3 and 4 and the founder's overrides (D7, D8). Steps in
        // this order, on one template copy. Every run is judged first, as F22
        // does. On main (a) exits 2 ("unknown option"), not 0.
        const env = ownerEnv(db.ownerUrl);
        const admin = await adminOf(db);
        const RUN = (...rest: string[]) => ["--clinic-id", "c1", ...rest];

        // (a)
        {
          const run = await runsOk("F26(a)", db, env, RUN("--seats", "8", "--reason", "r", "--by", "b"));
          expect(
            {
              "the target line names the admin": run.target.includes(admin),
              row: { seats: run.after.sub.seats, reason: run.after.sub.reason, status: run.after.sub.status, "start kept": run.after.sub.start_text === run.before.sub.start_text },
              "seat limit": [run.before.limit, run.after.limit],
              "subscription events": run.subscriptionEvents,
              "seat events": run.limitEvents,
            },
            "F26(a): the target line, c1's subscription and limit, and the events",
          ).toEqual({
            "the target line names the admin": true,
            row: { seats: 8, reason: "r", status: "comped", "start kept": true },
            "seat limit": [STARTING_LIMIT, 8],
            "subscription events": ONE_FOUNDER_EVENT,
            "seat events": [{ clinic_id: "c1", old_limit: STARTING_LIMIT, new_limit: 8, actor: "b", db_role: admin, source: "founder", in_window: true }],
          });
        }

        // (b) A comp end: stored as the start of the next day in Riyadh; the start is kept, no seat event.
        {
          const run = await runsOk("F26(b)", db, env, RUN("--comped", "--comp-end", "2099-03-31", "--reason", "r2", "--by", "b"));
          expect(run.json.subscription?.new?.currentPeriodEnd, "F26(b): the printed comp end").toBe(COMP_END_ISO);
          expect(
            {
              "end is 2099-03-31T21:00:00Z": (
                await db.query(`SELECT current_period_end = '2099-03-31T21:00:00Z'::timestamptz AS ok FROM subscriptions WHERE clinic_id = 'c1'`)
              )[0].ok,
              "start kept": run.after.sub.start_text === run.before.sub.start_text,
              "printed start kept": run.json.subscription?.new?.currentPeriodStart === run.json.subscription?.old?.currentPeriodStart,
              status: run.after.sub.status,
              "subscription events": run.subscriptionEvents,
              "seat events": run.limitEvents,
            },
            "F26(b): the stored end, the start, and the events",
          ).toEqual({
            "end is 2099-03-31T21:00:00Z": true,
            "start kept": true,
            "printed start kept": true,
            status: "comped",
            "subscription events": ONE_FOUNDER_EVENT,
            "seat events": [],
          });
        }

        // (c) --comped alone: no end.
        {
          const run = await runsOk("F26(c)", db, env, RUN("--comped", "--reason", "r3", "--by", "b"));
          expect(
            { end: run.after.sub.end_text, "printed end": run.json.subscription?.new?.currentPeriodEnd, "subscription events": run.subscriptionEvents },
            "F26(c): the end is null",
          ).toEqual({ end: null, "printed end": null, "subscription events": ONE_FOUNDER_EVENT });
        }

        // (d) A price override: the SAR line first, before the target line.
        {
          const run = await runsOk("F26(d)", db, env, RUN("--price-override-halalas", "15000", "--reason", "r4", "--by", "b"));
          const lines = run.ran.stderr.replace(/\n$/, "").split("\n");
          expect(
            {
              "first line": lines[0],
              "target line comes after": lines.findIndex((l) => l.startsWith(TARGET)) > 0,
              "printed halalas": run.json.subscription?.new?.pricePerSeatOverrideHalalas,
              "printed SAR": run.json.subscription?.new?.pricePerSeatOverrideSar,
              stored: run.after.sub.override,
            },
            "F26(d): the first stderr line, and the override",
          ).toEqual({
            "first line": `${OVERRIDE_PREFIX}150.00 SAR per month (15000 halalas).`,
            "target line comes after": true,
            "printed halalas": 15000,
            "printed SAR": "150.00",
            stored: 15000,
          });
        }

        // (e) none clears it, and prints no SAR line.
        {
          const run = await runsOk("F26(e)", db, env, RUN("--price-override-halalas", "none", "--reason", "r5", "--by", "b"));
          expect(
            {
              stored: run.after.sub.override,
              "printed halalas": run.json.subscription?.new?.pricePerSeatOverrideHalalas,
              "the SAR line": run.ran.stderr.includes(OVERRIDE_PREFIX),
            },
            "F26(e): the override is null",
          ).toEqual({ stored: null, "printed halalas": null, "the SAR line": false });
        }

        // (f) Everything in one run: one subscription event.
        const ALL = RUN("--seats", "9", "--comped", "--comp-end", "2099-03-31", "--price-override-halalas", "15000", "--reason", "r6", "--by", "b6");
        {
          const run = await runsOk("F26(f)", db, env, ALL);
          expect(
            {
              row: { seats: run.after.sub.seats, override: run.after.sub.override, reason: run.after.sub.reason },
              end: run.json.subscription?.new?.currentPeriodEnd,
              "subscription events": run.subscriptionEvents,
              "seat events": run.limitEvents.map((e) => [e.old_limit, e.new_limit, e.actor, e.source]),
            },
            "F26(f): all three overrides in one run",
          ).toEqual({
            row: { seats: 9, override: 15000, reason: "r6" },
            end: COMP_END_ISO,
            "subscription events": ONE_FOUNDER_EVENT,
            "seat events": [[8, 9, "b6", "founder"]],
          });
        }

        // (g) The same run again: exit 0, no event of either kind, the row as it was.
        {
          const rowText = async () => (await db.query(`SELECT s::text AS r FROM subscriptions s WHERE s.clinic_id = 'c1'`))[0].r;
          const rowBefore = await rowText();
          const run = await runsOk("F26(g)", db, env, ALL);
          expect(
            {
              "subscription events": run.subscriptionEvents,
              "seat events": run.limitEvents,
              "row as text": await rowText(),
              "the JSON's old equals new": JSON.stringify(run.json.subscription?.old) === JSON.stringify(run.json.subscription?.new),
            },
            "F26(g): the same run again",
          ).toEqual({ "subscription events": [], "seat events": [], "row as text": rowBefore, "the JSON's old equals new": true });
        }

        // (h) Cancelled, then --comped: comped again, with a new start and no end.
        {
          await db.query(
            `BEGIN;
             SELECT set_config('mada.subscription_cause', 'founder', true);
             UPDATE subscriptions SET status = 'cancelled', reason = 'إلغاء' WHERE clinic_id = 'c1';
             COMMIT`,
          );
          const run = await runsOk("F26(h)", db, env, RUN("--comped", "--reason", "r7", "--by", "b"));
          expect(
            {
              status: run.after.sub.status,
              end: run.after.sub.end_text,
              "start in [t0, t1]": (
                await db.query(
                  `SELECT current_period_start BETWEEN $1::timestamptz AND $2::timestamptz AS ok FROM subscriptions WHERE clinic_id = 'c1'`,
                  [run.t0, run.t1],
                )
              )[0].ok,
              "subscription events": run.subscriptionEvents,
            },
            `F26(h): --comped after cancelled (t0 ${run.t0}, t1 ${run.t1})`,
          ).toEqual({ status: "comped", end: null, "start in [t0, t1]": true, "subscription events": ONE_FOUNDER_EVENT });
        }

        // (i) Format characters and spaces are removed from --reason and --by, which is stored only with a seat change.
        {
          const run = await runsOk(
            "F26(i)",
            db,
            env,
            RUN("--seats", "10", "--reason", ` ${RLM}سبب جديد${RLO}  `, "--by", `  ${RLM}مشرف ثان${RLO} `),
          );
          expect(
            {
              reason: points(String(run.after.sub.reason)),
              actors: run.limitEvents.map((e) => points(String(e.actor))),
            },
            "F26(i): the stored reason and actor, by code points",
          ).toEqual({ reason: points("سبب جديد"), actors: [points("مشرف ثان")] });
        }

        // (j) One seat used (the owner added now): --seats 1 refuses an add, --seats 2 lets it in.
        {
          const added = await succeeds("F26(j) add-owner", env, ["--clinic-id", "c1", "--owner-name", "م", "--email", "f26j@clinic.test"]);
          const ownerId = (added.json as unknown as Success).owner.id;
          const add = (n: number) =>
            runOn(db.url, `SELECT staff_add($1, $2, $3, $4, $5, $6) AS r`, ["c1", ownerId, `u_f26j${n}`, "معالج", `+96651126110${n}`, null]);
          await runsOk("F26(j) --seats 1", db, env, RUN("--seats", "1", "--reason", "r8", "--by", "b"));
          expect((await add(1))[0].r, "F26(j): staff_add at 1 of 1").toBe("seat_limit_reached");
          await runsOk("F26(j) --seats 2", db, env, RUN("--seats", "2", "--reason", "r9", "--by", "b"));
          expect((await add(2))[0].r, "F26(j): staff_add at 1 of 2").toBe("added");
        }
      }),
    MIGRATED_MS * 4,
  );

  it(
    "F27: a subscription run with a missing, conflicting, foreign, malformed or repeated option, the old --seat-limit, or a reason or name that is empty once cleaned exits 2 naming the option before any connection is tried, and valid ones go on to fail to connect",
    async () => {
      // No database, F20's pattern: nothing listens on the URL's port, so
      // exit 2 rather than 1 proves no connection was tried, and the five
      // controls prove the port really refuses. Every refusal case is the
      // base with exactly one thing changed, so only one class applies. No
      // refusal prints a SAR line: each asserts both the plan mode's prefix
      // and the override line's absent.
      // On main every refusal's first line is "unknown option…", which
      // doesn't contain the expected text, the controls exit 2, not 1, and
      // `--clinic-id c1 --seat-limit 5 --by x` connects (exit 1).
      const port = await freePort();
      const env = { DATABASE_OWNER_URL: `postgres://founder:${SECRET}@127.0.0.1:${port}/nodb` };
      const BASE = ["--clinic-id", "c1", "--seats", "5", "--reason", "r", "--by", "b"];
      const COMP = ["--comped", "--comp-end", "2099-03-31"];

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

      const cases: { label: string; args: string[]; want: Want }[] = [];
      const refused = (label: string, args: string[], first: string | string[]) =>
        cases.push({
          label,
          args,
          want: { exit: 2, first: Array.isArray(first) ? first : [first], absent: [SAR_PREFIX, OVERRIDE_PREFIX] },
        });

      // Missing, and no change option (4).
      for (const name of ["--clinic-id", "--reason", "--by"]) refused(`missing ${name}`, drop(BASE, name), name);
      refused("no --seats, --comped or --price-override-halalas", drop(BASE, "--seats"), "--seats");

      // --comp-end without --comped (1).
      refused("--comp-end without --comped", [...BASE, "--comp-end", "2099-03-31"], "--comp-end");

      // --seats: 0 to 9999 in ASCII digits, no sign, spaces or leading zeros (16).
      refused('--seats ""', set(BASE, "--seats", ""), "--seats");
      refused("--seats=-1", [...drop(BASE, "--seats"), "--seats=-1"], "--seats");
      refused("--seats -1", set(BASE, "--seats", "-1"), "has no value");
      const seats: [string, string][] = [
        ["+5", "a sign"],
        ["05", "a leading zero"],
        ["007", "leading zeros"],
        ["5.0", "a decimal point"],
        ["1e3", "an exponent"],
        ["10000", "over 9999"],
        ["٥", "an Arabic-Indic digit"],
        [String.fromCodePoint(0xff15), "a fullwidth digit U+FF15"],
        [" 5", "a leading space"],
        ["5 ", "a trailing space"],
        ["0x10", "hexadecimal"],
        ["abc", "letters"],
        [`5${RLM}`, "a trailing U+200F"],
      ];
      for (const [value, why] of seats) refused(`--seats ${JSON.stringify(value)} (${why})`, set(BASE, "--seats", value), "--seats");

      // --comp-end: a real calendar date, YYYY-MM-DD, from the year 2000 (9).
      const compEnds = [
        "2027-02-30",
        "0000-01-01",
        "1999-12-31",
        "2027-3-31",
        "27-03-31",
        "٢٠٢٧-٠٣-٣١",
        "2099-03-31 ",
        "2027-03-31T00:00",
        "",
      ];
      for (const value of compEnds) refused(`--comp-end ${JSON.stringify(value)}`, [...BASE, "--comped", "--comp-end", value], "--comp-end");

      // --price-override-halalas: 1 to 9 digits without a leading zero, or exactly none (8).
      const BASE_PRICE = [...BASE, "--price-override-halalas", "100"];
      for (const value of ["0", "05", "1.5", "1000000000", "NONE", ""]) {
        refused(`--price-override-halalas ${JSON.stringify(value)}`, set(BASE_PRICE, "--price-override-halalas", value), "--price-override-halalas");
      }
      refused("--price-override-halalas=-1", [...BASE, "--price-override-halalas=-1"], "--price-override-halalas");
      refused("--price-override-halalas -1", set(BASE_PRICE, "--price-override-halalas", "-1"), "has no value");

      // --reason and --by: empty once format characters are removed and it is trimmed, or a control character (8).
      for (const name of ["--reason", "--by"]) {
        for (const value of ["", "   ", "a\nb", `${RLM}${RLO}`]) refused(`${name} ${JSON.stringify(value)}`, set(BASE, name, value), name);
      }

      // Foreign options (4).
      refused("plus --clinic-name", [...BASE, "--clinic-name", "ع"], "--clinic-name");
      refused("plus --owner-name", [...BASE, "--owner-name", "م"], "--owner-name");
      refused("plus --phone", [...BASE, "--phone", "+966501234567"], "--phone");
      refused("plus --email", [...BASE, "--email", "x@clinic.test"], "--email");

      // Given twice (7).
      refused("--clinic-id twice", [...BASE, "--clinic-id", "c1"], "--clinic-id");
      refused("--seats twice", [...BASE, "--seats", "6"], "--seats");
      refused("--reason twice", [...BASE, "--reason", "s"], "--reason");
      refused("--by twice", [...BASE, "--by", "y"], "--by");
      refused("--comped twice", [...BASE, "--comped", "--comped"], "--comped");
      refused("--price-override-halalas twice", [...BASE, "--price-override-halalas", "100", "--price-override-halalas", "200"], "--price-override-halalas");
      refused("--comp-end twice", [...BASE, "--comp-end", "2099-03-31", "--comp-end", "2099-04-30"], "--comp-end");

      // --comped takes no value (1).
      refused("--comped=yes", [...BASE, "--comped=yes"], "has no value");

      // The old mode (2): D10's pointer, before the subscription checks.
      refused("--seat-limit 5 with valid subscription options", [...BASE, "--seat-limit", "5"], ["--seat-limit", "--seats"]);
      refused("--clinic-id c1 --seat-limit 5 --by x", ["--clinic-id", "c1", "--seat-limit", "5", "--by", "x"], ["--seat-limit", "--seats"]);

      // Controls (5): valid input reaches the connection attempt, which is
      // refused. The line names neither the host nor the port. A number for
      // the override prints its line first; none and the rest print none.
      const refusedConnection = (first?: string[], absent: string[] = []): Want => ({
        exit: 1,
        last: { is: "could not connect", code: "ECONNREFUSED" },
        absent: ["127.0.0.1", String(port), ...absent],
        ...(first === undefined ? {} : { first }),
      });
      cases.push({ label: "control: the base", args: BASE, want: refusedConnection(undefined, [OVERRIDE_PREFIX]) });
      cases.push({ label: "control: the base, comped with an end", args: [...BASE, ...COMP], want: refusedConnection(undefined, [OVERRIDE_PREFIX]) });
      cases.push({
        label: "control: the base without --seats, comped",
        args: [...drop(BASE, "--seats"), "--comped"],
        want: refusedConnection(undefined, [OVERRIDE_PREFIX]),
      });
      cases.push({
        label: "control: the base with an override of 15000",
        args: [...BASE, "--price-override-halalas", "15000"],
        want: refusedConnection([OVERRIDE_PREFIX, "150.00 SAR"]),
      });
      cases.push({
        label: "control: the base with the override none",
        args: [...BASE, "--price-override-halalas", "none"],
        want: refusedConnection(undefined, [OVERRIDE_PREFIX]),
      });

      expect(cases.length, "fixture: the number of F27 cases").toBe(65);

      const all = tally();
      for (const c of cases) all.add(c.label, await start(c.args, env), c.want);
      all.settle("F27");
    },
    NO_SERVER_MS,
  );

  it(
    "F28: a subscription run exits 1 and writes nothing for an unknown clinic, for the app role's URL, on a database without 0018 or without 0019, for a comp end that has passed, and for an enterprise subscription without an override, saying which",
    () =>
      withMigratedDb("f28", async ({ db, defer }) => {
        // Each run is judged first (exit 1, the last line, the target line);
        // only then is SQL read, and each case reads the rows after the run.
        // On main every case exits 2 ("unknown option"), not 1.
        const env = ownerEnv(db.ownerUrl);
        const RUN = (...rest: string[]) => ["--clinic-id", "c1", ...rest];
        const before = await everything(db);

        // (a)
        await fails("F28(a)", env, ["--clinic-id", "no-such", "--seats", "3", "--reason", "r", "--by", "b"], {
          exit: 1,
          last: { is: "no clinic", id: "no-such" },
        });
        expect(await everything(db), "F28(a): every table").toEqual(before);

        // (b)
        const target = await fails("F28(b)", ownerEnv(db.url), RUN("--seats", "3", "--reason", "r", "--by", "b"), {
          exit: 1,
          last: { is: "permission denied" },
        });
        expect(target, "F28(b): the target line names the role").toContain(APP_ROLE);
        expect(await everything(db), "F28(b): every table").toEqual(before);

        // (c) 0001–0017 applied as admin: no `subscriptions`.
        const MIGRATIONS_0017 = [...BEFORE_0017, "0017_plans.sql"];
        const noSubscriptions = await freshDb(defer);
        await applyAll(noSubscriptions.ownerUrl, MIGRATIONS_0017);
        const cBefore = await everything(noSubscriptions);
        await fails("F28(c)", ownerEnv(noSubscriptions.ownerUrl), RUN("--seats", "7", "--reason", "r", "--by", "b"), {
          exit: 1,
          last: { is: "not migrated" },
        });
        expect(await everything(noSubscriptions), "F28(c): every table").toEqual(cBefore);

        // (d) 0001–0018 applied as admin: the update would commit without moving the limit.
        const noSync = await freshDb(defer);
        await applyAll(noSync.ownerUrl, [...MIGRATIONS_0017, "0018_subscriptions.sql"]);
        const dBefore = await everything(noSync);
        const dSubscription = await subOf(noSync);
        await fails("F28(d)", ownerEnv(noSync.ownerUrl), RUN("--seats", "7", "--reason", "r", "--by", "b"), {
          exit: 1,
          last: { is: "not migrated", names: "0019" },
        });
        expect(
          { everything: await everything(noSync), subscription: await subOf(noSync), limit: await limitOf(noSync) },
          "F28(d): every table, c1's subscription and limit",
        ).toEqual({ everything: dBefore, subscription: dSubscription, limit: 5 });
        expect(dSubscription.seats, "F28(d): c1's seats before the run").toBe(5);

        // (e) A comp end that has passed; the value isn't repeated.
        await fails("F28(e)", env, RUN("--comped", "--comp-end", "2020-01-01", "--reason", "r", "--by", "b"), {
          exit: 1,
          last: { is: "last line", contains: ["--comp-end is a day that has already passed in Asia/Riyadh."] },
          absent: ["2020-01-01"],
        });
        expect(await everything(db), "F28(e): every table").toEqual(before);

        // (f) An enterprise v1 plan with c1 on it and an override: clearing the override is refused.
        await db.query(
          `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats,
                             report_allowance_per_seat, features, active, public, created_at)
           VALUES ('enterprise', 1, 'خطة', 'Plan', 5000, 1, 9999, NULL, ARRAY[]::text[], true, false, '2026-12-01T09:00:00.000Z')`,
        );
        await db.query(
          `BEGIN;
           SELECT set_config('mada.subscription_cause', 'founder', true);
           UPDATE subscriptions SET plan_code = 'enterprise', plan_version = 1, price_per_seat_override_halalas = 4000, reason = 'مؤسسة' WHERE clinic_id = 'c1';
           COMMIT`,
        );
        const fBefore = await everything(db);
        await fails("F28(f)", env, RUN("--price-override-halalas", "none", "--reason", "r", "--by", "b"), {
          exit: 1,
          last: { is: "last line", contains: ["an enterprise subscription must keep a price override."] },
        });
        expect(
          { everything: await everything(db), override: (await subOf(db)).override },
          "F28(f): every table, and the override",
        ).toEqual({ everything: fBefore, override: 4000 });
      }),
    MIGRATED_MS * 2,
  );

  it(
    "F29: when the connection is lost during COMMIT a subscription run exits 1 saying the outcome is not known, never \"Nothing was written.\"",
    () =>
      withMigratedDb("f29", async ({ db }) => {
        // F15's deferred trigger, on subscription_events: it ends the
        // command's own session at COMMIT, after the run's UPDATE wrote its
        // event. Here the server did roll back; the command can't tell.
        // On main the run exits 2 ("unknown option"), not 1.
        const env = ownerEnv(db.ownerUrl);
        await db.query(`CREATE FUNCTION founder_test_drop_at_commit_events() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_terminate_backend(pg_backend_pid());
  RETURN NULL;
END $$`);
        await db.query(`CREATE CONSTRAINT TRIGGER founder_test_drop_at_commit_events AFTER INSERT ON subscription_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION founder_test_drop_at_commit_events()`);
        const before = await everything(db);
        const args = ["--clinic-id", "c1", "--seats", "7", "--reason", "r", "--by", "b"];

        await fails("F29", env, args, { exit: 1, last: { is: "commit failed" } });
        expect(await everything(db), "F29: the rows are unchanged").toEqual(before);

        // Control: without the trigger the same command commits.
        await db.query(`DROP TRIGGER founder_test_drop_at_commit_events ON subscription_events`);
        await succeeds("F29 control: the same command with the trigger dropped", env, args);
        expect(
          { seats: (await subOf(db)).seats, limit: await limitOf(db) },
          "F29 control: c1's seats and limit after the run",
        ).toEqual({ seats: 7, limit: 7 });
      }),
    MIGRATED_MS,
  );
});
