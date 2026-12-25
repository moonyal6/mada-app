import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { png } from "./logo-images";
import {
  APP_ROLE,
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

// T14–T21 of #271 (Clinic sign-up), through `next start`, written before the
// implementation, in a separate session, from the approved spec (v2). PR 271-0
// ships them with no migration and no app code, so every one is red on main by
// design, until 271a merges.
//
// What each does on main: the fixtures succeed (T20's include c1's own data,
// and its owner's control calls run before anything is signed up), then the
// first request to /api/auth/signup/code or /api/auth/signup answers 404 (no
// such route).
//
// The only app code imported is TERMS_VERSION, by a computed path and only
// where a completion is sent, so on main each test fails on its own request.
//
// "The code for X" is read from the last `[login-code] to=X code=<8 digits>`
// line of the server's log. Time is never slept through. The helpers follow the
// ones in pg-login-api.test.ts and pg-signin-api.test.ts, and nothing is
// shared.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TERMS_MODULE = path.join(ROOT, "lib", "terms.ts");
const terms = async () => ((await import(/* @vite-ignore */ TERMS_MODULE)) as { TERMS_VERSION: string }).TERMS_VERSION;

/** One server on a template copy: the first test in a run also pays for the migrating server start. */
const ONE_SERVER_MS = 2 * SERVER_START_MS + 60_000;

const NOW = "2026-12-01T09:00:00.000Z";
const COOKIE = "mada_session";
const CODE_ROUTE = "/api/auth/signup/code";
const SIGNUP_ROUTE = "/api/auth/signup";

/** U+200F, written as a code point: no invisible character in this file. */
const RLM = String.fromCodePoint(0x200f);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Row = Record<string, unknown>;
type Defer = (cleanup: () => unknown) => void;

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

async function runOn(connectionString: string, sql: string, params?: unknown[]): Promise<Row[]> {
  const client = new pg.Client({ connectionString, statement_timeout: 30_000 });
  await client.connect();
  try {
    return (await client.query(sql, params)).rows as Row[];
  } finally {
    await client.end();
  }
}

/** The one database a server migrates in this file; every test's database is a copy of it. */
let template: Promise<TestDb> | undefined;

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

async function migratedDb(defer: Defer, tag: string): Promise<Db> {
  const db = await migratedTemplate();
  const admin = testDatabaseUrl();
  const name = `${db.name}_${tag}`;
  for (let tries = 0; ; tries++) {
    try {
      await runOn(admin, `CREATE DATABASE ${name} TEMPLATE ${db.name}`);
      break;
    } catch (e) {
      if ((e as { code?: string }).code !== "55006" || tries >= 20) throw e;
      await sleep(250);
    }
  }
  defer(() => runOn(admin, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
  const withName = (url: string) => {
    const u = new URL(url);
    u.pathname = `/${name}`;
    return u.href;
  };
  const ownerUrl = withName(db.ownerUrl);
  return { name, url: withName(db.url), ownerUrl, query: (sql, params) => runOn(ownerUrl, sql, params) };
}

async function rowCount(db: Db, sql: string, params: unknown[] = []): Promise<number> {
  const [row] = await db.query(`SELECT count(*)::int AS n FROM ${sql}`, params);
  return row.n as number;
}

type Snapshot = Record<string, string[]>;

/** Every row of every table in `public`, as text. */
async function snapshot(db: Db): Promise<Snapshot> {
  const tables = await db.query(
    `SELECT table_name AS name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`,
  );
  const out: Snapshot = {};
  for (const { name } of tables) {
    out[name as string] = (await db.query(`SELECT t::text AS r FROM public."${name}" t ORDER BY 1`)).map((r) => r.r as string);
  }
  return out;
}

/** The tables whose rows differ, with how many rows each gained and lost. */
function changes(before: Snapshot, after: Snapshot) {
  const out: Record<string, { added: number; removed: number }> = {};
  for (const table of Object.keys({ ...before, ...after })) {
    const was = before[table] ?? [];
    const is = after[table] ?? [];
    const added = is.filter((r) => !was.includes(r)).length;
    const removed = was.filter((r) => !is.includes(r)).length;
    if (added || removed) out[table] = { added, removed };
  }
  return out;
}

/* ─── Accounts ─────────────────────────────────────────────────────────── */

async function insertAccount(
  db: Db,
  id: string,
  email: string,
  role: "owner" | "therapist" | null,
  { deactivated = false } = {},
) {
  await db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, $2, NULL, $3, $4)`, [
    id,
    "حساب قائم",
    email,
    NOW,
  ]);
  if (role === null) return;
  await db.query(
    `INSERT INTO memberships(staff_id, clinic_id, role, "createdAt", deactivated_at) VALUES ($1, 'c1', $2, $3, $4)`,
    [id, role, NOW, deactivated ? NOW : null],
  );
}

/* ─── The server ───────────────────────────────────────────────────────── */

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

type Answer = { status: number; text: string; headers: Record<string, string>; setCookies: string[] };

/** A fresh X-Real-IP for each request, unless a test names one. */
let ipCount = 0;
const nextIp = () => {
  ipCount++;
  return `10.71.${Math.floor(ipCount / 250)}.${(ipCount % 250) + 1}`;
};

type SendOptions = { body?: string; cookie?: string; ip?: string };

async function send(server: Server, method: string, urlPath: string, { body, cookie, ip }: SendOptions = {}): Promise<Answer> {
  const headers: Record<string, string> = { "X-Real-IP": ip ?? nextIp() };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie !== undefined) headers.cookie = cookie;
  let res: Response;
  try {
    res = await fetch(server.base + urlPath, {
      method,
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    throw new Error(`${method} ${urlPath} got no response within 20000 ms: ${(e as Error).message}`);
  }
  return {
    status: res.status,
    text: await res.text(),
    headers: Object.fromEntries(res.headers),
    setCookies: res.headers.getSetCookie(),
  };
}

const post = (server: Server, urlPath: string, body: unknown, options: Omit<SendOptions, "body"> = {}) =>
  send(server, "POST", urlPath, { ...options, body: JSON.stringify(body) });

const askCode = (server: Server, email: unknown, options: Omit<SendOptions, "body"> = {}) =>
  post(server, CODE_ROUTE, { email }, options);

const CLINIC_NAME = "عيادة النور الجديدة";
const OWNER_NAME = "ريم الدوسري الجديدة";

/** A completion's body; `over` replaces or (with undefined) removes a field. */
async function fields(email: string, code: string, over: Row = {}): Promise<Row> {
  return { email, code, clinicName: CLINIC_NAME, ownerName: OWNER_NAME, termsVersion: await terms(), ...over };
}

const completeWith = (server: Server, body: Row, options: Omit<SendOptions, "body"> = {}) =>
  post(server, SIGNUP_ROUTE, body, options);

const told = (a: Answer) => ({ status: a.status, body: a.text.length > 200 ? `${a.text.slice(0, 200)}…` : a.text });
const OK = { status: 200, body: '{"ok":true}' };
const refusal = (status: number, error: string) => ({ status, body: `{"error":"${error}"}` });
/** Everything an answer says but the time. */
const whole = (a: Answer) => ({
  status: a.status,
  body: a.text,
  headers: Object.fromEntries(Object.entries(a.headers).filter(([k]) => k !== "date")),
  setCookies: a.setCookies,
});

/* ─── Cookies and the log ──────────────────────────────────────────────── */

/** The one mada_session cookie an answer sets: its token and its attributes, names lower-cased. */
function sessionCookie(a: Answer): { token: string; attrs: Record<string, string> } {
  const own = a.setCookies.filter((h) => h.startsWith(`${COOKIE}=`));
  expect(own, `one ${COOKIE} Set-Cookie in ${a.status} ${a.text.slice(0, 100)}`).toHaveLength(1);
  const [pair, ...rest] = own[0].split(";");
  const attrs = Object.fromEntries(
    rest.map((p) => {
      const [k, ...v] = p.trim().split("=");
      return [k.toLowerCase(), v.join("=")];
    }),
  );
  return { token: pair.slice(COOKIE.length + 1), attrs };
}

const logLines = (server: Server) => server.log().split(/\r?\n/);
const senderLines = (server: Server) => logLines(server).filter((line) => line.includes("[login-code]"));
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** "The code for X": polled for up to 5 seconds, until there are `count` such lines. */
async function codeFor(server: Server, to: string, count = 1): Promise<string> {
  const pattern = new RegExp(`^\\[login-code\\] to=${escapeRegExp(to)} code=(\\d{8})$`);
  const deadline = Date.now() + 5000;
  for (;;) {
    const found = logLines(server)
      .map((line) => pattern.exec(line))
      .filter((m): m is RegExpExecArray => m !== null);
    if (found.length >= count) return found[found.length - 1][1];
    if (Date.now() > deadline) {
      throw new Error(`no code line number ${count} for ${to} after 5 s. Sender lines: ${JSON.stringify(senderLines(server))}`);
    }
    await sleep(50);
  }
}

/** Asks for a code, which must be answered 200, and reads it from the log. */
async function newCodeFor(server: Server, email: string): Promise<string> {
  const before = senderLines(server).filter((l) => l.includes(`to=${email} `)).length;
  expect(told(await askCode(server, email)), `POST ${CODE_ROUTE} for ${email}`).toEqual(OK);
  return codeFor(server, email, before + 1);
}

const codeOtherThan = (code: string) => (code === "00000000" ? "00000001" : "00000000");

const signedInAs = async (server: Server, token: string) => {
  const a = await send(server, "GET", "/api/auth/session", { cookie: `${COOKIE}=${token}` });
  return { status: a.status, body: a.status === 200 ? (JSON.parse(a.text) as Row) : a.text };
};

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("clinic sign-up through the two routes (#271)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "T14: a code from the log completes a sign-up that starts a session as the new clinic's owner, revokes the cookie sent with it, and the same email then signs in with a login code",
    () =>
      withCleanup(async (defer) => {
        const db = await migratedDb(defer, "t14");
        const server = await startOn(db, defer);
        const previous = await signIn(server.base, db, { clinicId: "c1" });

        const email = "new.owner@clinic.test";
        const code = await newCodeFor(server, email);
        const done = await completeWith(
          server,
          await fields("  New.Owner@Clinic.TEST ", code, {
            clinicName: `  ${RLM}${CLINIC_NAME}  `,
            ownerName: ` ${OWNER_NAME}${RLM} `,
          }),
          { cookie: previous.cookie },
        );
        expect(told(done)).toEqual(OK);
        const { token, attrs } = sessionCookie(done);
        expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect({ ...attrs, samesite: attrs.samesite?.toLowerCase() }).toEqual(
          expect.objectContaining({ path: "/", "max-age": "2592000", httponly: "", samesite: "lax" }),
        );
        expect(attrs.secure, "no Secure over plain http").toBeUndefined();
        expect(attrs.domain).toBeUndefined();

        const session = await signedInAs(server, token);
        expect(session.status).toBe(200);
        const who = session.body as { staffId: string; clinicId: string; role: string };
        expect(who.role).toBe("owner");
        expect(who.staffId).toMatch(/^u[0-9a-f]{12}$/);
        expect(who.clinicId).toMatch(/^c[0-9a-f]{12}$/);

        const [stored] = await db.query(
          `SELECT s.name AS owner, s.email, c.name AS clinic, t.version
           FROM staff s JOIN memberships m ON m.staff_id = s.id JOIN clinics c ON c.id = m.clinic_id
           JOIN terms_acceptances t ON t.staff_id = s.id AND t.clinic_id = c.id
           WHERE s.id = $1 AND c.id = $2`,
          [who.staffId, who.clinicId],
        );
        expect(stored).toEqual({ owner: OWNER_NAME, email, clinic: CLINIC_NAME, version: await terms() });

        expect((await signedInAs(server, previous.token)).status, "the cookie sent with the request").toBe(401);

        // A login code for the same email signs in to the same account.
        const lines = senderLines(server).filter((l) => l.includes(`to=${email} `)).length;
        expect(told(await post(server, "/api/auth/code", { identifier: email }))).toEqual(OK);
        const login = await post(server, "/api/auth/code/check", {
          identifier: email,
          code: await codeFor(server, email, lines + 1),
        });
        expect(told(login)).toEqual(OK);
        expect(await signedInAs(server, sessionCookie(login).token)).toEqual({ status: 200, body: who });

        // A second sign-up gets ids of its own.
        const other = "another.owner@clinic.test";
        const second = await completeWith(server, await fields(other, await newCodeFor(server, other)));
        expect(told(second)).toEqual(OK);
        const next = (await signedInAs(server, sessionCookie(second).token)).body as typeof who;
        expect(next.staffId).not.toBe(who.staffId);
        expect(next.clinicId).not.toBe(who.clinicId);
      }),
    ONE_SERVER_MS,
  );

  it(
    "T15: the code request and a completion answer the same whether the email is unused or held by an owner, a therapist, a deactivated therapist or an account with no membership",
    () =>
      withCleanup(async (defer) => {
        const db = await migratedDb(defer, "t15");
        await insertAccount(db, "own1", "owner@clinic.test", "owner");
        await insertAccount(db, "th1", "therapist@clinic.test", "therapist");
        await insertAccount(db, "th2", "left@clinic.test", "therapist", { deactivated: true });
        await insertAccount(db, "no1", "nomember@clinic.test", null);
        const server = await startOn(db, defer);
        const existing = ["owner@clinic.test", "therapist@clinic.test", "left@clinic.test", "nomember@clinic.test"];
        const emails = ["unused@clinic.test", ...existing];

        const requests: ReturnType<typeof whole>[] = [];
        const codes: Record<string, string> = {};
        for (const email of emails) {
          requests.push(whole(await askCode(server, email, { ip: "198.51.100.7" })));
          codes[email] = await codeFor(server, email);
        }
        expect({ status: requests[0].status, body: requests[0].body }).toEqual(OK);
        for (let i = 1; i < emails.length; i++) expect(requests[i], `code request for ${emails[i]}`).toEqual(requests[0]);
        for (const email of emails) {
          expect(senderLines(server).filter((l) => l.includes(`to=${email} `)), `sender lines for ${email}`).toHaveLength(1);
        }

        const wrong: ReturnType<typeof whole>[] = [];
        for (const email of emails) {
          wrong.push(whole(await completeWith(server, await fields(email, codeOtherThan(codes[email])), { ip: "198.51.100.7" })));
        }
        expect({ status: wrong[0].status, body: wrong[0].body }).toEqual(refusal(401, "invalid_code"));
        expect(wrong[0].setCookies).toEqual([]);
        for (let i = 1; i < emails.length; i++) expect(wrong[i], `wrong code for ${emails[i]}`).toEqual(wrong[0]);

        for (const email of existing) {
          const right = whole(await completeWith(server, await fields(email, codes[email]), { ip: "198.51.100.7" }));
          expect(right, `correct code for ${email}`).toEqual(wrong[0]);
        }
      }),
    ONE_SERVER_MS,
  );

  it(
    "T16: each invalid field has its own answer whatever the code, before the database, and the code still works; GET is 405",
    () =>
      withCleanup(async (defer) => {
        const db = await migratedDb(defer, "t16");
        const server = await startOn(db, defer);
        const email = "order@clinic.test";
        const code = await newCodeFor(server, email);
        const tables = async () => ({
          signup_codes: (await db.query(`SELECT t::text AS r FROM signup_codes t ORDER BY 1`)).map((r) => r.r),
          login_events: (await db.query(`SELECT t::text AS r FROM login_events t ORDER BY 1`)).map((r) => r.r),
        });
        const before = await tables();

        const control = `a${String.fromCodePoint(7)}b`;
        const cases: [label: string, over: Row, want: ReturnType<typeof refusal>][] = [
          ["no clinic name", { clinicName: undefined }, refusal(400, "invalid_clinic_name")],
          ["a clinic name of 101 code points", { clinicName: "س".repeat(101) }, refusal(400, "invalid_clinic_name")],
          ["a control character in the clinic name", { clinicName: control }, refusal(400, "invalid_clinic_name")],
          ["no owner name", { ownerName: undefined }, refusal(400, "invalid_owner_name")],
          ["an owner name of 101 code points", { ownerName: "س".repeat(101) }, refusal(400, "invalid_owner_name")],
          ["a control character in the owner name", { ownerName: control }, refusal(400, "invalid_owner_name")],
          ["no terms version", { termsVersion: undefined }, refusal(409, "terms_outdated")],
          ["a stale terms version", { termsVersion: `${await terms()}-old` }, refusal(409, "terms_outdated")],
          ["a phone as the email", { email: "+966500000001" }, refusal(400, "invalid_email")],
        ];

        const got: Record<string, unknown> = {};
        const want: Record<string, unknown> = {};
        const answers = async (label: string, sent: Promise<Answer>, expected: ReturnType<typeof refusal>) => {
          got[label] = told(await sent);
          want[label] = expected;
        };
        for (const [label, over, expected] of cases) {
          for (const [which, value] of [
            ["right", code],
            ["wrong", codeOtherThan(code)],
          ]) {
            await answers(`${label}, ${which} code`, completeWith(server, await fields(email, value, over)), expected);
          }
        }
        await answers("a code of 4 digits", completeWith(server, await fields(email, "1234")), refusal(400, "invalid_code_format"));
        for (const [which, value] of [
          ["right", code],
          ["wrong", codeOtherThan(code)],
        ]) {
          const broken = JSON.stringify(await fields(email, value)).slice(0, -1);
          await answers(`bad JSON, ${which} code`, send(server, "POST", SIGNUP_ROUTE, { body: broken }), refusal(400, "invalid_json"));
        }
        await answers("code request: bad JSON", send(server, "POST", CODE_ROUTE, { body: "{" }), refusal(400, "invalid_json"));
        await answers("code request: a phone", askCode(server, "+966500000001"), refusal(400, "invalid_email"));
        expect(got).toEqual(want);
        expect(await tables(), "signup_codes and login_events").toEqual(before);

        expect(told(await completeWith(server, await fields(email, code))), "the correct request").toEqual(OK);
        expect({
          [CODE_ROUTE]: (await send(server, "GET", CODE_ROUTE)).status,
          [SIGNUP_ROUTE]: (await send(server, "GET", SIGNUP_ROUTE)).status,
        }).toEqual({ [CODE_ROUTE]: 405, [SIGNUP_ROUTE]: 405 });
      }),
    ONE_SERVER_MS,
  );

  it(
    "T17: a completion submitted twice, one after the other or together, creates one clinic, one account, one terms record and one session",
    () =>
      withCleanup(async (defer) => {
        const db = await migratedDb(defer, "t17");
        const server = await startOn(db, defer);

        const made = async (email: string) => {
          const [row] = await db.query(
            `SELECT (SELECT count(*)::int FROM staff WHERE email = $1) AS accounts,
                    (SELECT count(*)::int FROM memberships m JOIN staff s ON s.id = m.staff_id WHERE s.email = $1) AS clinics,
                    (SELECT count(*)::int FROM terms_acceptances t JOIN staff s ON s.id = t.staff_id WHERE s.email = $1) AS terms,
                    (SELECT count(*)::int FROM auth_sessions a JOIN staff s ON s.id = a.staff_id WHERE s.email = $1) AS sessions`,
            [email],
          );
          return row;
        };
        const ONE = { accounts: 1, clinics: 1, terms: 1, sessions: 1 };

        // One after the other.
        const first = "twice@clinic.test";
        const body = await fields(first, await newCodeFor(server, first));
        let clinics = await rowCount(db, "clinics");
        expect(told(await completeWith(server, body))).toEqual(OK);
        const again = await completeWith(server, body);
        expect(told(again)).toEqual(refusal(401, "invalid_code"));
        expect(again.setCookies).toEqual([]);
        expect(await made(first)).toEqual(ONE);
        expect((await rowCount(db, "clinics")) - clinics).toBe(1);

        // Together: an admin transaction holds the email's lock until both wait.
        const second = "together@clinic.test";
        const sent = await fields(second, await newCodeFor(server, second));
        clinics = await rowCount(db, "clinics");
        const holder = new pg.Client({ connectionString: db.ownerUrl });
        await holder.connect();
        let waiting = 0;
        let answers: Answer[] = [];
        try {
          await holder.query("BEGIN");
          await holder.query(`SELECT pg_advisory_xact_lock(6, hashtext($1))`, [second]);
          const running = Promise.allSettled([completeWith(server, sent), completeWith(server, sent)]);
          const deadline = Date.now() + 10_000;
          while (waiting < 2 && Date.now() < deadline) {
            await sleep(50);
            waiting = await rowCount(
              db,
              `pg_stat_activity WHERE datname = $1 AND usename = $2 AND wait_event_type = 'Lock'
               AND query LIKE '%signup_complete%'`,
              [db.name, APP_ROLE],
            );
          }
          await holder.query("COMMIT");
          answers = (await running).map((r) => {
            if (r.status === "rejected") throw r.reason;
            return r.value;
          });
        } finally {
          await holder.end();
        }
        expect(waiting, "requests seen waiting for the email's lock").toBe(2);
        expect(answers.map(told).sort((a, b) => a.status - b.status)).toEqual([OK, refusal(401, "invalid_code")]);
        expect(await made(second)).toEqual(ONE);
        expect((await rowCount(db, "clinics")) - clinics).toBe(1);
      }),
    ONE_SERVER_MS,
  );

  it(
    "T18: in production a code request is 503 and writes and logs nothing, a completion only records a failure, and a malformed email is still 400",
    () =>
      withCleanup(async (defer) => {
        const db = await migratedDb(defer, "t18");
        const server = await startOn(db, defer, "production");
        await migrate(server.base);
        const email = "prod@clinic.test";

        const before = await snapshot(db);
        expect(told(await askCode(server, email))).toEqual(refusal(503, "sender_unavailable"));
        expect(changes(before, await snapshot(db)), "after the code request").toEqual({});

        const done = await completeWith(server, await fields(email, "12345678"));
        expect(told(done)).toEqual(refusal(401, "invalid_code"));
        expect(done.setCookies).toEqual([]);
        expect(changes(before, await snapshot(db)), "after the completion").toEqual({ login_events: { added: 1, removed: 0 } });
        expect((await db.query(`SELECT kind, identifier FROM login_events`))).toEqual([
          { kind: "signup_failure", identifier: email },
        ]);

        expect(told(await askCode(server, "not-an-email"))).toEqual(refusal(400, "invalid_email"));
        await server.stop();
        expect(senderLines(server)).toEqual([]);
      }),
    ONE_SERVER_MS,
  );

  it(
    "T19: the caps reach HTTP as 429, per email and per X-Real-IP",
    () =>
      withCleanup(async (defer) => {
        const db = await migratedDb(defer, "t19");
        const server = await startOn(db, defer);

        const email = "capped@clinic.test";
        const statuses: number[] = [];
        for (let i = 0; i < 3; i++) statuses.push((await askCode(server, email)).status);
        expect(statuses).toEqual([200, 200, 200]);
        expect(told(await askCode(server, email))).toEqual(refusal(429, "too_many_requests"));

        const failed = "failed@clinic.test";
        const code = await newCodeFor(server, failed);
        for (let i = 0; i < 5; i++) {
          expect(told(await completeWith(server, await fields(failed, codeOtherThan(code))))).toEqual(
            refusal(401, "invalid_code"),
          );
        }
        expect(told(await completeWith(server, await fields(failed, code)))).toEqual(refusal(429, "too_many_attempts"));

        const busy = "198.51.100.20";
        const quiet = "198.51.100.21";
        const asked: number[] = [];
        for (let i = 0; i < 20; i++) asked.push((await askCode(server, `ask${i}@clinic.test`, { ip: busy })).status);
        expect(asked).toEqual(Array(20).fill(200));
        expect(told(await askCode(server, "ask20@clinic.test", { ip: busy }))).toEqual(refusal(429, "too_many_requests"));
        expect(told(await askCode(server, "ask21@clinic.test", { ip: quiet })), "another address").toEqual(OK);

        const tried: number[] = [];
        for (let i = 0; i < 20; i++) {
          tried.push((await completeWith(server, await fields(`try${i}@clinic.test`, "12345678"), { ip: busy })).status);
        }
        expect(tried).toEqual(Array(20).fill(401));
        expect(told(await completeWith(server, await fields("try20@clinic.test", "12345678"), { ip: busy }))).toEqual(
          refusal(429, "too_many_attempts"),
        );
        expect(
          told(await completeWith(server, await fields("try21@clinic.test", "12345678"), { ip: quiet })),
          "another address",
        ).toEqual(refusal(401, "invalid_code"));
      }),
    ONE_SERVER_MS,
  );

  it(
    "T20: a clinic made by sign-up sees nothing of c1's, by list or by id, c1 sees nothing of it, and row-level security agrees",
    () =>
      withCleanup(async (defer) => {
        const db = await migratedDb(defer, "t20");
        const server = await startOn(db, defer);

        /* c1: the demo patients, an owner, a therapist, a session with a recording, an invoice, a profile and a logo. */
        const C1 = {
          clinic: "عيادة الأصل القديمة",
          owner: "مالك الأصل القديم",
          therapist: "أخصائي الأصل القديم",
          phone: "+966511111111",
          address: "حي الأصل، الرياض",
          ownerPhone: "+966511111112",
          therapistPhone: "+966511111113",
        };
        const owner = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
        const therapist = await signIn(server.base, db, { clinicId: "c1", role: "therapist" });
        await db.query(`UPDATE clinics SET name = $1 WHERE id = 'c1'`, [C1.clinic]);
        await db.query(`UPDATE staff SET name = $1, phone = $2 WHERE id = $3`, [C1.owner, C1.ownerPhone, owner.staffId]);
        await db.query(`UPDATE staff SET name = $1, phone = $2 WHERE id = $3`, [C1.therapist, C1.therapistPhone, therapist.staffId]);
        await db.query(`INSERT INTO clinic_profiles(clinic_id, phone, address) VALUES ('c1', $1, $2)`, [C1.phone, C1.address]);
        const logo = Buffer.from(png(2, 2, 7));
        await db.query(`INSERT INTO clinic_logos(clinic_id, content_type, image) VALUES ('c1', 'image/png', $1)`, [logo]);

        const invoice = await (async () => {
          const client = new pg.Client({ connectionString: db.ownerUrl });
          await client.connect();
          try {
            await client.query("BEGIN");
            const res = await client.query(
              `INSERT INTO subscription_invoices(clinic_id, period_start, period_end, subtotal_halalas, vat_rate_basis_points, vat_halalas, total_halalas, status)
               VALUES ('c1', '2027-01-17T21:00:00Z', '2027-02-14T21:00:00Z', 15000, 0, 0, 15000, 'open') RETURNING number`,
            );
            const n = Number(res.rows[0].number);
            await client.query(
              `INSERT INTO subscription_invoice_lines(invoice_number, clinic_id, line_no, kind, description, quantity, unit_price_halalas, amount_halalas)
               VALUES ($1, 'c1', 1, 'seats', $2, 1, 15000, 15000)`,
              [n, "مقاعد الأصل"],
            );
            await client.query("COMMIT");
            return n;
          } finally {
            await client.end();
          }
        })();

        /** A call that must answer `status`; its JSON body. */
        const must = async <T = Row>(cookie: string, method: string, url: string, body: unknown, status: number) => {
          const a = await send(server, method, url, { cookie, body: body === undefined ? undefined : JSON.stringify(body) });
          expect(a.status, `${method} ${url}: ${a.text.slice(0, 200)}`).toBe(status);
          return JSON.parse(a.text) as T;
        };
        type Made<K extends string> = Record<K, { id: string }>;
        const session = (await must<Made<"session">>(therapist.cookie, "POST", "/api/sessions", { patientId: "p1" }, 201)).session.id;
        await must(therapist.cookie, "POST", `/api/sessions/${session}/consent`, {}, 200);
        const { id: recording } = await must<{ id: string }>(
          therapist.cookie,
          "POST",
          "/api/recordings",
          { sessionId: session, mime: "audio/webm" },
          201,
        );

        const patients = await db.query(`SELECT id, name, phone FROM patients WHERE clinic_id = 'c1'`);
        /** What only c1 holds, long enough to be searched for anywhere. */
        const secrets = [
          ...Object.values(C1),
          ...patients.flatMap((p) => [p.name as string, p.phone as string]),
          owner.staffId,
          therapist.staffId,
          session,
          recording,
          `/api/subscription/invoices/${invoice}`,
        ];
        /** c1's short ids, searched for only as a whole quoted value. */
        const shortIds = ["c1", ...patients.map((p) => p.id as string)];
        const leaked = (text: string) => [
          ...secrets.filter((s) => text.includes(s)),
          ...shortIds.filter((id) => new RegExp(`\\\\?"${id}\\\\?"`).test(text)),
        ];

        const page = async (cookie: string, url: string) => {
          const a = await send(server, "GET", url, { cookie });
          expect(a.status, `GET ${url}`).toBe(200);
          return a.text.replaceAll("<!-- -->", "");
        };
        /** Every call that lists, for one account. */
        const lists = async (cookie: string) => {
          const get = <T>(url: string) => must<T>(cookie, "GET", url, undefined, 200);
          const image = await fetch(`${server.base}/api/clinic/logo`, {
            headers: { cookie },
            signal: AbortSignal.timeout(20_000),
          });
          return {
            patients: await get<{ patients: Row[] }>("/api/patients"),
            sessions: await get<{ sessions: Row[] }>("/api/sessions"),
            dashboard: await get<{ counts: { patients: number }; unfinished: Row[]; followup: Row[] }>("/api/dashboard"),
            followup: await get<{ rows: Row[] }>("/api/followup"),
            staff: await get<{ staff: Row[] }>("/api/staff"),
            exported: await get<{ clinic: { id: string; name: string } }>("/api/export"),
            settings: await page(cookie, "/settings"),
            subscription: await page(cookie, "/subscription"),
            logo: { status: image.status, bytes: Buffer.from(await image.arrayBuffer()).toString("hex") },
          };
        };
        /** Every call by id that only reads, and its status. */
        const byId = async (cookie: string, ids: { patient: string; session: string; recording?: string; invoice?: number }) => {
          const urls = [
            `/api/patients/${ids.patient}`,
            `/api/patients/${ids.patient}/audit`,
            `/api/sessions/${ids.session}`,
            ...(ids.recording ? [`/api/recordings/${ids.recording}`] : []),
            ...(ids.invoice !== undefined ? [`/api/subscription/invoices/${ids.invoice}`] : []),
          ];
          const out: Record<string, number> = {};
          for (const url of urls) out[url] = (await send(server, "GET", url, { cookie })).status;
          return out;
        };
        const all = (statuses: Record<string, number>, status: number) =>
          Object.fromEntries(Object.keys(statuses).map((k) => [k, status]));

        const c1Ids = { patient: "p1", session, recording, invoice };

        /* The control: c1's owner gets c1's data from every one of those calls. */
        const own = await lists(owner.cookie);
        expect(own.patients.patients.map((p: Row) => p.id)).toEqual(expect.arrayContaining(["p1", "p2", "p3"]));
        expect(own.sessions.sessions.map((s: Row) => s.id)).toContain(session);
        expect(own.dashboard.counts.patients).toBe(3);
        expect(own.dashboard.unfinished.map((s: Row) => s.id)).toContain(session);
        expect(own.followup.rows.length).toBeGreaterThan(0);
        expect(own.staff.staff.map((s: Row) => s.name)).toEqual(expect.arrayContaining([C1.owner, C1.therapist]));
        expect(leaked(JSON.stringify(own.exported))).toEqual(
          expect.arrayContaining([C1.clinic, "c1", "p1", session, recording]),
        );
        expect(leaked(own.settings)).toEqual(expect.arrayContaining([C1.clinic, C1.phone, C1.address]));
        expect(leaked(own.subscription)).toContain(`/api/subscription/invoices/${invoice}`);
        expect(own.logo).toEqual({ status: 200, bytes: logo.toString("hex") });
        const ownById = await byId(owner.cookie, c1Ids);
        expect(ownById, "c1's owner, by id").toEqual(all(ownById, 200));

        /* The new owner, through the real API. */
        const email = "isolated@clinic.test";
        const done = await completeWith(server, await fields(email, await newCodeFor(server, email)));
        expect(told(done)).toEqual(OK);
        const token = sessionCookie(done).token;
        const fresh = `${COOKIE}=${token}`;
        const who = (await signedInAs(server, token)).body as { staffId: string; clinicId: string };

        const theirs = await lists(fresh);
        expect(theirs.patients).toEqual({ patients: [] });
        expect(theirs.sessions).toEqual({ sessions: [] });
        expect(theirs.dashboard).toEqual({ counts: { patients: 0 }, unfinished: [], followup: [] });
        expect(theirs.followup).toEqual({ rows: [] });
        expect(theirs.staff.staff.map((s: Row) => s.name)).toEqual([OWNER_NAME]);
        expect(theirs.exported.clinic).toEqual({ id: who.clinicId, name: CLINIC_NAME });
        expect(theirs.settings).toContain(CLINIC_NAME);
        expect(theirs.subscription).toContain(CLINIC_NAME);
        expect({
          export: leaked(JSON.stringify(theirs.exported)),
          settings: leaked(theirs.settings),
          subscription: leaked(theirs.subscription),
        }).toEqual({ export: [], settings: [], subscription: [] });
        expect(theirs.logo.status).toBe(404);
        expect(theirs.logo.bytes).not.toContain(logo.toString("hex"));

        /** Every row that is c1's. */
        const c1Rows = async () => {
          const tables = await db.query(
            `SELECT table_name AS name FROM information_schema.columns
             WHERE table_schema = 'public' AND column_name = 'clinic_id' ORDER BY 1`,
          );
          const out: Record<string, unknown[]> = {};
          const rows = async (label: string, sql: string) => {
            out[label] = (await db.query(sql)).map((r) => r.r);
          };
          for (const { name } of tables) {
            await rows(name as string, `SELECT t::text AS r FROM public."${name}" t WHERE clinic_id = 'c1' ORDER BY 1`);
          }
          await rows("clinics", `SELECT t::text AS r FROM clinics t WHERE id = 'c1'`);
          for (const table of ["staff", "auth_sessions"]) {
            const key = table === "staff" ? "id" : "staff_id";
            await rows(
              table,
              `SELECT t::text AS r FROM ${table} t
               WHERE ${key} IN (SELECT staff_id FROM memberships WHERE clinic_id = 'c1') ORDER BY 1`,
            );
          }
          return out;
        };

        const before = await c1Rows();
        const theirById = await byId(fresh, c1Ids);
        expect(theirById, "the new owner, by c1's ids").toEqual(all(theirById, 404));
        await must(fresh, "PATCH", `/api/sessions/${session}`, { assessment: "تغيير" }, 404);
        await must(fresh, "POST", `/api/staff/${therapist.staffId}/deactivate`, {}, 404);
        expect(await c1Rows(), "c1's rows").toEqual(before);

        /* Row-level security itself: unfiltered, as mada_app. */
        const patientsSeenIn = async (clinicId: string) => {
          const client = new pg.Client({ connectionString: db.url });
          await client.connect();
          try {
            await client.query("BEGIN");
            await client.query(`SELECT set_config('app.clinic_id', $1, true)`, [clinicId]);
            const { rows } = await client.query(`SELECT count(*)::int AS n FROM patients`);
            await client.query("COMMIT");
            return rows[0].n as number;
          } finally {
            await client.end();
          }
        };
        expect(await patientsSeenIn(who.clinicId)).toBe(0);
        expect(await patientsSeenIn("c1")).toBeGreaterThan(0);

        /* The controls that write. */
        await must(owner.cookie, "PATCH", `/api/sessions/${session}`, { assessment: "تقييم" }, 200);
        await must(owner.cookie, "POST", `/api/staff/${therapist.staffId}/deactivate`, {}, 200);

        /* And the reverse. */
        const NEW = { patient: "مريض العيادة الجديدة", therapist: "أخصائي العيادة الجديدة", email: "new.therapist@clinic.test" };
        const patient = (
          await must<Made<"patient">>(fresh, "POST", "/api/patients", { name: NEW.patient, caseKey: "back" }, 201)
        ).patient.id;
        const newSession = (await must<Made<"session">>(fresh, "POST", "/api/sessions", { patientId: patient }, 201)).session.id;
        const newTherapistId = (
          await must<Made<"staff">>(fresh, "POST", "/api/staff", { name: NEW.therapist, identifier: NEW.email }, 201)
        ).staff.id;
        const newStrings = [who.clinicId, who.staffId, patient, newSession, newTherapistId, CLINIC_NAME, OWNER_NAME, ...Object.values(NEW)];
        const seen = (text: string) => newStrings.filter((s) => text.includes(s));

        const after = await lists(owner.cookie);
        expect(
          Object.fromEntries(Object.entries(after).map(([k, v]) => [k, seen(typeof v === "string" ? v : JSON.stringify(v))])),
          "the new clinic's data in c1's lists",
        ).toEqual(Object.fromEntries(Object.keys(after).map((k) => [k, []])));
        expect(after.dashboard.counts.patients).toBe(3);
        expect(after.logo).toEqual({ status: 200, bytes: logo.toString("hex") });
        const reverse = await byId(owner.cookie, { patient, session: newSession });
        expect(reverse, "c1's owner, by the new clinic's ids").toEqual(all(reverse, 404));
        await must(owner.cookie, "PATCH", `/api/sessions/${newSession}`, { assessment: "تغيير" }, 404);
        await must(owner.cookie, "POST", `/api/staff/${newTherapistId}/deactivate`, {}, 404);
      }),
    ONE_SERVER_MS,
  );

  it(
    "T21: outside the sender's lines the log holds no code, email, hash or token, also after a database error whose detail holds the email",
    () =>
      withCleanup(async (defer) => {
        const db = await migratedDb(defer, "t21");
        const server = await startOn(db, defer);
        const previous = await signIn(server.base, db, { clinicId: "c1" });
        const codes: string[] = [];
        const tokens: string[] = [previous.token];

        // Traffic as in T14.
        const email = "quiet@clinic.test";
        codes.push(await newCodeFor(server, email));
        const done = await completeWith(server, await fields(email, codes[0]), { cookie: previous.cookie });
        expect(told(done)).toEqual(OK);
        tokens.push(sessionCookie(done).token);
        expect((await signedInAs(server, tokens[1])).status).toBe(200);
        expect(told(await post(server, "/api/auth/code", { identifier: email }))).toEqual(OK);
        codes.push(await codeFor(server, email, 2));
        const login = await post(server, "/api/auth/code/check", { identifier: email, code: codes[1] });
        expect(told(login)).toEqual(OK);
        tokens.push(sessionCookie(login).token);

        // A database error, on this test's own copy.
        const failing = "leaky@clinic.test";
        const ownerName = "اسم يرفضه القيد";
        await db.query(`ALTER TABLE staff ADD CONSTRAINT t21_refuses CHECK (name <> '${ownerName}')`);
        let detail = "";
        try {
          await db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ('probe', $1, NULL, $2, $3)`, [
            ownerName,
            failing,
            NOW,
          ]);
        } catch (e) {
          detail = (e as { detail?: string }).detail ?? "";
        }
        expect(detail, "the raw error's detail holds the email").toContain(failing);

        codes.push(await newCodeFor(server, failing));
        const failed = await completeWith(server, await fields(failing, codes[2], { ownerName }));
        expect(failed.status, failed.text.slice(0, 200)).toBe(500);
        expect(failed.setCookies).toEqual([]);

        const rest = () =>
          logLines(server)
            .filter((line) => !line.startsWith("[login-code] "))
            .join("\n");
        const deadline = Date.now() + 5000;
        while (!rest().includes("23514") && Date.now() < deadline) await sleep(50);
        await server.stop();
        const log = rest();
        expect(log, "the log has the failure").toContain("23514");

        const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
        const hashes = [
          ...(await db.query(`SELECT code_hash AS h FROM signup_codes UNION SELECT code_hash FROM login_codes`)).map(
            (r) => r.h as string,
          ),
          ...(await db.query(`SELECT token_hash AS h FROM auth_sessions`)).map((r) => r.h as string),
          sha(`mada-signup-code/v1\n${failing}\n${codes[2]}`),
          ...tokens.map((t) => sha(`mada-session/v1\n${t}`)),
        ];
        const lowered = log.toLowerCase();
        expect(
          {
            codes: codes.filter((c) => log.includes(c)),
            emails: [email, failing].filter((e) => lowered.includes(e)),
            hashes: hashes.filter((h) => lowered.includes(h)),
            tokens: tokens.filter((t) => log.includes(t)),
          },
          `the log without its sender lines:\n${log}`,
        ).toEqual({ codes: [], emails: [], hashes: [], tokens: [] });
      }),
    ONE_SERVER_MS,
  );
});
