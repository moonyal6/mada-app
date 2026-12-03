import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { buildPackage } from "@/lib/buildPackage";
import { therapistOf } from "@/lib/therapist";
import {
  SERVER_START_MS,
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

// W1–W7 of #48 (sessions belong to the signed-in therapist), written before
// the implementation, in a separate session, from the approved spec (v2).
// PR 48-0 ships them with no app code and no migration, so W1, W2, W3, W4, W5
// and W7 are red on main by design, until 48a merges. W6 guards how old
// sessions display, which must not change. Its PATCH of a finished row is
// refused with 409 not_draft since #27 (before #27 it answered 200 with the
// row unchanged).
//
// What each does on main:
//  - W1: A's create response has therapistName "", not A's name. It fails
//    on the response, before any SQL.
//  - W2: the create response has therapistName "د. سلمى الحربي" (the body
//    wins). It fails on the response, before any SQL.
//  - W3: the /h page shows the fallback name, not A's.
//  - W4: A's name is absent from /dashboard: the sidebar shows the
//    mada_therapist cookie's "د. خالد العمري".
//  - W5: components/layout/TherapistPicker.tsx exists.
//  - W6: the display checks pass: therapistOf falls back to the old name.
//    The PATCH of the finished sl1 expects 409 not_draft since #27 (before
//    #27 it answered 200 with the row unchanged).
//  - W7: (a)'s 0001–0006 control passes, then reading
//    migrations/0007_session_staff.sql throws ENOENT.
//
// The tests import two pure app modules, therapistOf and buildPackage (D8):
// the report, the seal line and the handout card render client-side through
// therapistOf, which HTTP can't see. Everything else goes through HTTP or
// SQL (W5 reads files as text).
//
// W1–W4 each start one server on their own copy of a database migrated once
// in this file (the pg-gate pattern), with RAILWAY_ENVIRONMENT_NAME and
// SENTRY_DEBUG_ROUTE set to empty strings (which win over any env file) and
// no MADA_CLINIC_ID. W6 starts one on a legacy database it builds itself.
// Every request sets its own X-Real-IP and sends no Origin. Accounts are
// signed in with the harness's `signIn` and renamed as admin.
//
// Wherever a test checks an HTTP response and SQL that names staff_id, the
// response is asserted first, so on main the failure is the response value,
// never 42703 (no such column).
//
// The database and request helpers follow pg-gate.test.ts; W7's follow A7 in
// pg-auth-sessions.test.ts. Nothing is shared.

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** One server on a template copy: the first test in a run also pays for the migrating server start. */
const ONE_SERVER_MS = 2 * SERVER_START_MS + 120_000;
/** A test with no server. */
const NO_SERVER_MS = 120_000;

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

/* ─── Names ────────────────────────────────────────────────────────────── */

/**
 * The name sessions with an empty "therapistName" displayed before #48. The
 * bytes are those of lib/config.ts:9 on main at 42b1f8f.
 */
const FALLBACK = "د. عبدالرحمن التركي";
/** What the harness's `signIn` names every account. */
const HARNESS_NAME = "حساب اختبار";
/** Account A, c1 owner, after the admin rename. */
const A_NAME = "د. ريم القحطاني";
/** Account B, c1 therapist, after the admin rename. */
const B_NAME = "أخصائي ماجد الشهري";
/** A's name after the second rename (W3, W4). */
const A_RENAMED = "د. ريم ق. الجديد";
/** The name in the mada_therapist cookie (W2, W4). */
const COOKIE_NAME = "د. خالد العمري";
/** The name in the request body (W2). */
const BODY_NAME = "د. سلمى الحربي";
/** A name typed on a session before #48 (W6, W7). */
const TYPED_NAME = "د. سارة المطيري";

const C1_NAME = "عيادة العلاج الطبيعي";
const SIGN_OUT = "تسجيل الخروج";

/** The mada_therapist cookie the removed picker wrote, naming COOKIE_NAME. */
const THERAPIST_COOKIE = `mada_therapist=${encodeURIComponent(COOKIE_NAME)}`;

/** HTML with every `<!-- -->` (React's text-node separator) removed. */
const strip = (html: string) => html.replaceAll("<!-- -->", "");

/** The handout page's closing line, naming the session's therapist. */
const handoutLine = (name: string) => `خطة علاجك من ${name} — راجِع`;

/** The package's therapist line. */
const packageLine = (name: string) => `- الطبيب المعالج: ${name}`;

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

/** One test's database: a template copy (c1 with p1, p2 and p3), dropped by `defer`. */
async function fixtureDb(defer: Defer, tag: string): Promise<Db> {
  const db = await copyOf(await migratedTemplate(), tag);
  defer(db.drop);
  return db;
}

/* ─── The server ───────────────────────────────────────────────────────── */

/**
 * `next start` on `db` as the app role, with the database's owner URL, an
 * empty Railway environment name and an empty SENTRY_DEBUG_ROUTE (both win
 * over any env file), and no MADA_CLINIC_ID. Stopped, and its data directory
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
  return { status: res.status, text, json, contentType };
}

/** A fresh X-Real-IP for each request: no two requests share an address. */
let ipCount = 0;
function nextIp(): Record<string, string> {
  ipCount++;
  return { "X-Real-IP": `10.48.${Math.floor(ipCount / 250)}.${(ipCount % 250) + 1}` };
}

/** A Cookie header for a cookie string, or none. */
const cookieHeader = (cookie: string | null): Record<string, string> => (cookie === null ? {} : { Cookie: cookie });

/** One request with a fresh address, the given cookie (or none), no Origin, and an optional JSON body. */
const call = (server: Server, method: string, urlPath: string, cookie: string | null, body?: unknown) =>
  send(server.base, method, urlPath, {
    headers: { ...nextIp(), ...cookieHeader(cookie) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

/** An answer's status and body text. A long body (an HTML page) is cut short. */
const told = (a: Answer) => ({ status: a.status, body: a.text.length > 300 ? `${a.text.slice(0, 300)}…` : a.text });
const isHtml = (a: Answer) => (a.contentType ?? "").includes("text/html");

/* ─── Accounts and sessions ────────────────────────────────────────────── */

type Account = { cookie: string; staffId: string };

/** Renames an account as admin. */
const rename = (db: Db, staffId: string, name: string) => db.query(`UPDATE staff SET name = $1 WHERE id = $2`, [name, staffId]);

/**
 * A (c1 owner) and B (c1 therapist), signed in with the harness's `signIn`,
 * then renamed as admin to A_NAME and B_NAME.
 */
async function accounts(server: Server, db: Db): Promise<{ A: Account; B: Account }> {
  const a = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
  const b = await signIn(server.base, db, { clinicId: "c1", role: "therapist" });
  await rename(db, a.staffId, A_NAME);
  await rename(db, b.staffId, B_NAME);
  return { A: { cookie: a.cookie, staffId: a.staffId }, B: { cookie: b.cookie, staffId: b.staffId } };
}

type Pkg = Parameters<typeof buildPackage>;
type ApiSession = Pkg[1];
type ApiPatient = Pkg[0];

/** POST /api/sessions; the answer, and the session when it is a 201. */
async function create(server: Server, cookie: string, body: unknown) {
  const a = await call(server, "POST", "/api/sessions", cookie, body);
  const session = a.status === 201 ? (a.json as { session: ApiSession }).session : null;
  return { a, session };
}

/** A session's name and staff_id, in SQL, as admin. */
async function stored(db: Db, id: string) {
  const rows = await db.query(`SELECT "therapistName", staff_id FROM sessions WHERE id = $1`, [id]);
  return rows.map((r) => ({ therapistName: r.therapistName, staff_id: r.staff_id }));
}

/**
 * GET /api/sessions/<id> as `cookie`, put through therapistOf and
 * buildPackage: the status, therapistOf's name, and whether the package has
 * each line asked about.
 */
async function viewed(server: Server, cookie: string, id: string, lines: Record<string, string>) {
  const a = await call(server, "GET", `/api/sessions/${id}`, cookie);
  if (a.status !== 200) return { status: a.status, body: told(a).body };
  const { session, patient } = a.json as { session: ApiSession; patient: ApiPatient };
  const pkg = buildPackage(patient, session);
  return {
    status: a.status,
    therapistOf: therapistOf(session),
    ...Object.fromEntries(Object.entries(lines).map(([label, line]) => [label, pkg.includes(line)])),
  };
}

/** GET /h/<token> with no cookie: the status, and whether the stripped page contains each text asked about. */
async function handoutPage(server: Server, token: string, texts: Record<string, string>) {
  const a = await call(server, "GET", `/h/${token}`, null);
  const html = strip(a.text);
  return {
    status: a.status,
    ...Object.fromEntries(Object.entries(texts).map(([label, text]) => [label, html.includes(text)])),
  };
}

/** The stripped inner text of every `<a>` whose href is exactly "/signout". */
function signOutLinks(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)) {
    if (/\shref="\/signout"/.test(` ${m[1]}`)) out.push(strip(m[2]));
  }
  return out;
}

/* ─── W7: applying migrations as a chosen owner (A7's helpers) ─────────── */

/** `url` with another role as its user. Trust auth locally and in CI, so no password. */
function asRole(url: string, role: string) {
  const u = new URL(url);
  u.username = role;
  u.password = "";
  return u.href;
}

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

/* ─── Source files ─────────────────────────────────────────────────────── */

/** Every .ts and .tsx file under `dir`, as paths relative to the repo root with `/` separators. */
function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...sources(rel));
    else if (entry.isFile() && /\.tsx?$/.test(entry.name)) out.push(rel);
  }
  return out;
}

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("sessions belong to the signed-in therapist (#48)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "W1: a new session is stamped with its creator's account name and staff_id: A's for A, B's for B",
    () =>
      withCleanup(async (defer) => {
        // Done-when "reports and handouts of new sessions show the signed-in
        // therapist's name" (D1, D2).
        // On main A's create response has therapistName "", not A's name: it
        // fails on the response, before any SQL.
        const db = await fixtureDb(defer, "w1");
        const server = await startOn(db, defer);
        const { A, B } = await accounts(server, db);

        const a = await create(server, A.cookie, { patientId: "p1" });
        expect(
          { status: a.a.status, therapistName: a.session?.therapistName },
          `A: POST /api/sessions ${JSON.stringify(told(a.a))}`,
        ).toEqual({ status: 201, therapistName: A_NAME });
        const b = await create(server, B.cookie, { patientId: "p2" });
        expect(
          { status: b.a.status, therapistName: b.session?.therapistName },
          `B: POST /api/sessions ${JSON.stringify(told(b.a))}`,
        ).toEqual({ status: 201, therapistName: B_NAME });

        // Only now, SQL that names staff_id.
        expect(
          { "A's session": await stored(db, a.session!.id), "B's session": await stored(db, b.session!.id) },
          "the rows, in SQL",
        ).toEqual({
          "A's session": [{ therapistName: A_NAME, staff_id: A.staffId }],
          "B's session": [{ therapistName: B_NAME, staff_id: B.staffId }],
        });
      }),
    ONE_SERVER_MS,
  );

  it(
    "W2: neither the body's therapistName, staffId or staff_id nor the mada_therapist cookie sets a session's therapist, and PATCH from the creator or another account changes neither the name nor staff_id",
    () =>
      withCleanup(async (defer) => {
        // Done-when "a request can't set another therapist on a session" (D3).
        // On main the create response has therapistName "د. سلمى الحربي"
        // (the body wins): it fails on the response, before any SQL.
        const db = await fixtureDb(defer, "w2");
        const server = await startOn(db, defer);
        const { A, B } = await accounts(server, db);
        const spoof = { therapistName: BODY_NAME, staffId: B.staffId, staff_id: B.staffId };

        const made = await create(server, `${A.cookie}; ${THERAPIST_COOKIE}`, { patientId: "p3", ...spoof });
        expect(
          { status: made.a.status, therapistName: made.session?.therapistName },
          `A with the mada_therapist cookie: POST /api/sessions with a body name, staffId and staff_id ${JSON.stringify(told(made.a))}`,
        ).toEqual({ status: 201, therapistName: A_NAME });
        const id = made.session!.id;

        // Only now, SQL that names staff_id.
        expect(await stored(db, id), "the new row, in SQL").toEqual([{ therapistName: A_NAME, staff_id: A.staffId }]);

        for (const [who, account] of [
          ["A", A],
          ["B", B],
        ] as const) {
          const patched = await call(server, "PATCH", `/api/sessions/${id}`, account.cookie, { ...spoof, dialogue: "نص W2" });
          const session = patched.status === 200 ? (patched.json as { session: ApiSession }).session : null;
          expect(
            { status: patched.status, dialogue: session?.dialogue, therapistName: session?.therapistName },
            `${who}: PATCH /api/sessions/<id> ${JSON.stringify(told(patched))}`,
          ).toEqual({ status: 200, dialogue: "نص W2", therapistName: A_NAME });
          expect(await stored(db, id), `the row, in SQL, after ${who}'s PATCH`).toEqual([
            { therapistName: A_NAME, staff_id: A.staffId },
          ]);
        }
      }),
    ONE_SERVER_MS,
  );

  it(
    "W3: the handout page, therapistOf and the drafting package show the creator's name, for any viewer, and still after the creator is renamed",
    () =>
      withCleanup(async (defer) => {
        // Done-when "reports and handouts of new sessions show the signed-in
        // therapist's name" (D2: a snapshot, not a live join). No exercises:
        // the handout line renders without them.
        // On main the /h page shows the fallback name, not A's.
        const db = await fixtureDb(defer, "w3");
        const server = await startOn(db, defer);
        const { A, B } = await accounts(server, db);

        const made = await create(server, A.cookie, { patientId: "p1" });
        expect(made.a.status, `A: POST /api/sessions ${JSON.stringify(told(made.a))}`).toBe(201);
        const { id, handoutToken } = made.session!;

        const page = {
          [`contains "${handoutLine(A_NAME)}"`]: handoutLine(A_NAME),
          "contains FALLBACK": FALLBACK,
          "contains B's name": B_NAME,
        };
        const PAGE = {
          status: 200,
          [`contains "${handoutLine(A_NAME)}"`]: true,
          "contains FALLBACK": false,
          "contains B's name": false,
        };
        const lines = { [`package has "${packageLine(A_NAME)}"`]: packageLine(A_NAME) };
        const VIEWED = { status: 200, therapistOf: A_NAME, [`package has "${packageLine(A_NAME)}"`]: true };

        for (const when of ["before", "after"] as const) {
          if (when === "after") await rename(db, A.staffId, A_RENAMED);
          expect(await handoutPage(server, handoutToken, page), `GET /h/<token>, no cookie, ${when} A's rename`).toEqual(PAGE);
          expect(
            {
              "as A": await viewed(server, A.cookie, id, lines),
              "as B": await viewed(server, B.cookie, id, lines),
            },
            `GET /api/sessions/<id> through therapistOf and buildPackage, ${when} A's rename`,
          ).toEqual({ "as A": VIEWED, "as B": VIEWED });
        }
      }),
    ONE_SERVER_MS,
  );

  it(
    "W4: the sidebar shows the signed-in account's name, the clinic and a sign-out link, never the mada_therapist cookie or the picker, and a rename shows on the next load",
    () =>
      withCleanup(async (defer) => {
        // Done-when "the picker is gone" (D6).
        // On main A's name is absent: the sidebar shows the mada_therapist
        // cookie's "د. خالد العمري".
        const db = await fixtureDb(defer, "w4");
        const server = await startOn(db, defer);
        const { A, B } = await accounts(server, db);
        const aCookie = `${A.cookie}; ${THERAPIST_COOKIE}`;

        const dashboard = async (cookie: string, names: Record<string, string>) => {
          const a = await call(server, "GET", "/dashboard", cookie);
          const html = strip(a.text);
          return {
            status: a.status,
            "text/html": isHtml(a),
            ...Object.fromEntries(Object.entries(names).map(([label, text]) => [label, html.includes(text)])),
            [`stripped text of each <a href="/signout">`]: signOutLinks(a.text),
          };
        };
        const absent = {
          "contains the cookie's name": COOKIE_NAME,
          "contains اختيار المعالج": "اختيار المعالج",
          "contains من يستخدم هذا الجهاز": "من يستخدم هذا الجهاز",
          "contains FALLBACK": FALLBACK,
        };
        const NONE_OF_THEM = Object.fromEntries(Object.keys(absent).map((label) => [label, false]));

        expect(
          await dashboard(aCookie, { "contains A's name": A_NAME, "contains the clinic's name": C1_NAME, ...absent }),
          "A, with the mada_therapist cookie: GET /dashboard",
        ).toEqual({
          status: 200,
          "text/html": true,
          "contains A's name": true,
          "contains the clinic's name": true,
          ...NONE_OF_THEM,
          [`stripped text of each <a href="/signout">`]: [SIGN_OUT],
        });

        expect(
          await dashboard(B.cookie, { "contains B's name": B_NAME, "contains A's name": A_NAME }),
          "B: GET /dashboard",
        ).toEqual({
          status: 200,
          "text/html": true,
          "contains B's name": true,
          "contains A's name": false,
          [`stripped text of each <a href="/signout">`]: [SIGN_OUT],
        });

        await rename(db, A.staffId, A_RENAMED);
        expect(
          await dashboard(aCookie, { "contains A's new name": A_RENAMED }),
          "A, with the mada_therapist cookie: GET /dashboard after A's rename",
        ).toEqual({
          status: 200,
          "text/html": true,
          "contains A's new name": true,
          [`stripped text of each <a href="/signout">`]: [SIGN_OUT],
        });
      }),
    ONE_SERVER_MS,
  );

  it(
    "W5: the picker, lib/config.ts, the cookie and list identifiers and the fallback name are gone from every source file under app/, lib/ and components/, and proxy.ts",
    () => {
      // Done-when "the picker is gone" (D4, D6).
      // On main components/layout/TherapistPicker.tsx exists.
      const files = [...sources("app"), ...sources("lib"), ...sources("components"), "proxy.ts"].sort();
      expect(files.length, "source files read").toBeGreaterThan(20);
      const needles: [string, RegExp][] = [
        ["mada_therapist", /mada_therapist/],
        ["TherapistPicker", /TherapistPicker/],
        ["THERAPIST_COOKIE", /THERAPIST_COOKIE/],
        ["THERAPIST_LIST_KEY", /THERAPIST_LIST_KEY/],
        ["/\\bCLINIC\\b/", /\bCLINIC\b/],
        ["عبدالرحمن التركي", /عبدالرحمن التركي/],
      ];
      const found: string[] = [];
      for (const file of files) {
        const src = readFileSync(path.join(ROOT, file), "utf8");
        for (const [label, needle] of needles) {
          if (needle.test(src)) found.push(`${file}: ${label}`);
        }
      }
      expect({
        "components/layout/TherapistPicker.tsx exists": existsSync(path.join(ROOT, "components/layout/TherapistPicker.tsx")),
        "lib/config.ts exists": existsSync(path.join(ROOT, "lib/config.ts")),
        "files naming the picker, the cookie, the list, CLINIC or the fallback name": found,
      }).toEqual({
        "components/layout/TherapistPicker.tsx exists": false,
        "lib/config.ts exists": false,
        "files naming the picker, the cookie, the list, CLINIC or the fallback name": [],
      });
    },
    30_000,
  );

  it(
    "W6: on a database migrated from 0001 alone, an empty therapistName still shows the fallback name and a typed one is unchanged, on the page, through therapistOf and in the package, never the signed-in account's, before and after a PATCH",
    () =>
      withCleanup(async (defer) => {
        // Done-when "old sessions display exactly as before" (D4). S2's
        // pattern: the state 8d9d6f0 left a database in.
        // The display checks hold because therapistOf falls back to FALLBACK.
        // THROWAWAY rows 10 and 11 of the spec prove they can fail.
        // #27 (T6, D14): sl1 and sl2 are finished, so the PATCH of sl1 is
        // refused with 409 {"error":"not_draft"} since #27 (before #27 it
        // answered 200 with the row unchanged).
        const db = await createTestDb();
        defer(db.drop);
        const conn = await db.connect();
        try {
          await conn.query(readMigration("0001_init.sql"));
          await conn.query(`CREATE TABLE schema_migrations(name text PRIMARY KEY, "appliedAt" text NOT NULL)`);
          await conn.query(`INSERT INTO schema_migrations(name, "appliedAt") VALUES ('0001_init.sql', '${CREATED_AT}')`);
        } finally {
          await conn.end();
        }
        // patients is not empty, so the seed doesn't run.
        await db.query(`INSERT INTO patients(id, name, "caseKey", "createdAt") VALUES ('pl1', 'مريض قديم', 'back', $1)`, [CREATED_AT]);
        const insertSession = (id: string, therapistName: string, token: string) =>
          db.query(
            `INSERT INTO sessions(id, "patientId", status, "therapistName", date, sealed, "sealDate", "handoutToken", "createdAt", "updatedAt", "finishedAt")
             VALUES ($1, 'pl1', 'final', $2, '2026-11-30', 1, '2026-11-30', $3, $4, $4, $4)`,
            [id, therapistName, token, CREATED_AT],
          );
        await insertSession("sl1", "", "tok_w6_empty");
        await insertSession("sl2", TYPED_NAME, "tok_w6_typed");

        const server = await startOn(db, defer);
        // The sign-in's first request migrates. The account keeps the
        // harness's name, HARNESS_NAME.
        const { cookie } = await signIn(server.base, db, { clinicId: "c1" });

        const cases = [
          { id: "sl1", token: "tok_w6_empty", shown: FALLBACK, label: "sl1 (empty)" },
          { id: "sl2", token: "tok_w6_typed", shown: TYPED_NAME, label: "sl2 (typed)" },
        ];
        const reads = async () => {
          const out: Record<string, unknown> = {};
          for (const c of cases) {
            out[`${c.label}: GET /h/<token>, no cookie`] = await handoutPage(server, c.token, {
              [`contains "${handoutLine(c.shown)}"`]: handoutLine(c.shown),
              "contains the account's name": HARNESS_NAME,
            });
            out[`${c.label}: GET /api/sessions/<id>`] = await viewed(server, cookie, c.id, {
              [`package has "${packageLine(c.shown)}"`]: packageLine(c.shown),
              "package has the account's name": HARNESS_NAME,
            });
          }
          const [{ therapistName }] = await db.query(`SELECT "therapistName" FROM sessions WHERE id = 'sl2'`);
          out["sl2's therapistName, in SQL"] = therapistName;
          return out;
        };
        const want: Record<string, unknown> = {};
        for (const c of cases) {
          want[`${c.label}: GET /h/<token>, no cookie`] = {
            status: 200,
            [`contains "${handoutLine(c.shown)}"`]: true,
            "contains the account's name": false,
          };
          want[`${c.label}: GET /api/sessions/<id>`] = {
            status: 200,
            therapistOf: c.shown,
            [`package has "${packageLine(c.shown)}"`]: true,
            "package has the account's name": false,
          };
        }
        want["sl2's therapistName, in SQL"] = TYPED_NAME;

        expect(await reads(), "before the PATCH").toEqual(want);
        // sl1 is a finished row, so since #27 (D14) the PATCH is refused
        // with 409 not_draft and writes nothing; the reads stay as they were.
        const patched = await call(server, "PATCH", "/api/sessions/sl1", cookie, { advice: "x" });
        expect(
          { status: patched.status, json: patched.json },
          `PATCH /api/sessions/sl1 ${JSON.stringify(told(patched))}`,
        ).toEqual({ status: 409, json: { error: "not_draft" } });
        expect(await reads(), "after the PATCH").toEqual(want);
      }),
    SERVER_START_MS + 120_000,
  );

  it(
    "W7: 0007_session_staff.sql refuses a migrating role that is neither superuser nor BYPASSRLS with P0001 and changes nothing, and under a BYPASSRLS owner it adds a nullable staff_id and backfills only the empty name",
    () =>
      withCleanup(async (defer) => {
        // No server. Under FORCE only a superuser or a BYPASSRLS owner sees
        // past the policies: with a plain owner the backfill would silently
        // update nothing. So 0007 must refuse such an owner (a), and with a
        // BYPASSRLS owner really backfill (b) (D4, D5).
        // On main the control in (a) passes, then reading
        // migrations/0007_session_staff.sql throws ENOENT.
        const before = [
          "0001_init.sql",
          "0002_clinics.sql",
          "0003_rls.sql",
          "0004_staff.sql",
          "0005_login_codes.sql",
          "0006_auth_sessions.sql",
        ];
        const staffMigration = "0007_session_staff.sql";
        const adminUrl = testDatabaseUrl();

        /** As admin: a c1 patient and its sessions, each with the given name. */
        const insertRows = async (db: TestDb, sessions: [string, string][]) => {
          await db.query(
            `INSERT INTO patients(id, name, "caseKey", "createdAt", clinic_id) VALUES ('pw7', 'مريض W7', 'back', $1, 'c1')`,
            [CREATED_AT],
          );
          for (const [id, therapistName] of sessions) {
            await db.query(
              `INSERT INTO sessions(id, "patientId", "therapistName", date, "handoutToken", "createdAt", "updatedAt", clinic_id)
               VALUES ($1, 'pw7', $2, '2026-11-30', $3, $4, $4, 'c1')`,
              [id, therapistName, `tok_${id}`, CREATED_AT],
            );
          }
        };
        const staffIdColumn = async (db: TestDb) =>
          (
            await db.query(
              `SELECT data_type, is_nullable FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'sessions' AND column_name = 'staff_id'`,
            )
          ).map((r) => ({ type: r.data_type, nullable: r.is_nullable }));
        const names = async (db: TestDb) =>
          Object.fromEntries(
            (await db.query(`SELECT id, "therapistName" FROM sessions ORDER BY id`)).map((r) => [r.id, r.therapistName]),
          );

        // (a) An owner that loses BYPASSRLS after 0006.
        const a = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(a.url, before), `(a) control: 0001–0006 as ${a.role}`).toEqual(applied(before));
        await insertRows(a.db, [["sw7_empty", ""]]);
        await runOn(adminUrl, `ALTER ROLE ${a.role} NOBYPASSRLS`);
        const staffSql = readMigration(staffMigration);
        const refused = await pgError(() => applyAs(a.url, staffSql));
        const message = refused?.message ?? "";
        expect(
          {
            code: refused?.code ?? null,
            "message matches /superuser/i": /superuser/i.test(message),
            "message matches /BYPASSRLS/i": /BYPASSRLS/i.test(message),
            "message contains the role's name": message.includes(a.role),
            "sessions.staff_id": await staffIdColumn(a.db),
            "the session's therapistName": await names(a.db),
          },
          `(a) ${staffMigration} as ${a.role}: ${refused === null ? "applied" : message}`,
        ).toEqual({
          code: "P0001",
          "message matches /superuser/i": true,
          "message matches /BYPASSRLS/i": true,
          "message contains the role's name": true,
          "sessions.staff_id": [],
          "the session's therapistName": { sw7_empty: "" },
        });

        // (b) A BYPASSRLS owner.
        const b = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(b.url, before), `(b) 0001–0006 as ${b.role}`).toEqual(applied(before));
        await insertRows(b.db, [
          ["sw7_empty", ""],
          ["sw7_typed", TYPED_NAME],
        ]);
        expect(await applyEach(b.url, [staffMigration]), `(b) ${staffMigration} as ${b.role}`).toEqual(applied([staffMigration]));
        expect(
          { "sessions.staff_id": await staffIdColumn(b.db), "each session's therapistName": await names(b.db) },
          `(b) after ${staffMigration}`,
        ).toEqual({
          "sessions.staff_id": [{ type: "text", nullable: "YES" }],
          "each session's therapistName": { sw7_empty: FALLBACK, sw7_typed: TYPED_NAME },
        });
      }),
    NO_SERVER_MS,
  );
});
