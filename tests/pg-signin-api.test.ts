import { createHash } from "node:crypto";
import { readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import {
  SERVER_START_MS,
  createTestDb,
  listDataDir,
  makeDataDir,
  migrate,
  startServer,
  testDatabaseUrl,
  withCleanup,
  type Server,
  type TestDb,
} from "./pg/harness.mjs";

// A8–A18 of #46 (sign-in and sign-out), through `next start`, written before
// the implementation, in a separate session, from the approved spec (v2).
// PR 46-0 ships them with no migration and no app code, so every one is red
// on main by design, until 46a merges.
//
// What each does on main:
//  - A8, A9, A11–A15: the check answers 200 with no mada_session Set-Cookie,
//    so the sign-in helper fails.
//  - A10: every failure answer is as expected, then counting auth_sessions
//    fails 42P01.
//  - A16: case (a)1 answers 200, not 403.
//  - A17: the first handler doesn't answer 403, and POST /api/auth/signout is
//    missing from the list.
//  - A18: /signin answers 404.
//
// The tests import no app code: everything goes through HTTP or SQL (A17
// reads the route files as text). Each test starts one server (A9: two) on
// its own copy of a database migrated once in this file, with
// RAILWAY_ENVIRONMENT_NAME set to an empty string (which wins over any env
// file) unless the test says otherwise. Every request sets its own
// X-Real-IP.
//
// "Sign in X" is: POST /api/auth/code { identifier: X }; read the last
// `[login-code] to=<normalised X> code=<8 digits>` line of the server's log,
// polled for up to 5 seconds; POST /api/auth/code/check, which must answer
// 200; return the mada_session value from its Set-Cookie. Unless a test says
// otherwise, both requests carry `Origin: <base>`, like a browser.
//
// Time is never slept through: the database clock is the only clock, so a
// test moves rows into the past as admin ("age sessions by X", always in
// hours and minutes; "age events by 16 minutes" before a fourth code
// request for the same identifier).
//
// The database helpers follow the ones in pg-login-api.test.ts, and nothing
// is shared.

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** One server on a template copy: the first test in a run also pays for the migrating server start. */
const ONE_SERVER_MS = 2 * SERVER_START_MS + 60_000;
/** A9: two servers. */
const TWO_SERVERS_MS = 3 * SERVER_START_MS + 60_000;

const NOW = "2026-11-28T09:00:00.000Z";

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
 * server start and migrate() (GET /api/auth/session). Built once, by the first test; a
 * failed build fails every test with the same error.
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

/* ─── Fixture ──────────────────────────────────────────────────────────── */

const S1_PHONE = "+966500000001";
const S1_EMAIL = "s1@clinic.test";
const S2_PHONE = "+966500000002";
const S3_EMAIL = "s3@clinic.test";

const STAFF = [
  { id: "s1", name: "موظف أول", phone: S1_PHONE, email: S1_EMAIL },
  { id: "s2", name: "موظف ثان", phone: S2_PHONE, email: null },
  { id: "s3", name: "موظف ثالث", phone: null, email: S3_EMAIL },
];

/** s3 has no membership. */
const MEMBERSHIPS = [
  { staff_id: "s1", clinic_id: "c1", role: "owner" },
  { staff_id: "s2", clinic_id: "c2", role: "therapist" },
];

/**
 * One test's database: a template copy, and as admin (c1 exists from 0002)
 * clinic c2, the three accounts and the two memberships. These inserts
 * succeed on main. `tag` keeps the copies' names apart.
 */
async function fixtureDb(defer: Defer, tag: string): Promise<Db> {
  const db = await copyOf(await migratedTemplate(), tag);
  defer(db.drop);
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, ["c2", "عيادة الاختبار الثانية", NOW]);
  for (const s of STAFF) {
    await db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, $2, $3, $4, $5)`, [
      s.id,
      s.name,
      s.phone,
      s.email,
      NOW,
    ]);
  }
  for (const m of MEMBERSHIPS) {
    await db.query(`INSERT INTO memberships(staff_id, clinic_id, role, "createdAt") VALUES ($1, $2, $3, $4)`, [
      m.staff_id,
      m.clinic_id,
      m.role,
      NOW,
    ]);
  }
  return db;
}

/** "Age events by X": every event happened X earlier. */
const ageEvents = (db: Db, by: string) => db.query(`UPDATE login_events SET at = at - $1::interval`, [by]);

/** "Age sessions by X": every session was created, and expires, X earlier. */
const ageSessions = (db: Db, by: string) =>
  db.query(`UPDATE auth_sessions SET created_at = created_at - $1::interval, expires_at = expires_at - $1::interval`, [by]);

/** How many rows auth_sessions holds. On main this fails 42P01. */
const sessionCount = async (db: Db) => (await db.query(`SELECT count(*)::int AS n FROM auth_sessions`))[0].n;

/** One session's row by its token: whether it is revoked, and when, as text. */
async function sessionRow(db: Db, token: string) {
  const rows = await db.query(`SELECT revoked_at::text AS revoked_at FROM auth_sessions WHERE token_hash = $1`, [
    tokenHash(token),
  ]);
  if (rows.length !== 1) throw new Error(`auth_sessions has ${rows.length} rows for the token's hash, not 1`);
  return rows[0] as { revoked_at: string | null };
}

/** Every session row, as id and revocation time, to see that nothing changed. */
const sessionRows = (db: Db) => db.query(`SELECT id::text AS id, revoked_at::text AS revoked_at FROM auth_sessions ORDER BY id`);

/* ─── The server ───────────────────────────────────────────────────────── */

/**
 * `next start` on `db` as the app role, with the copy's owner URL (the
 * harness only knows the owner of databases it created itself) and the given
 * Railway environment name. Stopped, and its data directory removed, by
 * `defer`.
 */
async function startOn(db: Db, defer: Defer, environmentName = ""): Promise<Server> {
  const dataDir = makeDataDir();
  defer(() => rmSync(dataDir, { recursive: true, force: true }));
  const server = await startServer({
    dataDir,
    env: { DATABASE_URL: db.url, DATABASE_OWNER_URL: db.ownerUrl, RAILWAY_ENVIRONMENT_NAME: environmentName },
  });
  defer(server.stop);
  return server;
}

const REQUEST_ROUTE = "/api/auth/code";
const CHECK_ROUTE = "/api/auth/code/check";
const SESSION_ROUTE = "/api/auth/session";
const SIGNOUT_ROUTE = "/api/auth/signout";

const COOKIE = "mada_session";
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;
const EVIL = "https://evil.example";

type Answer = {
  status: number;
  text: string;
  json: unknown;
  contentType: string | null;
  headers: Headers;
  setCookies: string[];
};

/**
 * One request with the given headers and `redirect: "manual"`. `body`, when
 * given, is sent as it is, as application/json. Times out rather than
 * hanging.
 */
async function send(
  base: string,
  method: string,
  urlPath: string,
  { headers = {}, body }: { headers?: Record<string, string>; body?: string } = {},
): Promise<Answer> {
  const all: Record<string, string> = { ...headers };
  if (body !== undefined) all["content-type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(base + urlPath, { method, headers: all, body, redirect: "manual", signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    throw new Error(`${method} ${urlPath} got no response within 15000 ms: ${(e as Error).message}`);
  }
  const text = await res.text();
  const contentType = res.headers.get("content-type");
  let json: unknown = undefined;
  if ((contentType ?? "").includes("application/json")) {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  return { status: res.status, text, json, contentType, headers: res.headers, setCookies: res.headers.getSetCookie() };
}

/** A fresh X-Real-IP for each request: no two requests share an address unless a test says so. */
let ipCount = 0;
function nextIp(): Record<string, string> {
  ipCount++;
  return { "X-Real-IP": `10.46.${Math.floor(ipCount / 250)}.${(ipCount % 250) + 1}` };
}

const sessionCookie = (token: string) => ({ Cookie: `${COOKIE}=${token}` });

/** An answer's status and body text. A long body (on main: Next's 404 page) is cut short. */
const told = (a: Answer) => ({ status: a.status, body: a.text.length > 200 ? `${a.text.slice(0, 200)}…` : a.text });
const isJson = (a: Answer) => (a.contentType ?? "").includes("application/json");

const OK = { status: 200, body: '{"ok":true}' };
const refusal = (status: number, error: string) => ({ status, body: `{"error":"${error}"}` });
const SIGNED_OUT = refusal(401, "signed_out");
const CROSS_ORIGIN = refusal(403, "cross_origin");

/** D3: lower-case hex SHA-256 of `mada-session/v1\n<token>`. */
const tokenHash = (token: string) => createHash("sha256").update(`mada-session/v1\n${token}`, "utf8").digest("hex");

/* ─── Cookies ──────────────────────────────────────────────────────────── */

type Cookie = { name: string; value: string; attrs: Map<string, string> };

/** One Set-Cookie header: its name, value and attributes, attribute names lower-cased. */
function parseCookie(header: string): Cookie {
  const [pair, ...rest] = header.split(";");
  const eq = pair.indexOf("=");
  const attrs = new Map<string, string>();
  for (const part of rest) {
    const p = part.trim();
    if (!p) continue;
    const i = p.indexOf("=");
    if (i < 0) attrs.set(p.toLowerCase(), "");
    else attrs.set(p.slice(0, i).trim().toLowerCase(), p.slice(i + 1).trim());
  }
  return { name: (eq < 0 ? pair : pair.slice(0, eq)).trim(), value: eq < 0 ? "" : pair.slice(eq + 1).trim(), attrs };
}

/** The mada_session cookies an answer sets. */
const sessionCookies = (a: Answer) => a.setCookies.map(parseCookie).filter((c) => c.name === COOKIE);

/** Whether a cookie clears: an empty value, and Max-Age=0 or an Expires in the past. */
function clears(c: Cookie): boolean {
  const expires = c.attrs.get("expires");
  const expiresInPast = expires !== undefined && !Number.isNaN(Date.parse(expires)) && Date.parse(expires) < Date.now();
  return c.value === "" && (c.attrs.get("max-age") === "0" || expiresInPast);
}

/** Whether an answer carries exactly one mada_session cookie, and it clears. */
const clearsTheCookie = (a: Answer) => {
  const cookies = sessionCookies(a);
  return cookies.length === 1 && clears(cookies[0]);
};

/* ─── The log ──────────────────────────────────────────────────────────── */

const logLines = (server: Server) => server.log().split(/\r?\n/);
/** Any line that mentions the sender's tag, wherever it stands in the line. */
const taggedLines = (server: Server) => logLines(server).filter((line) => line.includes("[login-code]"));

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The codes in the `[login-code] to=X code=<8 digits>` lines so far, in order. */
const codeLines = (server: Server, to: string) => {
  const pattern = new RegExp(`^\\[login-code\\] to=${escapeRegExp(to)} code=(\\d{8})$`);
  return logLines(server)
    .map((line) => pattern.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => m[1]);
};

/**
 * "The code for X": from the last `[login-code] to=X code=<8 digits>` line
 * of the log, polled for up to 5 seconds. `count` is how many such lines
 * there must be by now, so a second request for X waits for its own line.
 */
async function codeFor(server: Server, to: string, count = 1): Promise<string> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const found = codeLines(server, to);
    if (found.length >= count) return found[found.length - 1];
    if (Date.now() > deadline) {
      throw new Error(
        `the log has ${found.length} line(s) "[login-code] to=${to} code=<8 digits>" after 5 s, not ${count}. ` +
          `Tagged lines: ${JSON.stringify(taggedLines(server))}`,
      );
    }
    await sleep(50);
  }
}

/** A well-formed code that is none of `issued`. */
function codeOtherThan(issued: string[]): string {
  for (let n = 0; ; n++) {
    const code = String(n).padStart(8, "0");
    if (!issued.includes(code)) return code;
  }
}

/* ─── Requests ─────────────────────────────────────────────────────────── */

/** POST /api/auth/code with `{ identifier }`. */
const requestCode = (server: Server, identifier: string, headers: Record<string, string>) =>
  send(server.base, "POST", REQUEST_ROUTE, { headers, body: JSON.stringify({ identifier }) });

/** POST /api/auth/code/check with `{ identifier, code }`. */
const checkCode = (server: Server, identifier: string, code: string, headers: Record<string, string>) =>
  send(server.base, "POST", CHECK_ROUTE, { headers, body: JSON.stringify({ identifier, code }) });

/** GET /api/auth/session with the given headers and a fresh address. */
const getSession = (server: Server, headers: Record<string, string> = {}) =>
  send(server.base, "GET", SESSION_ROUTE, { headers: { ...nextIp(), ...headers } });

/** POST /api/auth/signout with the given headers and a fresh address. */
const signOut = (server: Server, headers: Record<string, string> = {}) =>
  send(server.base, "POST", SIGNOUT_ROUTE, { headers: { ...nextIp(), ...headers } });

/** GET a page with the given headers and a fresh address. */
const getPage = (server: Server, page: string, headers: Record<string, string> = {}) =>
  send(server.base, "GET", page, { headers: { ...nextIp(), ...headers } });

/** The path a Location header resolves to, against the server's base. */
const locationPath = (server: Server, a: Answer) => {
  const location = a.headers.get("location");
  return location === null ? null : new URL(location, server.base).pathname;
};

type SignIn = { token: string; code: string; check: Answer };

/**
 * "Sign in X". `to` is X's normalised form, as the sender's log line names
 * it. `origin: false` sends no Origin header; `headers` go on both requests;
 * `checkHeaders` go on the check only (a cookie held from before).
 */
async function signIn(
  server: Server,
  typed: string,
  to: string,
  {
    origin = true,
    headers = {},
    checkHeaders = {},
  }: { origin?: boolean; headers?: Record<string, string>; checkHeaders?: Record<string, string> } = {},
): Promise<SignIn> {
  const common = { ...(origin ? { Origin: server.base } : {}), ...headers };
  const before = codeLines(server, to).length;
  const asked = await requestCode(server, typed, { ...nextIp(), ...common });
  if (asked.status !== 200) {
    throw new Error(`sign in ${typed}: POST ${REQUEST_ROUTE} answered ${JSON.stringify(told(asked))}, not 200`);
  }
  const code = await codeFor(server, to, before + 1);
  const check = await checkCode(server, typed, code, { ...nextIp(), ...common, ...checkHeaders });
  const cookies = sessionCookies(check);
  if (check.status !== 200 || cookies.length === 0) {
    throw new Error(
      `sign in ${typed}: POST ${CHECK_ROUTE} answered ${JSON.stringify(told(check))} ` +
        `with ${cookies.length} ${COOKIE} Set-Cookie header(s), not 200 with one. Set-Cookie: ${JSON.stringify(check.setCookies)}`,
    );
  }
  return { token: cookies[0].value, code, check };
}

/* ─── Steps ────────────────────────────────────────────────────────────── */

/**
 * A test's steps, in order, each with what it gave and what the spec says it
 * gives; `verify` compares them all at once, so a failure shows the whole
 * sequence.
 */
function steps() {
  const actual: Record<string, unknown> = {};
  const expected: Record<string, unknown> = {};
  let n = 0;
  return {
    note(label: string, got: unknown, want: unknown) {
      const key = `${String(++n).padStart(2, "0")}. ${label}`;
      actual[key] = got;
      expected[key] = want;
    },
    verify() {
      expect(actual).toEqual(expected);
    },
  };
}

/* ─── A17 ──────────────────────────────────────────────────────────────── */

/** Every `route.ts` under `dir`, as paths relative to the repo root with `/` separators. */
function routeFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...routeFiles(rel));
    else if (entry.isFile() && entry.name === "route.ts") out.push(rel);
  }
  return out;
}

/**
 * The state-changing handlers under app/api, read as text: `METHOD /url`,
 * sorted, with each `[param]` segment of the URL replaced by `x`.
 */
function stateChangingHandlers(): string[] {
  const METHOD = "(POST|PUT|PATCH|DELETE)";
  const found = new Set<string>();
  for (const file of routeFiles("app/api")) {
    const src = readFileSync(path.join(ROOT, file), "utf8");
    const url = file
      .slice("app".length, -"/route.ts".length)
      .split("/")
      .map((segment) => (/^\[.*\]$/.test(segment) ? "x" : segment))
      .join("/");
    const methods: string[] = [];
    for (const m of src.matchAll(new RegExp(`export\\s+(?:async\\s+)?function\\s+${METHOD}\\b`, "g"))) methods.push(m[1]);
    for (const m of src.matchAll(new RegExp(`export\\s+const\\s+${METHOD}\\b`, "g"))) methods.push(m[1]);
    for (const block of src.matchAll(/export\s*\{[^}]*\}/g)) {
      for (const m of block[0].matchAll(new RegExp(`\\bas\\s+${METHOD}\\b`, "g"))) methods.push(m[1]);
    }
    for (const method of methods) found.add(`${method} ${url}`);
  }
  return [...found].sort();
}

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** Every row of every table in public, as text. */
async function snapshotRows(db: Db): Promise<Record<string, string[]>> {
  const tables = await db.query(
    `SELECT table_name AS name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`,
  );
  const out: Record<string, string[]> = {};
  for (const { name } of tables) {
    out[name as string] = (await db.query(`SELECT t::text AS r FROM ${quoteIdent(name as string)} t ORDER BY 1`)).map(
      (r) => r.r as string,
    );
  }
  return out;
}

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("sign-in and sign-out, through next start (#46)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "A8: a correct check sets one mada_session cookie holding a 43-character token, stores only its prefixed SHA-256, the session route answers with the account's live membership, and neither the token nor its hash is logged",
    () =>
      withCleanup(async (defer) => {
        // Done-when "sign-in works end to end" and "only a hash stored"
        // (D3, D9). T2 is signed in with no Origin header at all (D8).
        // On main the check answers 200 with no mada_session Set-Cookie, so
        // the sign-in helper fails.
        const db = await fixtureDb(defer, "a8");
        const server = await startOn(db, defer);

        const one = await signIn(server, S1_PHONE, S1_PHONE);
        const s = steps();
        const afterOne = await getSession(server, sessionCookie(one.token));
        const two = await signIn(server, S1_EMAIL, S1_EMAIL, { origin: false });
        const three = await signIn(server, "+966 50 000 0002", S2_PHONE);
        const tokens = [one.token, two.token, three.token];

        for (const [label, signed] of [
          ["s1 by phone (T1)", one],
          ["s1 by email, no Origin (T2)", two],
          ["s2 typed as +966 50 000 0002 (T3)", three],
        ] as const) {
          const cookies = sessionCookies(signed.check);
          s.note(
            `check for ${label}`,
            {
              ...told(signed.check),
              [`${COOKIE} Set-Cookie headers`]: cookies.length,
              "the value matches ^[A-Za-z0-9_-]{43}$": TOKEN_FORMAT.test(cookies[0]?.value ?? ""),
            },
            { ...OK, [`${COOKIE} Set-Cookie headers`]: 1, "the value matches ^[A-Za-z0-9_-]{43}$": true },
          );
        }
        s.note("T1, T2 and T3 all differ", new Set(tokens).size, 3);

        s.note(
          "auth_sessions",
          await db.query(`SELECT token_hash, staff_id FROM auth_sessions ORDER BY id`),
          tokens.map((t, i) => ({ token_hash: tokenHash(t), staff_id: ["s1", "s1", "s2"][i] })),
        );
        const cells = await db.query(`SELECT to_jsonb(t) AS "values" FROM auth_sessions t`);
        s.note(
          "columns of any auth_sessions row that equal a token",
          cells.flatMap((r) =>
            Object.entries(r.values as Row)
              .filter(([, value]) => value !== null && tokens.includes(String(value)))
              .map(([column]) => column),
          ),
          [],
        );

        const S1_OWNER = '{"staffId":"s1","clinicId":"c1","role":"owner"}';
        s.note(`GET ${SESSION_ROUTE} with T1, right after its sign-in`, told(afterOne), { status: 200, body: S1_OWNER });
        s.note(`GET ${SESSION_ROUTE} with T1`, told(await getSession(server, sessionCookie(one.token))), {
          status: 200,
          body: S1_OWNER,
        });
        s.note(`GET ${SESSION_ROUTE} with T2`, told(await getSession(server, sessionCookie(two.token))), {
          status: 200,
          body: S1_OWNER,
        });
        s.note(`GET ${SESSION_ROUTE} with T3`, told(await getSession(server, sessionCookie(three.token))), {
          status: 200,
          body: '{"staffId":"s2","clinicId":"c2","role":"therapist"}',
        });
        s.verify();

        // Neither a token nor its hash in the log, once it is complete.
        await server.stop();
        const log = server.log();
        const lowered = log.toLowerCase();
        expect(
          {
            "tokens in the log": tokens.filter((t) => log.includes(t)).length,
            "token hashes in the log, ignoring case": tokens.filter((t) => lowered.includes(tokenHash(t).toLowerCase())).length,
          },
          `the server log:\n${log}`,
        ).toEqual({ "tokens in the log": 0, "token hashes in the log, ignoring case": 0 });
      }),
    ONE_SERVER_MS,
  );

  it(
    "A9: the session cookie is HttpOnly, SameSite=Lax, Path=/, 30 days and host-only, the clearing cookie empties and expires it, and Secure follows X-Forwarded-Proto: https or a Railway environment",
    () =>
      withCleanup(async (defer) => {
        // D4. Server A has no Railway environment; server B is staging, on
        // the same database, where Secure must hold with no proxy header.
        // On main the check answers 200 with no mada_session Set-Cookie, so
        // the sign-in helper fails.
        const db = await fixtureDb(defer, "a9");
        const HTTPS = { "X-Forwarded-Proto": "https" };

        /** A setting cookie in the spec's terms. Attribute names are compared ignoring case. */
        const setting = (a: Answer) => {
          const cookies = sessionCookies(a);
          const c = cookies[0];
          return {
            [`${COOKIE} Set-Cookie headers`]: cookies.length,
            "the value matches ^[A-Za-z0-9_-]{43}$": TOKEN_FORMAT.test(c?.value ?? ""),
            HttpOnly: c?.attrs.has("httponly") ?? false,
            // SameSite's value is case-insensitive (RFC 6265bis).
            SameSite: c?.attrs.get("samesite")?.toLowerCase() ?? null,
            Path: c?.attrs.get("path") ?? null,
            "Max-Age": c?.attrs.get("max-age") ?? null,
            Domain: c?.attrs.has("domain") ?? false,
            Secure: c?.attrs.has("secure") ?? false,
          };
        };
        const settingWant = (secure: boolean) => ({
          [`${COOKIE} Set-Cookie headers`]: 1,
          "the value matches ^[A-Za-z0-9_-]{43}$": true,
          HttpOnly: true,
          SameSite: "lax",
          Path: "/",
          "Max-Age": "2592000",
          Domain: false,
          Secure: secure,
        });
        /** A clearing cookie in the spec's terms. */
        const clearing = (a: Answer) => {
          const cookies = sessionCookies(a);
          const c = cookies[0];
          return {
            status: a.status,
            [`${COOKIE} Set-Cookie headers`]: cookies.length,
            "empty value, and Max-Age=0 or an Expires in the past": c !== undefined && clears(c),
            HttpOnly: c?.attrs.has("httponly") ?? false,
            SameSite: c?.attrs.get("samesite")?.toLowerCase() ?? null,
            Path: c?.attrs.get("path") ?? null,
            Secure: c?.attrs.has("secure") ?? false,
          };
        };
        const clearingWant = (secure: boolean) => ({
          status: 200,
          [`${COOKIE} Set-Cookie headers`]: 1,
          "empty value, and Max-Age=0 or an Expires in the past": true,
          HttpOnly: true,
          SameSite: "lax",
          Path: "/",
          Secure: secure,
        });

        const s = steps();
        // Server A: RAILWAY_ENVIRONMENT_NAME "".
        const a = await startOn(db, defer, "");
        const plain = await signIn(a, S1_PHONE, S1_PHONE);
        const https = await signIn(a, S1_EMAIL, S1_EMAIL, { headers: HTTPS });
        s.note("A: setting cookie, no X-Forwarded-Proto", setting(plain.check), settingWant(false));
        s.note("A: setting cookie, X-Forwarded-Proto: https", setting(https.check), settingWant(true));
        s.note(
          "A: clearing cookie, no X-Forwarded-Proto",
          clearing(await signOut(a, { Origin: a.base, ...sessionCookie(plain.token) })),
          clearingWant(false),
        );
        s.note(
          "A: clearing cookie, X-Forwarded-Proto: https",
          clearing(await signOut(a, { Origin: a.base, ...sessionCookie(https.token), ...HTTPS })),
          clearingWant(true),
        );
        await a.stop();

        // Server B: RAILWAY_ENVIRONMENT_NAME "staging", the same database.
        const b = await startOn(db, defer, "staging");
        const onB = await signIn(b, S2_PHONE, S2_PHONE);
        s.note("B (staging): setting cookie, no X-Forwarded-Proto", setting(onB.check), settingWant(true));
        s.note(
          "B (staging): clearing cookie, no X-Forwarded-Proto",
          clearing(await signOut(b, { Origin: b.base, ...sessionCookie(onB.token) })),
          clearingWant(true),
        );
        s.verify();
      }),
    TWO_SERVERS_MS,
  );

  it(
    "A10: no failed check sets a cookie or creates a session: invalid JSON, a malformed code, an unknown account, five wrong codes and the blocked correct code; the control signs in",
    () =>
      withCleanup(async (defer) => {
        // Done-when "sign-in works end to end", its negative proof: only the
        // ok branch sets a cookie (D9).
        // On main every failure answer is as expected, then counting
        // auth_sessions fails 42P01.
        const db = await fixtureDb(defer, "a10");
        const server = await startOn(db, defer);
        const withOrigin = () => ({ ...nextIp(), Origin: server.base });

        expect(told(await requestCode(server, S1_PHONE, withOrigin())), `POST ${REQUEST_ROUTE} for ${S1_PHONE}`).toEqual(OK);
        const C = await codeFor(server, S1_PHONE);
        const wrong = codeOtherThan([C]);

        const s = steps();
        const failed = (label: string, a: Answer, want: { status: number; body: string }) =>
          s.note(label, { ...told(a), "Set-Cookie headers": a.setCookies.length }, { ...want, "Set-Cookie headers": 0 });

        failed(
          "check with body x",
          await send(server.base, "POST", CHECK_ROUTE, { headers: withOrigin(), body: "x" }),
          refusal(400, "invalid_json"),
        );
        failed('check with code "123"', await checkCode(server, S1_PHONE, "123", withOrigin()), refusal(400, "invalid_code_format"));
        failed(
          "check for nobody@clinic.test with 8 digits",
          await checkCode(server, "nobody@clinic.test", "12345678", withOrigin()),
          refusal(401, "invalid_code"),
        );
        for (let n = 1; n <= 5; n++) {
          failed(`wrong code ${n} of 5`, await checkCode(server, S1_PHONE, wrong, withOrigin()), refusal(401, "invalid_code"));
        }
        failed("check C, blocked", await checkCode(server, S1_PHONE, C, withOrigin()), refusal(429, "too_many_attempts"));
        s.verify();

        expect(await sessionCount(db), "auth_sessions rows after the failures").toBe(0);

        // Control: the same server does set a cookie and create a session.
        await ageEvents(db, "16 minutes");
        const control = await signIn(server, S2_PHONE, S2_PHONE);
        expect(
          {
            ...told(control.check),
            [`${COOKIE} Set-Cookie headers`]: sessionCookies(control.check).length,
            "auth_sessions rows": await sessionCount(db),
          },
          "control: sign in s2",
        ).toEqual({ ...OK, [`${COOKIE} Set-Cookie headers`]: 1, "auth_sessions rows": 1 });
      }),
    ONE_SERVER_MS,
  );

  it(
    "A11: the session route answers 401 signed_out, no-store, to a missing, empty, short, tampered, extended, hash-valued or misnamed cookie, and 200, no-store, to the real one",
    () =>
      withCleanup(async (defer) => {
        // D3: only the exact token finds the session; the answer is never
        // cached (D9).
        // On main the check answers 200 with no mada_session Set-Cookie, so
        // the sign-in helper fails.
        const db = await fixtureDb(defer, "a11");
        const server = await startOn(db, defer);
        const { token: T } = await signIn(server, S1_PHONE, S1_PHONE);

        // The last character moved four places along the base64url
        // alphabet: still a valid token, and a different one.
        const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        const last = ALPHABET.indexOf(T[T.length - 1]);
        const tampered = T.slice(0, -1) + ALPHABET[(last + 4) % 64];

        const noStore = (a: Answer) => (a.headers.get("cache-control") ?? "").includes("no-store");
        const s = steps();
        const cases: { label: string; headers: Record<string, string> }[] = [
          { label: "no cookie", headers: {} },
          { label: `${COOKIE}=`, headers: { Cookie: `${COOKIE}=` } },
          { label: `${COOKIE}=abc`, headers: { Cookie: `${COOKIE}=abc` } },
          { label: "T with its last character swapped", headers: sessionCookie(tampered) },
          { label: "T plus one character", headers: sessionCookie(`${T}A`) },
          { label: "tokenHash(T)", headers: sessionCookie(tokenHash(T)) },
          { label: `${COOKIE}x=T`, headers: { Cookie: `${COOKIE}x=${T}` } },
          { label: "other=T", headers: { Cookie: `other=${T}` } },
        ];
        for (const c of cases) {
          const a = await getSession(server, c.headers);
          s.note(
            `GET ${SESSION_ROUTE}, ${c.label}`,
            { ...told(a), JSON: isJson(a), "Cache-Control contains no-store": noStore(a) },
            { ...SIGNED_OUT, JSON: true, "Cache-Control contains no-store": true },
          );
        }
        const real = await getSession(server, sessionCookie(T));
        s.note(
          `GET ${SESSION_ROUTE} with T`,
          { status: real.status, "Cache-Control contains no-store": noStore(real) },
          { status: 200, "Cache-Control contains no-store": true },
        );
        s.note("auth_sessions", await db.query(`SELECT revoked_at FROM auth_sessions`), [{ revoked_at: null }]);
        s.verify();
      }),
    ONE_SERVER_MS,
  );

  it(
    "A12: sign-out revokes that session only, clears the cookie, and answers 200 when repeated, with no cookie and with a tampered one",
    () =>
      withCleanup(async (defer) => {
        // Done-when "sign-out takes effect on the next request" (D6, D9).
        // On main the check answers 200 with no mada_session Set-Cookie, so
        // the sign-in helper fails.
        const db = await fixtureDb(defer, "a12");
        const server = await startOn(db, defer);
        const { token: T1 } = await signIn(server, S1_PHONE, S1_PHONE);
        const { token: T2 } = await signIn(server, S1_EMAIL, S1_EMAIL);
        const origin = { Origin: server.base };

        const s = steps();
        const first = await signOut(server, { ...origin, ...sessionCookie(T1) });
        s.note("sign out with T1", { ...told(first), "clears the cookie": clearsTheCookie(first) }, { ...OK, "clears the cookie": true });
        const t1RevokedAt = (await sessionRow(db, T1)).revoked_at;
        s.note("T1's revoked_at is set", t1RevokedAt !== null, true);
        s.note(`GET ${SESSION_ROUTE} with T1, replayed`, told(await getSession(server, sessionCookie(T1))), SIGNED_OUT);
        s.note(`GET ${SESSION_ROUTE} with T2`, (await getSession(server, sessionCookie(T2))).status, 200);

        s.note("sign out with T1 again", told(await signOut(server, { ...origin, ...sessionCookie(T1) })), OK);
        s.note("T1's revoked_at after the second sign-out", (await sessionRow(db, T1)).revoked_at, t1RevokedAt);

        const none = await signOut(server, origin);
        s.note("sign out with no cookie", { ...told(none), "clears the cookie": clearsTheCookie(none) }, { ...OK, "clears the cookie": true });

        const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        const tamperedT2 = T2.slice(0, -1) + ALPHABET[(ALPHABET.indexOf(T2[T2.length - 1]) + 4) % 64];
        const rowsBefore = await sessionRows(db);
        s.note("sign out with a tampered T2", (await signOut(server, { ...origin, ...sessionCookie(tamperedT2) })).status, 200);
        s.note("auth_sessions after the tampered sign-out", await sessionRows(db), rowsBefore);
        s.note("T2's revoked_at", (await sessionRow(db, T2)).revoked_at, null);
        s.verify();
      }),
    ONE_SERVER_MS,
  );

  it(
    "A13: a revocation by the database owner, a role change and a removed membership take effect on the very next request, and /signin trusts none of them",
    () =>
      withCleanup(async (defer) => {
        // D7: every request looks the session up live; nothing is cached.
        // No sleep anywhere.
        // On main the check answers 200 with no mada_session Set-Cookie, so
        // the sign-in helper fails.
        const db = await fixtureDb(defer, "a13");
        const server = await startOn(db, defer);
        const { token: T } = await signIn(server, S1_PHONE, S1_PHONE);

        const s = steps();
        s.note(`GET ${SESSION_ROUTE} with T`, (await getSession(server, sessionCookie(T))).status, 200);
        await db.query(`UPDATE auth_sessions SET revoked_at = now()`);
        s.note(`GET ${SESSION_ROUTE} with T, right after the owner revokes it`, told(await getSession(server, sessionCookie(T))), SIGNED_OUT);

        const { token: T2 } = await signIn(server, S1_EMAIL, S1_EMAIL);
        await db.query(`UPDATE memberships SET role = 'therapist' WHERE staff_id = 's1'`);
        s.note(`GET ${SESSION_ROUTE} with T2, after s1's role becomes therapist`, told(await getSession(server, sessionCookie(T2))), {
          status: 200,
          body: '{"staffId":"s1","clinicId":"c1","role":"therapist"}',
        });
        await db.query(`DELETE FROM memberships WHERE staff_id = 's1'`);
        s.note(`GET ${SESSION_ROUTE} with T2, after s1's membership is deleted`, told(await getSession(server, sessionCookie(T2))), SIGNED_OUT);
        const page = await getPage(server, "/signin", sessionCookie(T2));
        s.note("GET /signin with T2", { status: page.status, Location: page.headers.get("location") }, { status: 200, Location: null });
        s.verify();
      }),
    ONE_SERVER_MS,
  );

  it(
    "A14: a session is accepted, and /signin redirects, at 719 hours 59 minutes; 1 minute 1 second later the session is refused and /signin is shown",
    () =>
      withCleanup(async (defer) => {
        // Done-when "expired sessions are rejected" over HTTP (D5), pinned
        // from both sides.
        // On main the check answers 200 with no mada_session Set-Cookie, so
        // the sign-in helper fails.
        const db = await fixtureDb(defer, "a14");
        const server = await startOn(db, defer);
        const { token: T } = await signIn(server, S1_PHONE, S1_PHONE);
        const s = steps();

        await ageSessions(db, "719 hours 59 minutes");
        s.note(`GET ${SESSION_ROUTE}, aged 719 hours 59 minutes`, (await getSession(server, sessionCookie(T))).status, 200);
        const early = await getPage(server, "/signin", sessionCookie(T));
        s.note(
          "GET /signin, aged 719 hours 59 minutes",
          { status: early.status, "Location path": locationPath(server, early) },
          { status: 307, "Location path": "/dashboard" },
        );

        await ageSessions(db, "1 minute 1 second");
        s.note(`GET ${SESSION_ROUTE}, aged 1 minute 1 second more`, told(await getSession(server, sessionCookie(T))), SIGNED_OUT);
        const late = await getPage(server, "/signin", sessionCookie(T));
        s.note(
          "GET /signin, aged 1 minute 1 second more",
          { status: late.status, Location: late.headers.get("location") },
          { status: 200, Location: null },
        );
        s.verify();
      }),
    ONE_SERVER_MS,
  );

  it(
    "A15: signing in again while holding a cookie revokes the old session, and a failed check revokes nothing",
    () =>
      withCleanup(async (defer) => {
        // D6 (c): user switching on a shared device.
        // On main the check answers 200 with no mada_session Set-Cookie, so
        // the sign-in helper fails.
        const db = await fixtureDb(defer, "a15");
        const server = await startOn(db, defer);
        const revoked = async (token: string) => (await sessionRow(db, token)).revoked_at !== null;

        const s = steps();
        const { token: T1 } = await signIn(server, S1_PHONE, S1_PHONE);
        const { token: T2 } = await signIn(server, S1_EMAIL, S1_EMAIL, { checkHeaders: sessionCookie(T1) });
        s.note("after T2's sign-in, sent with T1: T1 and T2 revoked", [await revoked(T1), await revoked(T2)], [true, false]);
        const { token: T3, code: C3 } = await signIn(server, S2_PHONE, S2_PHONE, { checkHeaders: sessionCookie(T2) });
        s.note("after T3's sign-in, sent with T2: T2 and T3 revoked", [await revoked(T2), await revoked(T3)], [true, false]);

        s.note(
          "a wrong-code check sent with T3",
          told(await checkCode(server, S2_PHONE, codeOtherThan([C3]), { ...nextIp(), Origin: server.base, ...sessionCookie(T3) })),
          refusal(401, "invalid_code"),
        );
        s.note("T3 revoked after the failed check", await revoked(T3), false);

        s.note(`GET ${SESSION_ROUTE} with T1`, told(await getSession(server, sessionCookie(T1))), SIGNED_OUT);
        s.note(`GET ${SESSION_ROUTE} with T2`, told(await getSession(server, sessionCookie(T2))), SIGNED_OUT);
        s.note(`GET ${SESSION_ROUTE} with T3`, (await getSession(server, sessionCookie(T3))).status, 200);
        s.verify();
      }),
    ONE_SERVER_MS,
  );

  it(
    "A16: a state-changing /api request whose Origin is foreign, null or malformed, or whose Sec-Fetch-Site is cross-site or same-site, is 403 cross_origin with no effect; same-origin and header-less requests pass, and GET is never blocked",
    () =>
      withCleanup(async (defer) => {
        // Done-when "state-changing requests from other origins are
        // rejected" (D8).
        // On main case (a)1 answers 200, not 403.
        const db = await fixtureDb(defer, "a16");
        const server = await startOn(db, defer);
        const P = Number(new URL(server.base).port);
        const here = `http://localhost:${P}`;

        // (a) Rejected: one unknown email and one address per case.
        const rejected: { label: string; headers: Record<string, string> }[] = [
          { label: `Origin: ${EVIL}`, headers: { Origin: EVIL } },
          { label: "Origin: null", headers: { Origin: "null" } },
          { label: `Origin: http://localhost:${P + 1}`, headers: { Origin: `http://localhost:${P + 1}` } },
          { label: `Origin: http://127.0.0.1:${P}`, headers: { Origin: `http://127.0.0.1:${P}` } },
          { label: `Origin: http://sub.localhost:${P}`, headers: { Origin: `http://sub.localhost:${P}` } },
          { label: `Origin: http://localhost:${P}.evil.example`, headers: { Origin: `http://localhost:${P}.evil.example` } },
          { label: "Origin: not a url", headers: { Origin: "not a url" } },
          { label: "no Origin, Sec-Fetch-Site: cross-site", headers: { "Sec-Fetch-Site": "cross-site" } },
          { label: "no Origin, Sec-Fetch-Site: same-site", headers: { "Sec-Fetch-Site": "same-site" } },
          {
            label: `Origin: ${here}, Sec-Fetch-Site: cross-site`,
            headers: { Origin: here, "Sec-Fetch-Site": "cross-site" },
          },
        ];
        const rejectedIps = rejected.map((_, i) => `203.0.113.${i + 1}`);
        const rejectedEmails = rejected.map((_, i) => `rejected${i + 1}@clinic.test`);
        const a = steps();
        for (const [i, c] of rejected.entries()) {
          const answer = await requestCode(server, rejectedEmails[i], { "X-Real-IP": rejectedIps[i], ...c.headers });
          a.note(`(a)${i + 1} ${c.label}`, { ...told(answer), JSON: isJson(answer) }, { ...CROSS_ORIGIN, JSON: true });
        }
        a.verify();
        expect(
          {
            "login_events rows for their addresses": (
              await db.query(`SELECT count(*)::int AS n FROM login_events WHERE ip = ANY($1)`, [rejectedIps])
            )[0].n,
            "[login-code] lines naming them": taggedLines(server).filter((line) => rejectedEmails.some((e) => line.includes(e))),
          },
          "(a) what the rejected requests left",
        ).toEqual({ "login_events rows for their addresses": 0, "[login-code] lines naming them": [] });

        // (b) Allowed.
        const allowed: { label: string; headers: Record<string, string> }[] = [
          { label: "neither header", headers: {} },
          { label: `Origin: ${here}`, headers: { Origin: here } },
          { label: "Sec-Fetch-Site: same-origin alone", headers: { "Sec-Fetch-Site": "same-origin" } },
          { label: "Sec-Fetch-Site: none alone", headers: { "Sec-Fetch-Site": "none" } },
          { label: `Origin: ${here}, Sec-Fetch-Site: same-origin`, headers: { Origin: here, "Sec-Fetch-Site": "same-origin" } },
          {
            label: "X-Forwarded-Host: mada.example, Origin: https://mada.example",
            headers: { "X-Forwarded-Host": "mada.example", Origin: "https://mada.example" },
          },
        ];
        const allowedEmails = allowed.map((_, i) => `allowed${i + 1}@clinic.test`);
        const b = steps();
        for (const [i, c] of allowed.entries()) {
          const answer = await requestCode(server, allowedEmails[i], { "X-Real-IP": `203.0.113.${21 + i}`, ...c.headers });
          b.note(`(b)${i + 1} ${c.label}`, told(answer), OK);
        }
        b.note(
          "(b) request events for their emails",
          (
            await db.query(`SELECT count(*)::int AS n FROM login_events WHERE kind = 'request' AND identifier = ANY($1)`, [
              allowedEmails,
            ])
          )[0].n,
          6,
        );
        b.verify();

        // (c) A foreign check doesn't use the code.
        expect(
          told(await requestCode(server, S1_PHONE, { ...nextIp(), Origin: server.base })),
          `(c) POST ${REQUEST_ROUTE} for ${S1_PHONE}, same origin`,
        ).toEqual(OK);
        const C = await codeFor(server, S1_PHONE);
        const c = steps();
        const foreignCheck = await checkCode(server, S1_PHONE, C, { ...nextIp(), Origin: EVIL });
        c.note(
          `(c) check C with Origin: ${EVIL}`,
          { ...told(foreignCheck), "Set-Cookie headers": foreignCheck.setCookies.length },
          { ...CROSS_ORIGIN, "Set-Cookie headers": 0 },
        );
        c.note("(c) the code row", await db.query(`SELECT used_at IS NULL AS unused FROM login_codes ORDER BY id`), [
          { unused: true },
        ]);
        c.note(
          "(c) failure events",
          (await db.query(`SELECT count(*)::int AS n FROM login_events WHERE kind = 'failure'`))[0].n,
          0,
        );
        c.note("(c) auth_sessions rows", await sessionCount(db), 0);
        const sameCheck = await checkCode(server, S1_PHONE, C, { ...nextIp(), Origin: server.base });
        const cookies = sessionCookies(sameCheck);
        c.note(
          "(c) check C with Origin: <base>",
          { ...told(sameCheck), [`${COOKIE} Set-Cookie headers`]: cookies.length },
          { ...OK, [`${COOKIE} Set-Cookie headers`]: 1 },
        );
        c.verify();
        const T = cookies[0].value;

        // (d) A foreign sign-out doesn't sign out.
        const d = steps();
        d.note(`(d) sign out with Origin: ${EVIL}`, told(await signOut(server, { Origin: EVIL, ...sessionCookie(T) })), CROSS_ORIGIN);
        d.note(
          "(d) sign out with no Origin, Sec-Fetch-Site: cross-site",
          told(await signOut(server, { "Sec-Fetch-Site": "cross-site", ...sessionCookie(T) })),
          CROSS_ORIGIN,
        );
        d.note(`(d) GET ${SESSION_ROUTE} with T`, (await getSession(server, sessionCookie(T))).status, 200);
        d.note("(d) T's revoked_at", (await sessionRow(db, T)).revoked_at, null);
        d.verify();

        // (e) A foreign GET passes, and is not opened to the other origin.
        const foreignGet = await getSession(server, { Origin: EVIL, "Sec-Fetch-Site": "cross-site", ...sessionCookie(T) });
        expect(
          { status: foreignGet.status, "Access-Control-Allow-Origin": foreignGet.headers.get("access-control-allow-origin") },
          `(e) GET ${SESSION_ROUTE} with T, Origin: ${EVIL} and Sec-Fetch-Site: cross-site`,
        ).toEqual({ status: 200, "Access-Control-Allow-Origin": null });
      }),
    ONE_SERVER_MS,
  );

  it(
    "A17: every state-changing handler under app/api, re-exported ones included, and an unknown /api route answer 403 cross_origin to a foreign Origin and write nothing, while GET still answers",
    () =>
      withCleanup(async (defer) => {
        // D8 covers all of /api: no route escapes the rule. The handlers
        // are listed from the filesystem, so a new route is covered too.
        // #47: the last GET, with no cookie, passes the proxy and is
        // refused by the route itself.
        // On main that GET answers 200, not 401.
        const db = await fixtureDb(defer, "a17");
        const server = await startOn(db, defer);
        const handlers = stateChangingHandlers();

        const s = steps();
        const named = [
          `POST ${REQUEST_ROUTE}`,
          `POST ${CHECK_ROUTE}`,
          `POST ${SIGNOUT_ROUTE}`,
          "POST /api/patients",
          "POST /api/handout/x/log",
          "POST /api/debug/sentry",
        ];
        s.note(
          "the collected handlers",
          {
            ...Object.fromEntries(named.map((h) => [`includes ${h}`, handlers.includes(h)])),
            "includes a PUT": handlers.some((h) => h.startsWith("PUT ")),
            "includes a PATCH": handlers.some((h) => h.startsWith("PATCH ")),
            "at least 22": handlers.length >= 22,
          },
          {
            ...Object.fromEntries(named.map((h) => [`includes ${h}`, true])),
            "includes a PUT": true,
            "includes a PATCH": true,
            "at least 22": true,
          },
        );

        const rowsBefore = await snapshotRows(db);
        const filesBefore = listDataDir(server.dataDir);
        for (const h of [...handlers, "POST /api/does-not-exist"]) {
          const [method, url] = h.split(" ");
          const answer = await send(server.base, method, url, { headers: { ...nextIp(), Origin: EVIL }, body: "{}" });
          s.note(`${h} with Origin: ${EVIL}`, told(answer), CROSS_ORIGIN);
        }
        s.note("every row of every table in public", await snapshotRows(db), rowsBefore);
        s.note("the data directory", listDataDir(server.dataDir), filesBefore);
        s.note("[login-code] lines", taggedLines(server), []);
        s.note(
          `GET /api/patients with Origin: ${EVIL}, no cookie`,
          told(await send(server.base, "GET", "/api/patients", { headers: { ...nextIp(), Origin: EVIL } })),
          SIGNED_OUT,
        );
        s.verify();
      }),
    ONE_SERVER_MS,
  );

  it(
    "A18: /signin and /signout are Arabic RTL pages with their h2 headings and copy; a signed-in visitor to /signin is sent to /dashboard; a tampered cookie is not; /dashboard with no cookie is sent to /signin",
    () =>
      withCleanup(async (defer) => {
        // D10 and D11. The pages are checked before anyone signs in.
        // On main /dashboard with no cookie answers 200, not 307 (#47).
        const db = await fixtureDb(defer, "a18");
        const server = await startOn(db, defer);
        const isHtml = (a: Answer) => (a.contentType ?? "").includes("text/html");

        const pages = steps();
        const signin = await getPage(server, "/signin");
        pages.note(
          "GET /signin, no cookie",
          {
            status: signin.status,
            "text/html": isHtml(signin),
            'contains lang="ar"': signin.text.includes('lang="ar"'),
            'contains dir="rtl"': signin.text.includes('dir="rtl"'),
            "has the h2 heading": /<h2\b[^>]*>\s*تسجيل الدخول\s*<\/h2>/.test(signin.text),
            "contains the identifier label": signin.text.includes("رقم الجوال أو البريد الإلكتروني"),
            "contains the send button": signin.text.includes("إرسال الرمز"),
          },
          {
            status: 200,
            "text/html": true,
            'contains lang="ar"': true,
            'contains dir="rtl"': true,
            "has the h2 heading": true,
            "contains the identifier label": true,
            "contains the send button": true,
          },
        );
        const signout = await getPage(server, "/signout");
        pages.note(
          "GET /signout, no cookie",
          {
            status: signout.status,
            "text/html": isHtml(signout),
            "has the h2 heading": /<h2\b[^>]*>\s*تسجيل الخروج\s*<\/h2>/.test(signout.text),
            "contains the question": signout.text.includes("هل تريد تسجيل الخروج من هذا الجهاز\u061F"),
          },
          { status: 200, "text/html": true, "has the h2 heading": true, "contains the question": true },
        );
        pages.verify();

        const { token: T } = await signIn(server, S1_PHONE, S1_PHONE);
        const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        const tampered = T.slice(0, -1) + ALPHABET[(ALPHABET.indexOf(T[T.length - 1]) + 4) % 64];
        const s = steps();
        const withT = await getPage(server, "/signin", sessionCookie(T));
        s.note(
          "GET /signin with T",
          { status: withT.status, "Location path": locationPath(server, withT) },
          { status: 307, "Location path": "/dashboard" },
        );
        s.note("GET /signin with a tampered T", (await getPage(server, "/signin", sessionCookie(tampered))).status, 200);
        // #47 (D3): a signed-out page load goes to /signin.
        const dashboard = await getPage(server, "/dashboard");
        s.note(
          "GET /dashboard, no cookie",
          { status: dashboard.status, "Location path": locationPath(server, dashboard) },
          { status: 307, "Location path": "/signin" },
        );
        s.verify();
      }),
    ONE_SERVER_MS,
  );
});
