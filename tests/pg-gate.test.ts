import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import {
  SERVER_START_MS,
  UNKNOWN_SESSION_COOKIE,
  createTestDb,
  makeDataDir,
  migrate,
  signIn,
  startServer,
  testDatabaseUrl,
  withCleanup,
  type Server,
  type TestDb,
} from "./pg/harness.mjs";

// G1–G6 of #47 (lock the clinic app behind sign-in), through `next start`,
// written before the implementation, in a separate session, from the
// approved spec (v2). PR 47-0 ships them with no app code, so G1, G2, G3, G5
// and G6 are red on main by design, until 47a merges. G4 is green on main by
// design: it guards the handout, which must stay open.
//
// What each does on main:
//  - G1: no gated handler answers 401; the first in sort order,
//    GET /api/appointments, answers 200 (it serves c1). #262 (PR 262-0): the
//    appointments, invoices and inventory routes are gone, so on main the
//    first in sort order is now a different handler.
//  - G2: /appointments with no cookie answers 200, not 307. #262: the page
//    is gone; /patients stands in for it in the required list.
//  - G3: (a) B's patient is stored in c1.
//  - G5: B's /dashboard lacks the c2 name.
//  - G6: lib/server/clinic.ts names MADA_CLINIC_ID, and lib/config.ts holds
//    the hardcoded clinic name.
//
// #137 (PR 137-0, tests only): REQUIRED_GATED_HANDLERS gains `GET
// /api/subscription/invoices/x` and REQUIRED_GATED_PAGES gains `/subscription`.
// G1 and G2 are red on main by design, until 137a merges: neither the route
// nor the page exists, so `gated includes ...` is false for each.
//
// #265 (PR 265b-0, tests only): OPEN_HANDLERS gains `POST /api/audio/cleanup` (a
// bearer secret, no session), sorted before `POST /api/auth/code`; its no-cookie
// answer is the JSON 404, no-store (the secret is unset), and the title says
// "open eleven". G1 is red on main until 265b merges: the route does not exist.
//
// #139 (PR 139b-0, tests only): OPEN_HANDLERS gains `POST /api/payments/renewals` (a
// bearer secret, no session), its no-cookie answer is the JSON 404, and the title
// says "open ten". G1 is red on main until 139b merges: the route does not exist.
//
// #138 (PR 138b-0, tests only): OPEN_HANDLERS gains `GET
// /api/subscription/checkout/return` and `POST /api/payments/webhook` (the
// provider has no session), and REQUIRED_GATED_HANDLERS gains `POST
// /api/subscription/checkout` and `POST /api/payments/simulate` (Q9: gated).
// The server runs with MADA_PAYMENTS empty, so both open handlers answer 404
// `{"error":"not_found"}` with no-store. G1 is red on main by design, until
// 138b merges: none of the four routes exists, so the open handlers found are
// the old seven, the two gated includes are false, and the two open ones
// answer a bare 404 page. G2 is not edited and stays green.
//
// #272 (PR 272-0, tests only): OPEN_PAGES gains `/privacy` and `/terms`, both
// answer 200 with no cookie, and the G2 title says "open seven". G2 is red on
// main until 272a merges: neither page exists.
//
// #273 (PR 273-0, tests only): OPEN_PAGES gains `/signup`, which answers 200
// with no cookie, and the G2 title says "open eight". G2 is red on main until
// 273a merges: the page does not exist.
//
// #275 (PR 275-0, tests only): REQUIRED_GATED_HANDLERS gains `GET
// /api/impact`. G1 is red on main until 275a merges: the route does not exist.
//
// The tests import no app code: everything goes through HTTP or SQL (G1, G2
// and G6 read files as text). Each server test starts one server on its own
// copy of a database migrated once in this file, with
// RAILWAY_ENVIRONMENT_NAME and SENTRY_DEBUG_ROUTE set to empty strings (which
// win over any env file) and no MADA_CLINIC_ID. Every request sets its own
// X-Real-IP and sends no Origin.
//
// Sessions are minted with the harness's `signIn` (SQL, through the real
// auth_session_create), except account s1 in G3, which signs in through the
// real code flow (`signInByCode`, the log sender). auth_session_create
// deletes every expired row each time it runs, so a test mints every session
// it needs first, and only then revokes, ages and orphans. Time is never
// slept through: rows are aged as admin.
//
// The database helpers follow the ones in pg-signin-api.test.ts, and nothing
// is shared.

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** One server on a template copy: the first test in a run also pays for the migrating server start. */
const ONE_SERVER_MS = 2 * SERVER_START_MS + 120_000;

/** The fixed "createdAt" of the fixture's rows. */
const CREATED_AT = "2026-12-01T09:00:00.000Z";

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

const C1_NAME = "عيادة العلاج الطبيعي";
const C2_NAME = "عيادة الاختبار الثانية";
const S1_PHONE = "+966500000001";
const S1_EMAIL = "s1@clinic.test";

/** The seeded clinic's demo patient (fixed id in the seed). */
const P1_NAME = "محمد عبدالله العتيبي";
/** What the handout page shows for an unknown token. */
const BAD_LINK = "الرابط غير صحيح";

/**
 * One test's database: a template copy, and as admin (c1 exists from 0002)
 * clinic c2, account s1 (pg-signin-api's s1 row) and its membership, owner of
 * c1. `tag` keeps the copies' names apart.
 */
async function fixtureDb(defer: Defer, tag: string): Promise<Db> {
  const db = await copyOf(await migratedTemplate(), tag);
  defer(db.drop);
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, ["c2", C2_NAME, CREATED_AT]);
  await db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, $2, $3, $4, $5)`, [
    "s1",
    "موظف أول",
    S1_PHONE,
    S1_EMAIL,
    CREATED_AT,
  ]);
  await db.query(`INSERT INTO memberships(staff_id, clinic_id, role, "createdAt") VALUES ($1, $2, $3, $4)`, [
    "s1",
    "c1",
    "owner",
    CREATED_AT,
  ]);
  return db;
}

/* ─── The server ───────────────────────────────────────────────────────── */

/**
 * `next start` on `db` as the app role, with the copy's owner URL, an empty
 * Railway environment name and an empty SENTRY_DEBUG_ROUTE (both win over
 * any env file), and no MADA_CLINIC_ID. Stopped, and its data directory
 * removed, by `defer`.
 */
async function startOn(db: Db, defer: Defer): Promise<Server> {
  const dataDir = makeDataDir();
  defer(() => rmSync(dataDir, { recursive: true, force: true }));
  const server = await startServer({
    dataDir,
    env: {
      DATABASE_URL: db.url,
      DATABASE_OWNER_URL: db.ownerUrl,
      RAILWAY_ENVIRONMENT_NAME: "",
      MADA_PAYMENTS: "", // #138: no provider
      SENTRY_DEBUG_ROUTE: "",
      MADA_CLINIC_ID: undefined,
    },
  });
  defer(server.stop);
  return server;
}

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

/** A fresh X-Real-IP for each request: no two requests share an address. */
let ipCount = 0;
function nextIp(): Record<string, string> {
  ipCount++;
  return { "X-Real-IP": `10.47.${Math.floor(ipCount / 250)}.${(ipCount % 250) + 1}` };
}

/** A Cookie header for a cookie string, or none. */
const cookieHeader = (cookie: string | null): Record<string, string> => (cookie === null ? {} : { Cookie: cookie });

/** One request with a fresh address, the given cookie (or none) and an optional JSON body. */
const call = (server: Server, method: string, urlPath: string, cookie: string | null, body?: unknown) =>
  send(server.base, method, urlPath, {
    headers: { ...nextIp(), ...cookieHeader(cookie) },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });

/** An answer's status and body text. A long body (an HTML page) is cut short. */
const told = (a: Answer) => ({ status: a.status, body: a.text.length > 200 ? `${a.text.slice(0, 200)}…` : a.text });
const isJson = (a: Answer) => (a.contentType ?? "").includes("application/json");
const isHtml = (a: Answer) => (a.contentType ?? "").includes("text/html");
const noStore = (a: Answer) => (a.headers.get("cache-control") ?? "").includes("no-store");
const noStoreTold = (a: Answer) => ({ ...told(a), "no-store": noStore(a) });

const SIGNED_OUT_BODY = '{"error":"signed_out"}';

/** The path and query a Location header resolves to, against the server's base. */
function location(server: Server, a: Answer) {
  const header = a.headers.get("location");
  if (header === null) return { path: null, query: null };
  const u = new URL(header, server.base);
  return { path: u.pathname, query: u.search };
}

/* ─── The code flow ────────────────────────────────────────────────────── */

const logLines = (server: Server) => server.log().split(/\r?\n/);
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The codes in the `[login-code] to=X code=<8 digits>` lines so far, in order. */
const codeLines = (server: Server, to: string) => {
  const pattern = new RegExp(`^\\[login-code\\] to=${escapeRegExp(to)} code=(\\d{8})$`);
  return logLines(server)
    .map((line) => pattern.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => m[1]);
};

/** "The code for X": from the last matching log line, polled for up to 5 seconds. */
async function codeFor(server: Server, to: string, count: number): Promise<string> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const found = codeLines(server, to);
    if (found.length >= count) return found[found.length - 1];
    if (Date.now() > deadline) {
      throw new Error(`the log has ${found.length} line(s) "[login-code] to=${to} code=<8 digits>" after 5 s, not ${count}`);
    }
    await sleep(50);
  }
}

/**
 * Signs X in through the real code flow, as pg-signin-api's "sign in X" does
 * (log sender), with no Origin header: POST /api/auth/code, the code from the
 * log, POST /api/auth/code/check, which must answer 200 with one mada_session
 * cookie. `to` is X's normalised form. Returns the Cookie header value.
 */
async function signInByCode(server: Server, typed: string, to: string): Promise<string> {
  const before = codeLines(server, to).length;
  const asked = await call(server, "POST", "/api/auth/code", null, { identifier: typed });
  if (asked.status !== 200) {
    throw new Error(`signInByCode ${typed}: POST /api/auth/code answered ${JSON.stringify(told(asked))}, not 200`);
  }
  const code = await codeFor(server, to, before + 1);
  const check = await call(server, "POST", "/api/auth/code/check", null, { identifier: typed, code });
  const values = check.setCookies
    .map((header) => header.split(";")[0].trim())
    .filter((pair) => pair.startsWith("mada_session=") && pair.length > "mada_session=".length);
  if (check.status !== 200 || values.length !== 1) {
    throw new Error(
      `signInByCode ${typed}: POST /api/auth/code/check answered ${JSON.stringify(told(check))} ` +
        `with ${values.length} mada_session cookie(s), not 200 with one. Set-Cookie: ${JSON.stringify(check.setCookies)}`,
    );
  }
  return values[0];
}

/* ─── The cookies ──────────────────────────────────────────────────────── */

type Refused = { label: string; cookie: string | null };

type Item = { id: string };
/** The fields G3 reads from the clinic API's answers. */
type ApiJson = {
  patient: Item;
  session: Item;
  patients: Item[];
  sessions: Item[];
  counts?: { patients?: number };
  unfinished?: Item[];
  followup?: { patientId: string }[];
  rows?: { patient: Item }[];
};

/**
 * The six refused cookies and VALID, set up in the spec's order: every
 * session is minted first (REVOKED, EXPIRED, ORPHAN, VALID, then `extra`);
 * then REVOKED is revoked, EXPIRED's row aged by 721 hours and ORPHAN's
 * membership deleted; then the SQL check that EXPIRED's aged row still
 * exists. No session is created after this returns.
 */
async function setUpCookies(server: Server, db: Db, extra: () => Promise<void> = async () => {}) {
  const revoked = await signIn(server.base, db, { clinicId: "c1" });
  const expired = await signIn(server.base, db, { clinicId: "c1" });
  const orphan = await signIn(server.base, db, { clinicId: "c1" });
  const valid = await signIn(server.base, db, { clinicId: "c1" });
  await extra();

  await db.query(`UPDATE auth_sessions SET revoked_at = now() WHERE staff_id = $1`, [revoked.staffId]);
  await db.query(
    `UPDATE auth_sessions SET created_at = created_at - interval '721 hours', expires_at = expires_at - interval '721 hours' WHERE staff_id = $1`,
    [expired.staffId],
  );
  await db.query(`DELETE FROM memberships WHERE staff_id = $1`, [orphan.staffId]);

  const [{ n }] = await db.query(
    `SELECT count(*)::int AS n FROM auth_sessions WHERE staff_id = $1 AND expires_at < now()`,
    [expired.staffId],
  );
  if (n !== 1) {
    throw new Error(`EXPIRED: auth_sessions has ${n} expired row(s) for ${expired.staffId}, not 1, so the EXPIRED cookie would not be an expired session`);
  }

  const refused: Refused[] = [
    { label: "NONE", cookie: null },
    { label: "MALFORMED", cookie: "mada_session=abc" },
    { label: "UNKNOWN", cookie: UNKNOWN_SESSION_COOKIE },
    { label: "REVOKED", cookie: revoked.cookie },
    { label: "EXPIRED", cookie: expired.cookie },
    { label: "ORPHAN", cookie: orphan.cookie },
  ];
  return { refused, valid: valid.cookie };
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
    verify(message?: string) {
      expect(actual, message).toEqual(expected);
    },
  };
}

/* ─── Files ────────────────────────────────────────────────────────────── */

/** Every file named `name` under `dir`, as paths relative to the repo root with `/` separators. */
function filesNamed(dir: string, name: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...filesNamed(rel, name));
    else if (entry.isFile() && entry.name === name) out.push(rel);
  }
  return out;
}

/**
 * Every handler under app/api, read as text: `METHOD /url`, sorted, with
 * each `[param]` segment of the URL replaced by `x`. Handlers are
 * `export (async) function M`, `export const M` and `export { x as M }`.
 */
function apiHandlers(): string[] {
  const METHOD = "(GET|POST|PUT|PATCH|DELETE)";
  const found = new Set<string>();
  for (const file of filesNamed("app/api", "route.ts")) {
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

/** Every page under app, as its URL: `(group)` segments dropped, `[param]` replaced by `x`, sorted. */
function appPages(): string[] {
  return filesNamed("app", "page.tsx")
    .map((file) => {
      const segments = file
        .slice("app".length, -"/page.tsx".length)
        .split("/")
        .filter((segment) => segment !== "" && !/^\(.*\)$/.test(segment))
        .map((segment) => (/^\[.*\]$/.test(segment) ? "x" : segment));
      return `/${segments.join("/")}`;
    })
    .sort();
}

/** Every file and directory under `dir`, relative to it, sorted; directories end in `/`. */
function tree(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const name = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(`${name}/`, ...tree(dir, name));
    else out.push(name);
  }
  return out.sort();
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

/* ─── Open lists (D4) ──────────────────────────────────────────────────── */

const OPEN_HANDLERS = [
  "GET /api/auth/session",
  "GET /api/debug/sentry",
  "GET /api/handout/x/logo", // #269 (PR 269-0): no session, the handout token; red until 269a merges
  "GET /api/subscription/checkout/return", // #138 (PR 138b-0): no session, the provider's redirect
  "POST /api/audio/cleanup", // #265 (PR 265b-0): no session, a bearer secret; red until 265b merges
  "POST /api/auth/code",
  "POST /api/auth/code/check",
  "POST /api/auth/signout",
  "POST /api/auth/signup", // #271 (PR 271-0): no session, sign-up; red until 271a merges
  "POST /api/auth/signup/code", // #271 (PR 271-0): no session, sign-up; red until 271a merges
  "POST /api/debug/sentry",
  "POST /api/handout/x/log",
  "POST /api/payments/renewals", // #139 (PR 139b-0): no session, a bearer secret; red until 139b merges
  "POST /api/payments/webhook", // #138 (PR 138b-0): no session, the provider's call
];

const REQUIRED_GATED_HANDLERS = [
  "GET /api/patients",
  "POST /api/patients",
  "PUT /api/recordings/x/segments/x",
  "POST /api/recordings/x/segments/x/retry",
  "POST /api/report",
  "POST /api/exercises",
  "GET /api/stt",
  "GET /api/dashboard",
  "PATCH /api/sessions/x",
  "GET /api/subscription/invoices/x",
  "POST /api/subscription/checkout", // #138 (PR 138b-0)
  "POST /api/payments/simulate", // #138 (PR 138b-0), Q9: an owner session is required
  "POST /api/subscription/pay", // #140 (PR 140c-0): red until 140c merges, the route does not exist
  "POST /api/subscription/change", // #141 (PR 141c-0): red until 141c merges, the route does not exist
  "POST /api/subscription/change/undo", // #141 (PR 141c-0): red until 141c merges, the route does not exist
  "POST /api/subscription/cancel", // #142 (PR 142c-0): red until 142c merges, the route does not exist
  "POST /api/subscription/cancel/undo", // #142 (PR 142c-0): red until 142c merges, the route does not exist
  "PUT /api/clinic/profile", // #267 (PR 267-0): red until 267a merges, the route does not exist
  "GET /api/clinic/logo", // #268 (PR 268-0): red until 268a merges, the route does not exist
  "PUT /api/clinic/logo", // #268 (PR 268-0): red until 268a merges, the route does not exist
  "DELETE /api/clinic/logo", // #268 (PR 268-0): red until 268a merges, the route does not exist
  "GET /api/impact", // #275 (PR 275-0): red until 275a merges, the route does not exist
];

const OPEN_PAGES = ["/", "/debug/sentry", "/h/x", "/privacy", "/signin", "/signout", "/signup", "/terms"];

const REQUIRED_GATED_PAGES = [
  "/dashboard",
  "/patients",
  "/patients/x",
  "/session",
  "/followup",
  "/subscription",
  "/settings", // #267 (PR 267-0): red until 267a merges, the page does not exist
  "/report/x", // #270 (PR 270-0): red until 270a merges, the page does not exist
  "/impact", // #276 (PR 276-0): red until 276a merges, the page does not exist
];

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("the clinic app behind sign-in, through next start (#47)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "G1: every API handler but the pinned open fourteen refuses six signed-out cookies with 401 signed_out, no-store, before validating and with no write; a valid session is never refused, and the open handlers stay open",
    () =>
      withCleanup(async (defer) => {
        // Done-when "a test requests every clinic route signed out" (D1,
        // D2, D4). The handlers are listed from the filesystem, so a new
        // route is gated unless someone edits the open list here.
        // On main no gated handler answers 401; the first in sort order
        // answers 200 (#262: it was GET /api/appointments, now removed).
        const db = await fixtureDb(defer, "g1");
        const server = await startOn(db, defer);
        const handlers = apiHandlers();
        const gated = handlers.filter((h) => !OPEN_HANDLERS.includes(h));

        const { refused, valid } = await setUpCookies(server, db);

        const rowsBefore = await snapshotRows(db);
        const filesBefore = tree(server.dataDir);
        const wrong: string[] = [];
        for (const h of gated) {
          const [method, url] = h.split(" ");
          for (const { label, cookie } of refused) {
            const a = await call(server, method, url, cookie, method === "GET" ? undefined : "x");
            const ok = a.status === 401 && a.text === SIGNED_OUT_BODY && isJson(a) && noStore(a);
            if (!ok) {
              wrong.push(
                `${h} with ${label}: ${JSON.stringify({ ...told(a), JSON: isJson(a), "Cache-Control": a.headers.get("cache-control") })}`,
              );
            }
          }
        }
        const rowsAfter = await snapshotRows(db);
        const filesAfter = tree(server.dataDir);

        // Controls, after the second snapshot: a valid session gets through,
        // and the open handlers answer signed out.
        const refusedWithValid: string[] = [];
        for (const h of gated) {
          const [method, url] = h.split(" ");
          const a = await call(server, method, url, valid, method === "GET" ? undefined : "x");
          if (a.status === 401) refusedWithValid.push(`${h}: ${JSON.stringify(told(a))}`);
        }
        const open = {
          "POST /api/auth/code": told(await call(server, "POST", "/api/auth/code", null, { identifier: "nobody@gate.test" })),
          // #271 (PR 271-0): red on main until 271a merges, by design.
          "POST /api/auth/signup/code": told(await call(server, "POST", "/api/auth/signup/code", null, { email: "nobody@gate.test" })),
          "POST /api/auth/signup": told(await call(server, "POST", "/api/auth/signup", null, {})),
          "GET /api/debug/sentry": (await call(server, "GET", "/api/debug/sentry", null)).status,
          "POST /api/debug/sentry": (await call(server, "POST", "/api/debug/sentry", null)).status,
          "POST /api/handout/nope/log": told(await call(server, "POST", "/api/handout/nope/log", null, { exIdx: 0 })),
          // #269 (PR 269-0): an unknown token answers the JSON 404, no-store. Red until 269a merges.
          "GET /api/handout/nope/logo": noStoreTold(await call(server, "GET", "/api/handout/nope/logo", null)),
          // #138 (PR 138b-0): with no provider both answer the JSON 404, no-store.
          "GET /api/subscription/checkout/return": noStoreTold(await call(server, "GET", "/api/subscription/checkout/return?id=x", null)),
          "POST /api/payments/webhook": noStoreTold(await call(server, "POST", "/api/payments/webhook", null, "x")),
          // #139 (PR 139b-0): with no provider the renewals route answers the JSON 404, no-store. Red until 139b merges.
          "POST /api/payments/renewals": noStoreTold(await call(server, "POST", "/api/payments/renewals", null, "x")),
          // #265 (PR 265b-0): with no secret set the cleanup route answers the JSON 404, no-store. Red until 265b merges.
          "POST /api/audio/cleanup": noStoreTold(await call(server, "POST", "/api/audio/cleanup", null, "x")),
        };

        expect({
          "open handlers found": handlers.filter((h) => OPEN_HANDLERS.includes(h)),
          ...Object.fromEntries(REQUIRED_GATED_HANDLERS.map((h) => [`gated includes ${h}`, gated.includes(h)])),
          "at least 28 gated handlers": gated.length >= 28,
          "refused requests not answered 401 {\"error\":\"signed_out\"}, JSON, no-store": wrong,
          "tables whose rows changed": Object.keys({ ...rowsBefore, ...rowsAfter }).filter(
            (t) => JSON.stringify(rowsBefore[t]) !== JSON.stringify(rowsAfter[t]),
          ),
          "data directory entries added": filesAfter.filter((f) => !filesBefore.includes(f)),
          "data directory entries removed": filesBefore.filter((f) => !filesAfter.includes(f)),
          "VALID answers that are 401": refusedWithValid,
          "open handlers, no cookie": open,
        }).toEqual({
          "open handlers found": OPEN_HANDLERS,
          ...Object.fromEntries(REQUIRED_GATED_HANDLERS.map((h) => [`gated includes ${h}`, true])),
          "at least 28 gated handlers": true,
          "refused requests not answered 401 {\"error\":\"signed_out\"}, JSON, no-store": [],
          "tables whose rows changed": [],
          "data directory entries added": [],
          "data directory entries removed": [],
          "VALID answers that are 401": [],
          "open handlers, no cookie": {
            "POST /api/auth/code": { status: 200, body: '{"ok":true}' },
            "POST /api/auth/signup/code": { status: 200, body: '{"ok":true}' }, // #271 (PR 271-0)
            "POST /api/auth/signup": { status: 400, body: '{"error":"invalid_email"}' }, // #271 (PR 271-0)
            "GET /api/debug/sentry": 404,
            "POST /api/debug/sentry": 404,
            "POST /api/handout/nope/log": { status: 404, body: '{"error":"not_found"}' },
            "GET /api/handout/nope/logo": { status: 404, body: '{"error":"not_found"}', "no-store": true }, // #269 (PR 269-0)
            "GET /api/subscription/checkout/return": { status: 404, body: '{"error":"not_found"}', "no-store": true },
            "POST /api/payments/webhook": { status: 404, body: '{"error":"not_found"}', "no-store": true },
            "POST /api/payments/renewals": { status: 404, body: '{"error":"not_found"}', "no-store": true }, // #139 (PR 139b-0)
            "POST /api/audio/cleanup": { status: 404, body: '{"error":"not_found"}', "no-store": true }, // #265 (PR 265b-0)
          },
        });
      }),
    ONE_SERVER_MS,
  );

  it(
    "G2: every page but the pinned open eight sends six signed-out cookies to /signin with 307 and renders for a valid session; the open pages answer as before",
    () =>
      withCleanup(async (defer) => {
        // Done-when "a test requests every clinic route signed out" for
        // pages (D3, D4). The pages are listed from the filesystem.
        // On main /appointments with no cookie answers 200, not 307.
        const db = await fixtureDb(defer, "g2");
        const server = await startOn(db, defer);
        const pages = appPages();
        const gated = pages.filter((p) => !OPEN_PAGES.includes(p));

        const { refused, valid } = await setUpCookies(server, db);

        const wrong: string[] = [];
        for (const page of gated) {
          for (const { label, cookie } of refused) {
            const a = await call(server, "GET", page, cookie);
            const where = location(server, a);
            if (!(a.status === 307 && where.path === "/signin" && where.query === "")) {
              wrong.push(`${page} with ${label}: ${JSON.stringify({ status: a.status, Location: a.headers.get("location") })}`);
            }
          }
        }
        const notRendered: string[] = [];
        for (const page of gated) {
          const a = await call(server, "GET", page, valid);
          if (!(a.status === 200 && isHtml(a))) {
            notRendered.push(`${page}: ${JSON.stringify({ ...told(a), "content-type": a.contentType })}`);
          }
        }
        const root = await call(server, "GET", "/", null);
        const handout = await call(server, "GET", "/h/x", null);

        expect({
          "open pages found": pages.filter((p) => OPEN_PAGES.includes(p)),
          ...Object.fromEntries(REQUIRED_GATED_PAGES.map((p) => [`gated includes ${p}`, gated.includes(p)])),
          "at least 8 gated pages": gated.length >= 8,
          "refused loads not sent to /signin with 307 and no query": wrong,
          "VALID loads that are not 200 text/html": notRendered,
          "/, no cookie": { status: root.status, "Location path": location(server, root).path },
          "/h/x, no cookie": { status: handout.status, "shows the bad-link message": handout.text.includes(BAD_LINK) },
          "/signin, no cookie": (await call(server, "GET", "/signin", null)).status,
          "/signout, no cookie": (await call(server, "GET", "/signout", null)).status,
          "/debug/sentry, no cookie": (await call(server, "GET", "/debug/sentry", null)).status,
          "/terms, no cookie": (await call(server, "GET", "/terms", null)).status,
          "/privacy, no cookie": (await call(server, "GET", "/privacy", null)).status,
          "/signup, no cookie": (await call(server, "GET", "/signup", null)).status,
        }).toEqual({
          "open pages found": OPEN_PAGES,
          ...Object.fromEntries(REQUIRED_GATED_PAGES.map((p) => [`gated includes ${p}`, true])),
          "at least 8 gated pages": true,
          "refused loads not sent to /signin with 307 and no query": [],
          "VALID loads that are not 200 text/html": [],
          "/, no cookie": { status: 307, "Location path": "/dashboard" },
          "/h/x, no cookie": { status: 200, "shows the bad-link message": true },
          "/signin, no cookie": 200,
          "/signout, no cookie": 200,
          "/debug/sentry, no cookie": 404,
          "/terms, no cookie": 200,
          "/privacy, no cookie": 200,
          "/signup, no cookie": 200,
        });
      }),
    ONE_SERVER_MS,
  );

  it(
    "G3: a user of clinic A sees and changes only clinic A's data, writes land in the signed-in clinic, and moving the membership switches the clinic on the very next request",
    () =>
      withCleanup(async (defer) => {
        // Done-when "a user of clinic A sees only clinic A's data" (D5).
        // On main (a) fails: B's patient is stored in c1.
        const db = await fixtureDb(defer, "g3");
        const server = await startOn(db, defer);

        const A = await signInByCode(server, S1_PHONE, S1_PHONE);
        const b = await signIn(server.base, db, { clinicId: "c2", role: "therapist" });
        const B = b.cookie;
        // #111 (PR 111-0): a second c2 therapist, for (e). From 111a, B's
        // GET /api/sessions in (b) writes an audit row naming B, and a
        // membership with audit rows can't be moved (the row's foreign key
        // to memberships). `mover` requests only the patient list, which
        // records nothing, so its membership still moves.
        const mover = await signIn(server.base, db, { clinicId: "c2", role: "therapist" });

        /** A request that must answer `status`; returns its JSON. */
        const must = async (cookie: string, method: string, url: string, status: number, body?: unknown) => {
          const a = await call(server, method, url, cookie, body);
          expect(told(a), `${method} ${url}`).toMatchObject({ status });
          return a.json as ApiJson;
        };

        // B's rows, through the API (bodies as in verify/baseline/scenario.mjs).
        const bPatient: string = (await must(B, "POST", "/api/patients", 201, { name: "عمر يوسف", caseKey: "ankle" })).patient.id;
        const bSession: string = (await must(B, "POST", "/api/sessions", 201, { patientId: bPatient })).session.id;
        const aPatient: string = (await must(A, "POST", "/api/patients", 201, { name: "ليان سامي", caseKey: "neck", age: 0 })).patient.id;
        const bIds = [bPatient, bSession];

        // (a) Writes land in the signed-in clinic.
        const clinicOf = async (table: string, id: string) =>
          (await db.query(`SELECT clinic_id FROM ${table} WHERE id = $1`, [id]))[0]?.clinic_id ?? null;
        expect(
          {
            "B's patient": await clinicOf("patients", bPatient),
            "B's session": await clinicOf("sessions", bSession),
            "A's patient": await clinicOf("patients", aPatient),
          },
          "(a) clinic_id of each new row",
        ).toEqual({
          "B's patient": "c2",
          "B's session": "c2",
          "A's patient": "c1",
        });

        // (b) Lists.
        const ids = (list: { id: string }[]) => list.map((x) => x.id).sort();
        const lists = async (cookie: string) => ({
          patients: ids((await must(cookie, "GET", "/api/patients", 200)).patients),
          sessions: ids((await must(cookie, "GET", "/api/sessions", 200)).sessions),
        });
        const aLists = await lists(A);
        const bLists = await lists(B);
        const sqlIds = async (sql: string, clinic: string) =>
          (await db.query(sql, [clinic])).map((r) => r.id as string).sort();
        const dashboardAndFollowup = async (cookie: string) => {
          const dash = await must(cookie, "GET", "/api/dashboard", 200);
          const follow = await must(cookie, "GET", "/api/followup", 200);
          return {
            "dashboard counts.patients": dash.counts?.patients,
            "dashboard unfinished[].id": ids(dash.unfinished ?? []),
            "dashboard followup[].patientId": (dash.followup ?? []).map((r) => r.patientId).sort(),
            "followup rows[].patient.id": (follow.rows ?? []).map((r) => r.patient.id).sort(),
          };
        };
        const wantDashboardAndFollowup = async (clinic: string) => {
          const patients = await sqlIds(`SELECT id FROM patients WHERE clinic_id = $1`, clinic);
          return {
            "dashboard counts.patients": patients.length,
            "dashboard unfinished[].id": await sqlIds(`SELECT id FROM sessions WHERE clinic_id = $1 AND status = 'draft'`, clinic),
            // No finished plan or adherence log in either clinic, so every
            // patient still being treated is listed for follow-up.
            "dashboard followup[].patientId": await sqlIds(`SELECT id FROM patients WHERE clinic_id = $1 AND status <> 'منتهٍ'`, clinic),
            "followup rows[].patient.id": await sqlIds(`SELECT id FROM patients WHERE clinic_id = $1 AND status <> 'منتهٍ'`, clinic),
          };
        };
        const b2 = steps();
        b2.note(
          "A's patients include p1, p2, p3 and A's patient",
          ["p1", "p2", "p3", aPatient].filter((id) => !aLists.patients.includes(id)),
          [],
        );
        b2.note(
          "B's ids in A's lists",
          Object.fromEntries(Object.entries(aLists).map(([k, v]) => [k, v.filter((id) => bIds.includes(id))])),
          { patients: [], sessions: [] },
        );
        b2.note("B's lists", bLists, {
          patients: [bPatient],
          sessions: [bSession],
        });
        b2.note("A's dashboard and followup", await dashboardAndFollowup(A), await wantDashboardAndFollowup("c1"));
        b2.note("B's dashboard and followup", await dashboardAndFollowup(B), await wantDashboardAndFollowup("c2"));
        b2.verify("(b) lists");

        // (c) A on B's ids, and B on A's p1: 404, and nothing changes.
        const rowsOf = async () => ({
          patients: await db.query(`SELECT * FROM patients WHERE id = ANY($1) ORDER BY id`, [[bPatient, "p1"]]),
          sessions: await db.query(`SELECT * FROM sessions ORDER BY id`),
        });
        const before = await rowsOf();
        const c = steps();
        const cases: [string, string, string, string, unknown][] = [
          ["A", A, "GET", `/api/patients/${bPatient}`, undefined],
          ["A", A, "GET", `/api/sessions/${bSession}`, undefined],
          ["A", A, "POST", "/api/sessions", { patientId: bPatient }],
          ["B", B, "GET", "/api/patients/p1", undefined],
        ];
        for (const [who, cookie, method, url, body] of cases) {
          c.note(`${who}: ${method} ${url}`, (await call(server, method, url, cookie, body)).status, 404);
        }
        c.note("the rows, in SQL", await rowsOf(), before);
        c.verify("(c) cross-clinic reads and writes");

        // (d) The session route names each cookie's clinic.
        const clinicOfCookie = async (cookie: string) =>
          ((await call(server, "GET", "/api/auth/session", cookie)).json as { clinicId?: string } | undefined)?.clinicId ?? null;
        expect({ A: await clinicOfCookie(A), B: await clinicOfCookie(B) }, "(d) GET /api/auth/session").toEqual({
          A: "c1",
          B: "c2",
        });

        // (e) Moving a c2 membership to c1 applies on the very next request.
        // The account moved is `mover`, not B (#111, above): the same cookie
        // sees c2 on one request and c1 on the next.
        const unmoved = await call(server, "GET", "/api/patients", mover.cookie);
        const unmovedIds = unmoved.status === 200 ? ids((unmoved.json as { patients: { id: string }[] }).patients) : [];
        expect(
          { status: unmoved.status, "contains p1": unmovedIds.includes("p1"), "contains B's patient": unmovedIds.includes(bPatient) },
          "(e) GET /api/patients as mover, before its membership moves",
        ).toEqual({ status: 200, "contains p1": false, "contains B's patient": true });
        await db.query(`UPDATE memberships SET clinic_id = 'c1' WHERE staff_id = $1`, [mover.staffId]);
        const moved = await call(server, "GET", "/api/patients", mover.cookie);
        const movedIds = moved.status === 200 ? ids((moved.json as { patients: { id: string }[] }).patients) : [];
        expect(
          { status: moved.status, "contains p1": movedIds.includes("p1"), "contains B's patient": movedIds.includes(bPatient) },
          "(e) GET /api/patients as mover, right after its membership moves to c1",
        ).toEqual({ status: 200, "contains p1": true, "contains B's patient": false });
      }),
    ONE_SERVER_MS,
  );

  it(
    "G4: the handout page and its exercise and pain logging work with no cookie, a malformed or revoked cookie, or another clinic's valid cookie, in the token's clinic; an unknown token is still refused",
    () =>
      withCleanup(async (defer) => {
        // Done-when "the handout still works signed out" (D9). Green on
        // main by design: it guards existing behaviour.
        const db = await fixtureDb(defer, "g4");
        const server = await startOn(db, defer);

        // A c1 session for p1 with one selected exercise, as admin (as R6 does).
        const token = `tok_g4_${randomBytes(6).toString("hex")}`;
        const sessionId = "s_g4";
        await db.query(
          `INSERT INTO sessions(id, "patientId", date, selected, "handoutToken", "createdAt", "updatedAt", clinic_id)
           VALUES ($1, 'p1', '2026-12-01', $2, $3, $4, $4, 'c1')`,
          [
            sessionId,
            JSON.stringify({ "back-bridge": { ar: "تمرين", en: "Bridge", desc: "", url: "", source: "case" } }),
            token,
            CREATED_AT,
          ],
        );

        // Every session first, then the revocation.
        const revoked = await signIn(server.base, db, { clinicId: "c1" });
        const b = await signIn(server.base, db, { clinicId: "c2" });
        await db.query(`UPDATE auth_sessions SET revoked_at = now() WHERE staff_id = $1`, [revoked.staffId]);

        const cookies: Refused[] = [
          { label: "NONE", cookie: null },
          { label: "MALFORMED", cookie: "mada_session=abc" },
          { label: "REVOKED", cookie: revoked.cookie },
          { label: "B's VALID (c2)", cookie: b.cookie },
        ];
        const logged = (a: Answer) => {
          const json = a.json as Record<string, unknown> | undefined;
          return {
            status: a.status,
            keys: json ? Object.keys(json).sort() : null,
            ok: json?.ok ?? null,
            "day is YYYY-MM-DD": typeof json?.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(json.day),
          };
        };
        const LOGGED = { status: 200, keys: ["day", "ok"], ok: true, "day is YYYY-MM-DD": true };

        const s = steps();
        for (const { label, cookie } of cookies) {
          const page = await call(server, "GET", `/h/${token}`, cookie);
          s.note(
            `GET /h/<token> with ${label}`,
            { status: page.status, "shows p1": page.text.includes(P1_NAME), "shows the bad-link message": page.text.includes(BAD_LINK) },
            { status: 200, "shows p1": true, "shows the bad-link message": false },
          );
          s.note(
            `POST /api/handout/<token>/log {exIdx:0,done:true} with ${label}`,
            logged(await call(server, "POST", `/api/handout/${token}/log`, cookie, { exIdx: 0, done: true })),
            LOGGED,
          );
          s.note(
            `POST /api/handout/<token>/log {pain:4} with ${label}`,
            logged(await call(server, "POST", `/api/handout/${token}/log`, cookie, { pain: 4 })),
            LOGGED,
          );
        }
        const clinics = async (table: string) =>
          (await db.query(`SELECT DISTINCT clinic_id FROM ${table} WHERE "sessionId" = $1 ORDER BY 1`, [sessionId])).map(
            (r) => r.clinic_id,
          );
        s.note("clinics of the session's adherence rows", await clinics("adherence"), ["c1"]);
        s.note("clinics of the session's pain_logs rows", await clinics("pain_logs"), ["c1"]);

        const unknownPage = await call(server, "GET", "/h/nope", null);
        s.note(
          "GET /h/nope, no cookie",
          { status: unknownPage.status, "shows the bad-link message": unknownPage.text.includes(BAD_LINK) },
          { status: 200, "shows the bad-link message": true },
        );
        s.note(
          "POST /api/handout/nope/log, no cookie",
          told(await call(server, "POST", "/api/handout/nope/log", null, { exIdx: 0 })),
          { status: 404, body: '{"error":"not_found"}' },
        );
        s.verify();
      }),
    ONE_SERVER_MS,
  );

  it(
    "G5: the sidebar shows the signed-in clinic's name from clinics, and a rename shows on the next load",
    () =>
      withCleanup(async (defer) => {
        // Done-when "the hardcoded clinic is removed" (D6).
        // On main B's /dashboard lacks the c2 name.
        const db = await fixtureDb(defer, "g5");
        const server = await startOn(db, defer);
        const b = await signIn(server.base, db, { clinicId: "c2" });
        const one = await signIn(server.base, db, { clinicId: "c1" });
        const RENAMED = "عيادة بعد التسمية";

        const s = steps();
        const first = await call(server, "GET", "/dashboard", b.cookie);
        s.note(
          "B (c2): GET /dashboard",
          { status: first.status, [`contains ${C2_NAME}`]: first.text.includes(C2_NAME), [`contains ${C1_NAME}`]: first.text.includes(C1_NAME) },
          { status: 200, [`contains ${C2_NAME}`]: true, [`contains ${C1_NAME}`]: false },
        );
        const c1Page = await call(server, "GET", "/dashboard", one.cookie);
        s.note(
          "c1: GET /dashboard",
          { status: c1Page.status, [`contains ${C1_NAME}`]: c1Page.text.includes(C1_NAME) },
          { status: 200, [`contains ${C1_NAME}`]: true },
        );
        await db.query(`UPDATE clinics SET name = $1 WHERE id = 'c2'`, [RENAMED]);
        const again = await call(server, "GET", "/dashboard", b.cookie);
        s.note(
          "B (c2): GET /dashboard after c2 is renamed",
          { status: again.status, [`contains ${RENAMED}`]: again.text.includes(RENAMED), [`contains ${C2_NAME}`]: again.text.includes(C2_NAME) },
          { status: 200, [`contains ${RENAMED}`]: true, [`contains ${C2_NAME}`]: false },
        );
        s.verify();
      }),
    ONE_SERVER_MS,
  );

  it(
    "G6: no source file under app/, lib/ or components/, nor proxy.ts, names MADA_CLINIC_ID or the hardcoded clinic name",
    () => {
      // Done-when "MADA_CLINIC_ID and the hardcoded clinic are removed".
      // On main lib/server/clinic.ts names MADA_CLINIC_ID and lib/config.ts
      // holds the name.
      const sources = (dir: string): string[] => {
        const out: string[] = [];
        for (const entry of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
          const rel = `${dir}/${entry.name}`;
          if (entry.isDirectory()) out.push(...sources(rel));
          else if (entry.isFile() && /\.tsx?$/.test(entry.name)) out.push(rel);
        }
        return out;
      };
      const files = [...sources("app"), ...sources("lib"), ...sources("components"), "proxy.ts"].sort();
      expect(files.length, "source files read").toBeGreaterThan(20);
      const found: string[] = [];
      for (const file of files) {
        const src = readFileSync(path.join(ROOT, file), "utf8");
        for (const needle of ["MADA_CLINIC_ID", C1_NAME]) {
          if (src.includes(needle)) found.push(`${file}: ${needle}`);
        }
      }
      expect(found).toEqual([]);
    },
    30_000,
  );
});
