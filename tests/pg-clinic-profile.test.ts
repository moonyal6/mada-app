import { createHash, randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SERVER_START_MS, createTestDb, makeDataDir, migrate, startServer, type Server, type TestDb } from "./pg/harness.mjs";

// T3–T12 of #267 (Clinic profile in settings), the API and the database,
// written before the implementation, in a separate session, from the approved
// spec (v2). PR 267-0 ships them with no app code and no migration, so every
// one is red on main by design, until 267a merges. Neither
// PUT /api/clinic/profile, /settings, 0034_clinic_profile.sql, its two tables
// nor clinic_profile_save exists there: the API tests get 404 or fail 42P01,
// and the catalog test finds nothing.
//
// The tests import no app code: everything goes through HTTP or SQL. One
// database and one `next start` serve the whole file. The fixture: c1 (seeded,
// comped) with the owner own1, the therapist th1 and the deactivated owner
// own1x; c2 with the owner own2. Each test sets the state it needs.
//
// "Admin" is the harness's admin URL, a superuser. "As mada_app" is `db.url`.

type Row = Record<string, unknown>;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const TIMEOUT = 120_000;

// The spec's REFUSED (lib/readOnly.ts), byte for byte.
const REFUSED = "لا يمكن تنفيذ هذا الإجراء لأن العيادة في وضع القراءة فقط.";

/** c2's strings: they appear nowhere else. */
const C2 = { name: "مركز الواحة للتأهيل", phone: "+966138887766", address: "الدمام، حي الشاطئ، مبنى ٤٤" };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const cp = (...points: number[]) => String.fromCodePoint(...points);

let db: TestDb;
let server: Server;
let dataDir: string;
const cookies: Record<string, string> = {};

/* ─── SQL ──────────────────────────────────────────────────────────────── */

type PgErr = { code?: string; message: string };

/** The SQLSTATE a statement fails with, or its rows when it succeeds. */
async function outcome(run: () => Promise<Row[]>): Promise<{ code: string | undefined } | { rows: Row[] }> {
  try {
    return { rows: await run() };
  } catch (e) {
    return { code: (e as PgErr).code };
  }
}

/** One statement as mada_app in its own transaction, in `clinic`'s context (none when null). */
async function asApp(clinic: string | null, sql: string, params?: unknown[]): Promise<Row[]> {
  const client = new pg.Client({ connectionString: db.url });
  await client.connect();
  try {
    await client.query("BEGIN");
    if (clinic !== null) await client.query(`SELECT set_config('app.clinic_id', $1, true)`, [clinic]);
    const { rows } = await client.query(sql, params);
    await client.query("COMMIT");
    return rows as Row[];
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/** The founder's hand edit of a clinic's status, as admin, when it differs. */
async function flip(clinicId: string, status: string): Promise<void> {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
    await client.query(`UPDATE subscriptions SET status = $1, reason = 'اختبار' WHERE clinic_id = $2 AND status <> $1`, [status, clinicId]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

type Profile = { name: string; phone: string; address: string };

/** As admin: the clinic's name, and its profile row (none when `profile` has no phone). */
async function setState(clinicId: string, profile: Profile | { name: string }): Promise<void> {
  await db.query(`UPDATE clinics SET name = $2 WHERE id = $1`, [clinicId, profile.name]);
  if ("phone" in profile) {
    await db.query(
      `INSERT INTO clinic_profiles(clinic_id, phone, address) VALUES ($1, $2, $3)
       ON CONFLICT (clinic_id) DO UPDATE SET phone = EXCLUDED.phone, address = EXCLUDED.address`,
      [clinicId, profile.phone, profile.address],
    );
  } else {
    await db.query(`DELETE FROM clinic_profiles WHERE clinic_id = $1`, [clinicId]);
  }
}

/** The rows of a table as text, sorted. */
const texts = async (table: "clinics" | "clinic_profiles" | "clinic_profile_events", where = "true") =>
  (await db.query(`SELECT t::text AS r FROM ${table} t WHERE ${where} ORDER BY 1`)).map((r) => r.r as string);

/** Every row a save may touch. */
const snapshot = async () => ({
  clinics: await texts("clinics"),
  clinic_profiles: await texts("clinic_profiles"),
  clinic_profile_events: await texts("clinic_profile_events"),
});

/** A clinic's stored name, phone and address, as admin. */
const stored = async (clinicId: string) => ({
  name: (await db.query(`SELECT name FROM clinics WHERE id = $1`, [clinicId]))[0]?.name,
  profile: await db.query(`SELECT clinic_id, phone, address FROM clinic_profiles WHERE clinic_id = $1`, [clinicId]),
});

/** A clinic's events after `after`, oldest first. */
const events = (clinicId: string, after = 0) =>
  db.query(
    `SELECT id::int AS id, clinic_id, actor_id, old_name, new_name, old_phone, new_phone, old_address, new_address, at IS NOT NULL AS has_at
     FROM clinic_profile_events WHERE clinic_id = $1 AND id > $2 ORDER BY id`,
    [clinicId, after],
  );

const lastEventId = async () => (await db.query(`SELECT coalesce(max(id), 0)::int AS n FROM clinic_profile_events`))[0].n as number;

/* ─── HTTP ─────────────────────────────────────────────────────────────── */

type Answer = { status: number; text: string; json: unknown; noStore: boolean; location: string | null };

async function send(method: string, urlPath: string, who: string | null, body?: string): Promise<Answer> {
  const headers: Record<string, string> = {};
  if (who !== null) headers.Cookie = cookies[who];
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(server.base + urlPath, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(20_000) });
  const text = await res.text();
  let json: unknown = undefined;
  if ((res.headers.get("content-type") ?? "").includes("application/json")) json = JSON.parse(text);
  const location = res.headers.get("location");
  return {
    status: res.status,
    text,
    json,
    noStore: (res.headers.get("cache-control") ?? "").includes("no-store"),
    location: location === null ? null : new URL(location, server.base).pathname,
  };
}

/** PUT /api/clinic/profile. A string body is sent as it is. */
const put = (who: string | null, body: unknown) =>
  send("PUT", "/api/clinic/profile", who, typeof body === "string" ? body : JSON.stringify(body));
const get = (who: string | null, urlPath: string) => send("GET", urlPath, who);

/** An answer as the assertions compare it. */
const shape = (a: Answer) => ({ status: a.status, body: a.json !== undefined ? a.json : a.text.slice(0, 120), "no-store": a.noStore });
const ok = (profile: Profile) => ({ status: 200, body: { profile }, "no-store": true });
const refusal = (status: number, error: string) => ({ status, body: { error }, "no-store": true });
const READ_ONLY = { status: 403, body: { error: "clinic_read_only", message: REFUSED }, "no-store": true };

/** HTML without React's text-node separators. */
const strip = (html: string) => html.replaceAll("<!-- -->", "");
/** The page's sidebar. */
const aside = (html: string) => /<aside\b[\s\S]*?<\/aside>/.exec(strip(html))?.[0] ?? "";
/** Which of `values` the page holds. */
const holds = (html: string, values: string[]) => values.filter((v) => strip(html).includes(v));

/* ─── Setup ────────────────────────────────────────────────────────────── */

const ACCOUNTS = [
  { id: "own1", clinic: "c1", role: "owner", phone: "+966500000101", deactivated: false },
  { id: "th1", clinic: "c1", role: "therapist", phone: "+966500000102", deactivated: false },
  { id: "own1x", clinic: "c1", role: "owner", phone: "+966500000103", deactivated: true },
  { id: "own2", clinic: "c2", role: "owner", phone: "+966500000201", deactivated: false },
];

beforeAll(async () => {
  db = await createTestDb();
  dataDir = makeDataDir();
  server = await startServer({
    dataDir,
    env: { DATABASE_URL: db.url, RAILWAY_ENVIRONMENT_NAME: "", SENTRY_DEBUG_ROUTE: "", MADA_CLINIC_ID: undefined },
  });
  await migrate(server.base);
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('c2', $1, $2)`, ["عيادة ثانية", CREATED_AT]);
  for (const a of ACCOUNTS) {
    await db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, $2, $3, NULL, $4)`, [
      a.id,
      `حساب ${a.id}`,
      a.phone,
      CREATED_AT,
    ]);
    await db.query(
      `INSERT INTO memberships(staff_id, clinic_id, role, "createdAt", deactivated_at) VALUES ($1, $2, $3, $4, CASE WHEN $5::boolean THEN now() END)`,
      [a.id, a.clinic, a.role, CREATED_AT, a.deactivated],
    );
    if (a.deactivated) continue;
    const token = randomBytes(32).toString("base64url");
    const hash = createHash("sha256").update(`mada-session/v1\n${token}`, "utf8").digest("hex");
    await db.query(`SELECT auth_session_create($1, $2)`, [hash, a.id]);
    cookies[a.id] = `mada_session=${token}`;
  }
}, 2 * SERVER_START_MS + 60_000);

afterAll(async () => {
  await server?.stop();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  await db?.drop();
});

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("#267 the clinic profile, API and database (267-0)", () => {
  it(
    "T3: the owner's PUT answers 200 with the normalised values, stores them, and /settings and the sidebar show them",
    async () => {
      await flip("c1", "comped");
      const want = { name: "عيادة النور للعلاج", phone: "+966112345678", address: "الرياض، حي العليا، شارع ١٢" };
      const answer = await put("own1", {
        name: `  ${cp(0x200f)}${want.name} `,
        phone: "+٩٦٦ ١١ ٢٣٤-٥٦٧٨",
        address: ` ${want.address}${cp(0x202e)}  `,
      });
      expect(shape(answer), "PUT").toEqual(ok(want));
      expect(await stored("c1"), "the stored rows").toEqual({
        name: want.name,
        profile: [{ clinic_id: "c1", phone: want.phone, address: want.address }],
      });
      const settings = await get("own1", "/settings");
      const dashboard = await get("own1", "/dashboard");
      expect(
        {
          "GET /settings": settings.status,
          "values on /settings": holds(settings.text, [want.name, want.phone, want.address]),
          "GET /dashboard": dashboard.status,
          "the sidebar holds the new name": aside(dashboard.text).includes(want.name),
        },
      ).toEqual({
        "GET /settings": 200,
        "values on /settings": [want.name, want.phone, want.address],
        "GET /dashboard": 200,
        "the sidebar holds the new name": true,
      });
    },
    TIMEOUT,
  );

  it(
    "T4: a PUT that names another clinic changes only the caller's own, and neither owner's /settings holds anything of the other clinic",
    async () => {
      await flip("c1", "comped");
      expect(shape(await put("own2", C2)), "own2 saves c2's profile").toEqual(ok(C2));
      const c2Rows = async () => ({
        clinics: await texts("clinics", "id = 'c2'"),
        clinic_profiles: await texts("clinic_profiles", "clinic_id = 'c2'"),
      });
      const before = await c2Rows();
      expect([before.clinics.length, before.clinic_profiles.length], "c2's rows").toEqual([1, 1]);

      const mine = { name: "عيادة المسار", phone: "+966114443322", address: "جدة، حي الروضة، طريق ٧" };
      const answer = await put("own1", { ...mine, clinicId: "c2", clinic_id: "c2", id: "c2" });
      expect(shape(answer), "own1's PUT naming c2").toEqual(ok(mine));
      expect(await c2Rows(), "c2's rows as text").toEqual(before);
      expect(await stored("c1"), "c1's rows").toEqual({
        name: mine.name,
        profile: [{ clinic_id: "c1", phone: mine.phone, address: mine.address }],
      });

      const all = (p: Profile) => [p.name, p.phone, p.address];
      const first = await get("own1", "/settings?clinicId=c2");
      const second = await get("own2", "/settings?clinicId=c1");
      expect({
        "own1 status": first.status,
        "own1 sees of c1": holds(first.text, all(mine)),
        "own1 sees of c2": holds(first.text, all(C2)),
        "own2 status": second.status,
        "own2 sees of c2": holds(second.text, all(C2)),
        "own2 sees of c1": holds(second.text, all(mine)),
      }).toEqual({
        "own1 status": 200,
        "own1 sees of c1": all(mine),
        "own1 sees of c2": [],
        "own2 status": 200,
        "own2 sees of c2": all(C2),
        "own2 sees of c1": [],
      });
    },
    TIMEOUT,
  );

  it(
    "T5: as mada_app, clinic_profiles gives only the context's clinic and refuses every write, clinics.name can't be updated and the events can't be read",
    async () => {
      await setState("c1", { name: "عيادة أولى", phone: "+966110000001", address: "عنوان أول" });
      await setState("c2", C2);
      const SELECT = `SELECT * FROM clinic_profiles ORDER BY clinic_id`;
      const DENIED = { code: "42501" };
      expect({
        "c1 context: SELECT": await asApp("c1", SELECT),
        "no context: SELECT": await asApp(null, SELECT),
        INSERT: await outcome(() =>
          asApp("c1", `INSERT INTO clinic_profiles(clinic_id, phone, address) VALUES ('c1', '+966110000009', 'x')`),
        ),
        UPDATE: await outcome(() => asApp("c1", `UPDATE clinic_profiles SET address = 'x' WHERE clinic_id = 'c1'`)),
        DELETE: await outcome(() => asApp("c1", `DELETE FROM clinic_profiles WHERE clinic_id = 'c1'`)),
        "UPDATE clinics.name": await outcome(() => asApp("c1", `UPDATE clinics SET name = 'x' WHERE id = 'c1'`)),
        "SELECT clinic_profile_events": await outcome(() => asApp("c1", `SELECT * FROM clinic_profile_events`)),
      }).toEqual({
        "c1 context: SELECT": [{ clinic_id: "c1", phone: "+966110000001", address: "عنوان أول" }],
        "no context: SELECT": [],
        INSERT: DENIED,
        UPDATE: DENIED,
        DELETE: DENIED,
        "UPDATE clinics.name": DENIED,
        "SELECT clinic_profile_events": DENIED,
      });

      // Control, in one admin transaction that is rolled back: with the policy
      // opened, the same read gives c2's row, so the check above can fail.
      const client = new pg.Client({ connectionString: db.ownerUrl });
      await client.connect();
      try {
        await client.query("BEGIN");
        await client.query(`ALTER POLICY clinic_isolation ON clinic_profiles USING (true)`);
        await client.query(`SET LOCAL ROLE mada_app`);
        await client.query(`SELECT set_config('app.clinic_id', 'c1', true)`);
        const { rows } = await client.query(`SELECT clinic_id FROM clinic_profiles ORDER BY clinic_id`);
        expect(rows, "control: USING (true), mada_app, c1 context").toEqual([{ clinic_id: "c1" }, { clinic_id: "c2" }]);
      } finally {
        await client.query("ROLLBACK").catch(() => {});
        await client.end();
      }
    },
    TIMEOUT,
  );

  it(
    "T6: clinic_profile_save refuses another clinic's context, an actor who isn't an active owner of the clinic and bad arguments, and no row changes",
    async () => {
      await setState("c1", { name: "عيادة أولى", phone: "+966110000001", address: "عنوان أول" });
      const before = await snapshot();
      const NAME = "اسم لم يُحفظ";
      const PHONE = "+966119998877";
      const ADDRESS = "عنوان لم يُحفظ";
      const call = (ctx: string | null, args: (string | null)[]) =>
        outcome(() => asApp(ctx, `SELECT public.clinic_profile_save($1, $2, $3, $4, $5) AS r`, args));
      const good = ["c1", "own1", NAME, PHONE, ADDRESS];
      const withArg = (i: number, v: string | null) => good.map((a, j) => (j === i ? v : a));
      const forbidden = { rows: [{ r: "forbidden" }] };

      expect({
        "c2 context, p_clinic_id c1": await call("c2", good),
        "no context": await call(null, good),
        "actor own2": await call("c1", withArg(1, "own2")),
        "actor th1": await call("c1", withArg(1, "th1")),
        "actor own1x": await call("c1", withArg(1, "own1x")),
        "NULL name": await call("c1", withArg(2, null)),
        "blank name": await call("c1", withArg(2, "   ")),
        "untrimmed name": await call("c1", withArg(2, ` ${NAME} `)),
        "101-character name": await call("c1", withArg(2, "ن".repeat(101))),
        "NULL phone": await call("c1", withArg(3, null)),
        "bad phone": await call("c1", withArg(3, "0112345678")),
        "bad address: untrimmed": await call("c1", withArg(4, ` ${ADDRESS}`)),
        "bad address: empty": await call("c1", withArg(4, "")),
        "bad address: 301 characters": await call("c1", withArg(4, "ن".repeat(301))),
      }).toEqual({
        "c2 context, p_clinic_id c1": { code: "42501" },
        "no context": { code: "42501" },
        "actor own2": forbidden,
        "actor th1": forbidden,
        "actor own1x": forbidden,
        "NULL name": { code: "22023" },
        "blank name": { code: "22023" },
        "untrimmed name": { code: "22023" },
        "101-character name": { code: "22023" },
        "NULL phone": { code: "22023" },
        "bad phone": { code: "23514" },
        "bad address: untrimmed": { code: "23514" },
        "bad address: empty": { code: "23514" },
        "bad address: 301 characters": { code: "23514" },
      });
      expect(await snapshot(), "rows after every refused call").toEqual(before);
    },
    TIMEOUT,
  );

  it(
    "T7: a therapist gets 403 forbidden (also for invalid JSON), is sent from /settings to /dashboard and has no link to it; signed out gets 401 and /signin",
    async () => {
      await flip("c1", "comped");
      const valid = await put("th1", { name: "عيادة المعالج", phone: "+966112223344", address: "عنوان" });
      const invalid = await put("th1", "{");
      const page = await get("th1", "/settings");
      const dashboard = await get("th1", "/dashboard");
      const outPut = await put(null, { name: "عيادة", phone: "+966112223344", address: "عنوان" });
      const outPage = await get(null, "/settings");
      expect({
        "th1 PUT, valid body": shape(valid),
        "th1 PUT, invalid JSON": shape(invalid),
        "th1 GET /settings": { status: page.status, location: page.location },
        "th1 GET /dashboard": dashboard.status,
        'th1 /dashboard holds href="/settings"': dashboard.text.includes('href="/settings"'),
        "signed out PUT": shape(outPut),
        "signed out GET /settings": { status: outPage.status, location: outPage.location },
      }).toEqual({
        "th1 PUT, valid body": refusal(403, "forbidden"),
        "th1 PUT, invalid JSON": refusal(403, "forbidden"),
        "th1 GET /settings": { status: 307, location: "/dashboard" },
        "th1 GET /dashboard": 200,
        'th1 /dashboard holds href="/settings"': false,
        "signed out PUT": refusal(401, "signed_out"),
        "signed out GET /settings": { status: 307, location: "/signin" },
      });
    },
    TIMEOUT,
  );

  it(
    "T8: a body that isn't a JSON object is invalid_json, then the name, the phone and the address are checked in that order, missing and empty fields included, and no row changes",
    async () => {
      await flip("c1", "comped");
      await setState("c1", { name: "عيادة أولى", phone: "+966110000001", address: "عنوان أول" });
      const before = await snapshot();
      const name = "اسم جديد";
      const phone = "+966117776655";
      const address = "عنوان جديد";
      const cases: [string, unknown, string][] = [
        ["bad JSON", "{", "invalid_json"],
        ["an array", [name, phone, address], "invalid_json"],
        ["null", "null", "invalid_json"],
        ["all three bad", { name: 1, phone: "x", address: 2 }, "invalid_name"],
        ["bad phone and address", { name, phone: "0112345678", address: 2 }, "invalid_phone"],
        ["bad address", { name, phone, address: `سطر${cp(0x0a)}ثان` }, "invalid_address"],
        ["no fields", {}, "invalid_name"],
        ["name only", { name }, "invalid_phone"],
        ["no address", { name, phone }, "invalid_address"],
        ["no name", { phone, address }, "invalid_name"],
        ["no phone", { name, address }, "invalid_phone"],
        ["empty name", { name: "", phone, address }, "invalid_name"],
        ["empty phone", { name, phone: "", address }, "invalid_phone"],
        ["empty address", { name, phone, address: "" }, "invalid_address"],
      ];
      const seen: Record<string, unknown> = {};
      const want: Record<string, unknown> = {};
      for (const [label, body, error] of cases) {
        seen[label] = shape(await put("own1", body));
        want[label] = refusal(400, error);
      }
      expect(seen).toEqual(want);
      expect(await snapshot(), "rows after every refused PUT").toEqual(before);
    },
    TIMEOUT,
  );

  it(
    "T9: while c1 is read_only the owner's PUT is refused (also for invalid JSON), a therapist still gets forbidden, nothing changes and /settings shows the values; comped again, the PUT is saved",
    async () => {
      const current = { name: "عيادة للقراءة", phone: "+966110000002", address: "عنوان للقراءة" };
      const next = { name: "عيادة بعد التفعيل", phone: "+966110000003", address: "عنوان بعد التفعيل" };
      await setState("c1", current);
      await flip("c1", "read_only");
      try {
        const before = await snapshot();
        const owner = await put("own1", next);
        const invalid = await put("own1", "{");
        const therapist = await put("th1", next);
        const after = await snapshot();
        const page = await get("own1", "/settings");
        expect({
          "own1 PUT": shape(owner),
          "own1 PUT, invalid JSON": shape(invalid),
          "th1 PUT": shape(therapist),
          "GET /settings": page.status,
          "values on /settings": holds(page.text, [current.name, current.phone, current.address]),
        }).toEqual({
          "own1 PUT": READ_ONLY,
          "own1 PUT, invalid JSON": READ_ONLY,
          "th1 PUT": refusal(403, "forbidden"),
          "GET /settings": 200,
          "values on /settings": [current.name, current.phone, current.address],
        });
        expect(after, "rows after the refused PUTs").toEqual(before);
      } finally {
        await flip("c1", "comped");
      }
      expect(shape(await put("own1", next)), "PUT once comped again").toEqual(ok(next));
    },
    TIMEOUT,
  );

  it(
    "T10: a changed save adds one event with the actor, old and new values; the same save again changes nothing; the seat limit and the billing events never move",
    async () => {
      await flip("c1", "comped");
      await setState("c1", { name: "عيادة قبل الحفظ" });
      const untouched = async () => ({
        clinic: await db.query(`SELECT id, seat_limit, "createdAt" FROM clinics WHERE id = 'c1'`),
        ...(
          await db.query(
            `SELECT (SELECT count(*) FROM seat_limit_events)::int AS seat_limit_events,
                    (SELECT count(*) FROM subscription_events)::int AS subscription_events`,
          )
        )[0],
      });
      const fixed = await untouched();
      const first = { name: "عيادة الحفظ", phone: "+966110000004", address: "عنوان الحفظ" };
      const second = { name: "عيادة الحفظ الثاني", phone: "+966110000005", address: "عنوان الحفظ الثاني" };
      const event = (old: { name: string; phone: string | null; address: string | null }, now: Profile) => ({
        id: expect.any(Number),
        clinic_id: "c1",
        actor_id: "own1",
        old_name: old.name,
        new_name: now.name,
        old_phone: old.phone,
        new_phone: now.phone,
        old_address: old.address,
        new_address: now.address,
        has_at: true,
      });

      let mark = await lastEventId();
      expect(shape(await put("own1", first)), "the first save").toEqual(ok(first));
      expect(await events("c1", mark), "the first save's event").toEqual([
        event({ name: "عيادة قبل الحفظ", phone: null, address: null }, first),
      ]);

      mark = await lastEventId();
      expect(shape(await put("own1", second)), "the second save").toEqual(ok(second));
      expect(await events("c1", mark), "the second save's event").toEqual([event(first, second)]);

      const before = await snapshot();
      expect(shape(await put("own1", second)), "the same save again").toEqual(ok(second));
      expect(await snapshot(), "rows after the same save again").toEqual(before);
      expect(await untouched(), "c1's id, seat_limit, createdAt and the billing event counts").toEqual(fixed);
    },
    TIMEOUT,
  );

  it(
    "T11: two saves that wait on the clinic's row take turns: the second event's old values are the first's new ones, and the stored row is the second's",
    async () => {
      await flip("c1", "comped");
      await setState("c1", { name: "عيادة التزامن", phone: "+966110000006", address: "عنوان التزامن" });
      const mark = await lastEventId();
      const a = { name: "عيادة المتزامن أ", phone: "+966110000007", address: "عنوان أ" };
      const b = { name: "عيادة المتزامن ب", phone: "+966110000008", address: "عنوان ب" };

      const holder = new pg.Client({ connectionString: db.ownerUrl });
      await holder.connect();
      let sent: Promise<PromiseSettledResult<Answer>[]> | undefined;
      let waiting = 0;
      try {
        await holder.query("BEGIN");
        await holder.query(`SELECT 1 FROM clinics WHERE id = 'c1' FOR NO KEY UPDATE`);
        sent = Promise.allSettled([put("own1", a), put("own1", b)]);
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          waiting = (
            await db.query(
              `SELECT count(*)::int AS n FROM pg_stat_activity
               WHERE datname = current_database() AND usename = 'mada_app' AND wait_event_type = 'Lock'`,
            )
          )[0].n as number;
          if (waiting === 2) break;
          await sleep(50);
        }
      } finally {
        await holder.query("ROLLBACK").catch(() => {});
        await holder.end();
      }
      const answers = (await sent!).map((r) => (r.status === "fulfilled" ? shape(r.value) : String(r.reason)));
      expect({ "saves waiting on a lock": waiting, answers }).toEqual({ "saves waiting on a lock": 2, answers: [ok(a), ok(b)] });

      const made = await events("c1", mark);
      expect(made, "one event for each save").toHaveLength(2);
      const [x, y] = made;
      expect(
        { name: y.old_name, phone: y.old_phone, address: y.old_address },
        "the second event's old values are the first's new ones",
      ).toEqual({ name: x.new_name, phone: x.new_phone, address: x.new_address });
      expect(await stored("c1"), "the stored rows are the second save's").toEqual({
        name: y.new_name,
        profile: [{ clinic_id: "c1", phone: y.new_phone, address: y.new_address }],
      });
    },
    TIMEOUT,
  );

  it(
    "T12: clinic_profile_save is a volatile definer with a fixed search_path that only mada_app may execute, and its body is qualified and narrow; both tables force RLS with one policy",
    async () => {
      const functions = await db.query(
        `SELECT p.prosecdef, p.provolatile, p.proconfig, p.prosrc,
                pg_get_function_identity_arguments(p.oid) AS args,
                ARRAY(SELECT coalesce(r.rolname, 'PUBLIC')::text
                      FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                      LEFT JOIN pg_roles r ON r.oid = a.grantee
                      WHERE a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner
                      ORDER BY 1) AS grantees
         FROM pg_proc p
         WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'clinic_profile_save'`,
      );
      expect(
        functions.map((f) => ({ definer: f.prosecdef, volatility: f.provolatile, config: f.proconfig, grantees: f.grantees })),
      ).toEqual([{ definer: true, volatility: "v", config: ["search_path=public, pg_temp"], grantees: ["mada_app"] }]);

      const body = functions[0].prosrc as string;
      const tables = (await db.query(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'`)).map(
        (r) => r.relname as string,
      );
      expect(tables, "control: the tables looked for").toContain("clinics");
      expect({
        "bare table names": tables.filter((t) => new RegExp(`(?<![\\w.])${t}(?!\\w)`, "i").test(body)),
        DELETE: /\bdelete\b/i.test(body),
        TRUNCATE: /\btruncate\b/i.test(body),
        "a comment": body.includes("--") || body.includes("/*"),
        seat_limit: /seat_limit/i.test(body),
      }).toEqual({ "bare table names": [], DELETE: false, TRUNCATE: false, "a comment": false, seat_limit: false });

      expect(
        await db.query(
          `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
                  (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
           FROM pg_class c
           WHERE c.relnamespace = 'public'::regnamespace AND c.relname IN ('clinic_profiles', 'clinic_profile_events')
           ORDER BY 1`,
        ),
      ).toEqual([
        { relname: "clinic_profile_events", relrowsecurity: true, relforcerowsecurity: true, policies: 1 },
        { relname: "clinic_profiles", relrowsecurity: true, relforcerowsecurity: true, policies: 1 },
      ]);
    },
    TIMEOUT,
  );
});
