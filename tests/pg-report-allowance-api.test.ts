import pg from "pg";
import { describe, expect, it } from "vitest";
import { startAnthropicStub, DEFAULT_TEXT, type AnthropicStub } from "./pg/anthropic-stub.mjs";
import {
  SERVER_START_MS,
  createTestDb,
  makeDataDir,
  migrate,
  signIn,
  startServer,
  withCleanup,
  type Server,
  type TestDb,
} from "./pg/harness.mjs";
import { rmSync } from "node:fs";

// T11-T17 of #144 (Report allowance per plan), part 144b-0: the report route
// and the billing page, through `next start` on a fresh database, written
// before the implementation, in a separate session, from the approved spec
// (v2). PR 144b-0 ships them with no app code, so T11, T12, T13, T15 and T17
// are red on main by design, until 144b merges. T14 and T16 are guards: green
// on main, and they must stay green. 0033 (the table and the functions) is
// already on main, so the SQL side exists.
//
// What each does on main, where POST /api/report calls the model and never
// reserves or settles a slot, and /subscription has no reports row:
//  - T11: (a) the used-up clinic's request is answered 200 and the stub is
//    called once; (b) the no-key server answers 503 not_configured, not 403.
//    The trialing control (503 on the no-key server) is green on main.
//  - T12: both requests are 200 with the stub's text (green on main), but the
//    ledger holds no row, not two counted ones.
//  - T13: every failure answers as the spec says (502, 502, 502, 503: green
//    on main), but no released row is written, and after the stub success the
//    next request is 200, not 403.
//  - T14: green on main. Bad JSON, `{}` and an oversized pkg answer 400, 400
//    and 413 with no ledger row and no stub call, and the read_only clinic
//    answers 403 clinic_read_only with no row. It fails if the reservation
//    moves ahead of those checks.
//  - T15: five parallel requests with one slot answer five 200s and call the
//    stub five times, not one 200, four 403s and one call.
//  - T16: green on main. A trialing and an active Clinic-plan clinic make 3
//    requests each, all 200, 6 stub calls, no ledger row. It fails if an
//    unlimited clinic is refused or writes a row.
//  - T17: the owner's /subscription of the active Individual clinic has no
//    reports row (and no `<h3>التقارير</h3>`). The two pages of the unlimited
//    clinics have none either, which stays true.
//
// Each test starts its own database and its own stub (tests/pg/anthropic-stub.mjs).
// Servers get ANTHROPIC_API_KEY=test-key and ANTHROPIC_BASE_URL=<stub>, except
// the "no key" servers, which keep the harness's empty key. The server
// migrates first, then plans and clinics are inserted as admin. Subscription
// edits are the founder's hand edit (cause `founder`, with a reason, both
// period bounds in the same statement). The clock is replaced as admin in the
// test's own database (public.billing_now()) and is never set after the real
// now. S = 2026-02-28T21:00:00Z, E = 2026-03-31T21:00:00Z, and the clock is
// S + 10 days: an "active Individual clinic" has individual v1 with the named
// allowance per seat, 1 seat and the period [S, E). Slots are taken with the
// real report_reserve / report_settle as mada_app in the clinic's context.
//
// The tests import no app code: everything goes through HTTP or SQL.

const TIMEOUT = 2 * SERVER_START_MS + 120_000;

// The spec's REPORT_ALLOWANCE_USED, copied byte for byte.
const REPORT_ALLOWANCE_USED =
  "نفد عدد التقارير المتاح في خطة العيادة لهذه الفترة. يبدأ العد من جديد مع الفترة القادمة، ويمكن لمالك العيادة تغيير الخطة من صفحة الاشتراك.";
const CODE = "report_allowance_used";
const USED_UP_BODY = { error: CODE, message: REPORT_ALLOWANCE_USED };

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const REASON = "تعديل المؤسس للاختبار";
const S_ISO = "2026-02-28T21:00:00Z";
const E_ISO = "2026-03-31T21:00:00Z";
const T0 = "2026-03-10T21:00:00Z";
const PKG = "حزمة الصياغة: المريض يشكو من ألم في أسفل الظهر";

/* ─── Database ─────────────────────────────────────────────────────────── */

type Row = Record<string, unknown>;

/** One transaction on its own connection, as `url`'s role, with app.clinic_id set when `clinic` is a string. The last statement's rows. */
async function runTx(url: string, clinic: string | null, statements: { sql: string; params?: unknown[] }[]): Promise<Row[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("BEGIN");
    if (clinic !== null) await client.query(`SELECT set_config('app.clinic_id', $1, true)`, [clinic]);
    let rows: Row[] = [];
    for (const s of statements) rows = (await client.query(s.sql, s.params)).rows as Row[];
    await client.query("COMMIT");
    return rows;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/** Replaces public.billing_now() as admin in this test's database. */
async function setClock(db: TestDb, iso: string): Promise<void> {
  if (Date.parse(iso) > Date.now()) throw new Error(`setClock: ${iso} is after the real now`);
  await db.query(
    `CREATE OR REPLACE FUNCTION public.billing_now() RETURNS timestamptz LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$ BEGIN RETURN '${iso}'::timestamptz; END $$`,
  );
}

async function insertPlan(
  db: TestDb,
  p: { code: string; version: number; price: number; min: number; max: number; allowance: number | null; features: string[] },
): Promise<void> {
  await db.query(
    `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats,
                       report_allowance_per_seat, features, active, public, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[], true, true, $10)`,
    [p.code, p.version, `خطة ${p.code}`, `Plan ${p.code}`, p.price, p.min, p.max, p.allowance, p.features, CREATED_AT],
  );
}

/** The founder's hand edit, as admin, in one transaction, with a reason: `set` is the SET list after the reason. */
async function founder(db: TestDb, clinic: string, set: string): Promise<void> {
  await runTx(db.ownerUrl, null, [
    { sql: `SELECT set_config('mada.subscription_cause', 'founder', true)` },
    { sql: `UPDATE subscriptions SET reason = $1, ${set} WHERE clinic_id = $2`, params: [REASON, clinic] },
  ]);
}

const PERIOD = `current_period_start = '${S_ISO}'::timestamptz, current_period_end = '${E_ISO}'::timestamptz`;
const ACTIVE_INDIVIDUAL = `status = 'active', plan_code = 'individual', plan_version = 1, seats = 1, price_per_seat_override_halalas = NULL, ${PERIOD}`;
const ACTIVE_CLINIC = `status = 'active', plan_code = 'clinic', plan_version = 2, seats = 2, price_per_seat_override_halalas = NULL, ${PERIOD}`;
const TRIALING = `status = 'trialing', plan_code = NULL, plan_version = NULL, seats = 1, price_per_seat_override_halalas = NULL, ${PERIOD}`;

/** The plans, with individual v1 at `allowance` per seat, and the clock at T0. Run after the server has migrated. */
async function seedPlans(db: TestDb, allowance: number): Promise<void> {
  await insertPlan(db, { code: "individual", version: 1, price: 20000, min: 1, max: 1, allowance, features: [] });
  await insertPlan(db, { code: "clinic", version: 2, price: 15000, min: 2, max: 10, allowance: null, features: ["impact_dashboard"] });
  await setClock(db, T0);
}

/** A new clinic with the subscription `set` gives it, and an owner signed in to it. The cookie. */
async function clinicWith(server: Server, db: TestDb, id: string, set: string): Promise<string> {
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [id, `عيادة ${id}`, CREATED_AT]);
  await founder(db, id, set);
  return (await signIn(server.base, db, { clinicId: id, role: "owner" })).cookie;
}

/** Takes a slot the real way (reserve, then settle) as mada_app in the clinic's context. Its id. */
async function takeSlot(db: TestDb, clinic: string, outcome: "counted" | "released" | null): Promise<number> {
  const r = (await runTx(db.url, clinic, [{ sql: `SELECT public.report_reserve($1::text, 'session_report') AS r`, params: [clinic] }]))[0].r as {
    answer: string;
    id?: number;
  };
  if (r.answer !== "reserved" || r.id === undefined) throw new Error(`setup: report_reserve for ${clinic} answered ${JSON.stringify(r)}`);
  if (outcome !== null) {
    const s = (
      await runTx(db.url, clinic, [{ sql: `SELECT public.report_settle($1::text, $2::bigint, $3::text) AS r`, params: [clinic, r.id, outcome] }])
    )[0].r;
    if (s !== "settled") throw new Error(`setup: report_settle answered ${JSON.stringify(s)}`);
  }
  return r.id;
}

/** The report_allowance_state of a clinic, as mada_app in its context. */
async function stateOf(db: TestDb, clinic: string) {
  return (await runTx(db.url, clinic, [{ sql: `SELECT public.report_allowance_state($1::text) AS r`, params: [clinic] }]))[0].r;
}

const ISO = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

/** The clinic's ledger as admin, in id order. */
const ledger = (db: TestDb, clinic: string) =>
  db.query(
    `SELECT kind, status, ${ISO("period_start")} AS period_start FROM report_generations WHERE clinic_id = $1 ORDER BY id`,
    [clinic],
  );

const countOf = async (db: TestDb, clinic: string, status: string) =>
  (await db.query(`SELECT count(*)::int AS n FROM report_generations WHERE clinic_id = $1 AND status = $2`, [clinic, status]))[0].n as number;

/* ─── World ────────────────────────────────────────────────────────────── */

type Ctx = {
  db: TestDb;
  stub: AnthropicStub;
  /** A server with the stub as the model. */
  server: Server;
  /** Another server on the same database with no API key. */
  noKey: () => Promise<Server>;
};

/** A fresh database, the stub, and one keyed server, migrated. Everything is stopped, dropped and removed afterwards. */
function withWorld<T>(fn: (ctx: Ctx, defer: (cleanup: () => unknown) => void) => Promise<T>): Promise<T> {
  return withCleanup(async (defer) => {
    const db = await createTestDb();
    defer(db.drop);
    const stub = await startAnthropicStub();
    defer(stub.stop);
    const dataDir = makeDataDir();
    defer(() => rmSync(dataDir, { recursive: true, force: true }));
    const server = await startServer({
      dataDir,
      env: { DATABASE_URL: db.url, ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: stub.url },
    });
    defer(server.stop);
    await migrate(server.base);
    const noKey = async () => {
      const s = await startServer({ dataDir, env: { DATABASE_URL: db.url } });
      defer(s.stop);
      return s;
    };
    return fn({ db, stub, server, noKey }, defer);
  });
}

/* ─── HTTP ─────────────────────────────────────────────────────────────── */

type Answer = { status: number; body: { error?: string; message?: string; text?: string } | null; text: string; cacheControl: string | null };

/** One request to `path`, never following a redirect. `body` is sent as the raw request text. */
async function call(server: Server, method: string, path: string, cookie: string, body?: string): Promise<Answer> {
  const init: RequestInit = { method, redirect: "manual", headers: { cookie }, signal: AbortSignal.timeout(30_000) };
  if (body !== undefined) {
    init.body = body;
    init.headers = { cookie, "content-type": "application/json" };
  }
  let res: Response;
  try {
    res = await fetch(server.base + path, init);
  } catch (e) {
    throw new Error(`${method} ${path} got no response within 30000 ms: ${(e as Error).message}`);
  }
  const text = await res.text();
  let parsed: Answer["body"] = null;
  if ((res.headers.get("content-type") ?? "").includes("application/json")) parsed = JSON.parse(text) as Answer["body"];
  return { status: res.status, body: parsed, text, cacheControl: res.headers.get("cache-control") };
}

/** POST /api/report with `{ pkg }`. */
const report = (server: Server, cookie: string, pkg: string = PKG) => call(server, "POST", "/api/report", cookie, JSON.stringify({ pkg }));

/** Collects labelled observations, so one failure shows every difference. */
function notes() {
  const seen: Record<string, unknown> = {};
  const want: Record<string, unknown> = {};
  return {
    seen,
    want,
    note: (label: string, got: unknown, expected: unknown) => {
      seen[label] = got;
      want[label] = expected;
    },
  };
}

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("#144 report allowance, the report route and the billing page (144b-0)", () => {
  it(
    "T11: an Individual clinic with its allowance used up is refused 403 report_allowance_used before the model is called, with no key too, and a trialing clinic on the no-key server still gets 503 not_configured",
    () =>
      withWorld(async ({ db, stub, server, noKey }) => {
        // Done-when "server-side, before the AI call". On main: (a) is 200 and
        // the stub is called once; (b) is 503 not_configured.
        await seedPlans(db, 1);
        const owner = await clinicWith(server, db, "k1", ACTIVE_INDIVIDUAL);
        const trial = await clinicWith(server, db, "k2", TRIALING);
        await takeSlot(db, "k1", "counted");
        const before = await ledger(db, "k1");
        const { seen, want, note } = notes();

        const a = await report(server, owner);
        note("(a) status", a.status, 403);
        note("(a) body", a.body, USED_UP_BODY);
        note("(a) cache-control", a.cacheControl, "no-store");
        note("(a) stub calls", stub.calls(), 0);
        note("(a) ledger", await ledger(db, "k1"), before);

        const keyless = await noKey();
        const b = await report(keyless, owner);
        note("(b) no key: status", b.status, 403);
        note("(b) no key: error", b.body?.error, CODE);
        note("(b) no key: ledger", await ledger(db, "k1"), before);

        const control = await report(keyless, trial);
        note("control: a trialing clinic on the no-key server", { status: control.status, body: control.body }, { status: 503, body: { error: "not_configured" } });

        expect(seen).toEqual(want);
      }),
    TIMEOUT,
  );

  it(
    "T12: two successful reports of an Individual clinic with allowance 3 are answered 200 with the model's text and leave two counted session_report rows in the period starting at S",
    () =>
      withWorld(async ({ db, stub, server }) => {
        // On main both answers are 200 with the stub's text, but the ledger
        // is empty, not two counted rows.
        await seedPlans(db, 3);
        const owner = await clinicWith(server, db, "k1", ACTIVE_INDIVIDUAL);
        stub.setDefault({ kind: "text", text: "تقرير أول" });
        const { seen, want, note } = notes();

        const first = await report(server, owner, "الحزمة الأولى");
        stub.setDefault({ kind: "text", text: "تقرير ثانٍ" });
        const second = await report(server, owner, "الحزمة الثانية");
        note("first answer", { status: first.status, body: first.body }, { status: 200, body: { text: "تقرير أول" } });
        note("second answer", { status: second.status, body: second.body }, { status: 200, body: { text: "تقرير ثانٍ" } });
        note(
          "the pkg reached the model as the user message",
          stub.bodies().map((b) => b?.messages?.[0]),
          [
            { role: "user", content: "الحزمة الأولى" },
            { role: "user", content: "الحزمة الثانية" },
          ],
        );
        note(
          "ledger",
          await ledger(db, "k1"),
          [1, 2].map(() => ({ kind: "session_report", status: "counted", period_start: S_ISO })),
        );
        note("state", await stateOf(db, "k1"), { limited: true, used: 2, allowed: 3 });

        expect(seen).toEqual(want);
      }),
    TIMEOUT,
  );

  it(
    "T13: a model failure, a refusal, an empty answer and a missing key each leave one more released row and no counted row, and a later success is counted so the next request is refused",
    () =>
      withWorld(async ({ db, stub, server, noKey }) => {
        // Done-when "a Mada-side failure doesn't count". On main no released
        // row is written, and the request after the success is 200, not 403.
        await seedPlans(db, 1);
        const owner = await clinicWith(server, db, "k1", ACTIVE_INDIVIDUAL);
        const keyless = await noKey();
        const { seen, want, note } = notes();

        const released = async (label: string, n: number) => {
          note(`${label}: released rows`, await countOf(db, "k1", "released"), n);
          note(`${label}: counted rows`, await countOf(db, "k1", "counted"), 0);
          note(`${label}: state`, await stateOf(db, "k1"), { limited: true, used: 0, allowed: 1 });
        };

        stub.next({ kind: "error500" });
        const failed = await report(server, owner);
        note("model failure", { status: failed.status, body: failed.body }, { status: 502, body: { error: "upstream_failed" } });
        await released("model failure", 1);

        stub.next({ kind: "refusal" });
        const refused = await report(server, owner);
        note("refusal", { status: refused.status, body: refused.body }, { status: 502, body: { error: "refusal" } });
        await released("refusal", 2);

        stub.next({ kind: "empty" });
        const empty = await report(server, owner);
        note("empty answer", { status: empty.status, body: empty.body }, { status: 502, body: { error: "empty_response" } });
        await released("empty answer", 3);

        const noKeyAnswer = await report(keyless, owner);
        note("no key", { status: noKeyAnswer.status, body: noKeyAnswer.body }, { status: 503, body: { error: "not_configured" } });
        await released("no key", 4);

        stub.next({ kind: "text", text: DEFAULT_TEXT });
        const ok = await report(server, owner);
        note("success", { status: ok.status, body: ok.body }, { status: 200, body: { text: DEFAULT_TEXT } });
        note("success: counted rows", await countOf(db, "k1", "counted"), 1);
        const next = await report(server, owner);
        note("the next request", { status: next.status, body: next.body }, { status: 403, body: USED_UP_BODY });
        note("stub calls (four failures, one success; the refused one never calls)", stub.calls(), 4);

        expect(seen).toEqual(want);
      }),
    TIMEOUT,
  );

  it(
    "T14: requests refused before the model (bad JSON, no pkg, a 60001-character pkg) reserve nothing and call nothing, and a read_only clinic is refused clinic_read_only with no new row",
    () =>
      withWorld(async ({ db, stub, server }) => {
        // A guard: green on main, and it must stay green. It fails if the
        // reservation moves ahead of the body checks or the read-only gate.
        await seedPlans(db, 1);
        const owner = await clinicWith(server, db, "k1", ACTIVE_INDIVIDUAL);
        const { seen, want, note } = notes();

        const badJson = await call(server, "POST", "/api/report", owner, "{not json");
        const noPkg = await call(server, "POST", "/api/report", owner, "{}");
        const tooLarge = await report(server, owner, "ا".repeat(60_001));
        note("bad JSON", { status: badJson.status, body: badJson.body }, { status: 400, body: { error: "invalid_json" } });
        note("{}", { status: noPkg.status, body: noPkg.body }, { status: 400, body: { error: "invalid_body" } });
        note("60001 characters", { status: tooLarge.status, body: tooLarge.body }, { status: 413, body: { error: "too_large" } });
        note("ledger after the three", await ledger(db, "k1"), []);
        note("stub calls after the three", stub.calls(), 0);

        // The allowance used up, then the clinic goes read_only.
        await takeSlot(db, "k1", "counted");
        await founder(db, "k1", `status = 'read_only'`);
        const before = await ledger(db, "k1");
        const readOnly = await report(server, owner);
        note("read_only with the allowance used up: error", readOnly.body?.error, "clinic_read_only");
        note("read_only: status", readOnly.status, 403);
        note("read_only: ledger", await ledger(db, "k1"), before);
        note("read_only: stub calls", stub.calls(), 0);

        expect(seen).toEqual(want);
      }),
    TIMEOUT,
  );

  it(
    "T15: five parallel requests with one slot left give one 200 and four 403 report_allowance_used, one model call and one counted row",
    () =>
      withWorld(async ({ db, stub, server }) => {
        // Done-when "no overshoot". On main: five 200s and five stub calls.
        await seedPlans(db, 1);
        const owner = await clinicWith(server, db, "k1", ACTIVE_INDIVIDUAL);
        stub.setDefault({ kind: "text", text: DEFAULT_TEXT, delayMs: 1500 });
        const { seen, want, note } = notes();

        const answers = await Promise.all([1, 2, 3, 4, 5].map((i) => report(server, owner, `${PKG} ${i}`)));
        note("statuses", answers.map((a) => a.status).sort(), [200, 403, 403, 403, 403]);
        note(
          "the four refusals",
          answers.filter((a) => a.status === 403).map((a) => a.body),
          [USED_UP_BODY, USED_UP_BODY, USED_UP_BODY, USED_UP_BODY],
        );
        note("the success", answers.filter((a) => a.status === 200).map((a) => a.body), [{ text: DEFAULT_TEXT }]);
        note("stub calls", stub.calls(), 1);
        note("ledger", await ledger(db, "k1"), [{ kind: "session_report", status: "counted", period_start: S_ISO }]);

        expect(seen).toEqual(want);
      }),
    TIMEOUT,
  );

  it(
    "T16: a trialing clinic and an active Clinic-plan clinic make three reports each, all 200, six model calls and no ledger row",
    () =>
      withWorld(async ({ db, stub, server }) => {
        // A guard: green on main, and it must stay green. It fails if an
        // unlimited clinic is refused or writes a row.
        await seedPlans(db, 1);
        const trial = await clinicWith(server, db, "k1", TRIALING);
        const clinicPlan = await clinicWith(server, db, "k2", ACTIVE_CLINIC);
        const { seen, want, note } = notes();

        for (const [label, cookie] of [
          ["trialing", trial],
          ["active Clinic plan", clinicPlan],
        ] as const) {
          const answers = [];
          for (let i = 0; i < 3; i++) answers.push(await report(server, cookie, `${PKG} ${i}`));
          note(`${label}: answers`, answers.map((a) => ({ status: a.status, body: a.body })), [1, 2, 3].map(() => ({ status: 200, body: { text: DEFAULT_TEXT } })));
        }
        note("stub calls", stub.calls(), 6);
        note("ledger rows", (await db.query(`SELECT count(*)::int AS n FROM report_generations`))[0].n, 0);

        expect(seen).toEqual(want);
      }),
    TIMEOUT,
  );

  it(
    "T17: the owner's billing page of an Individual clinic with two counted, one released and one live reserved row shows the reports row ٢ من ٣ and the unlimited clinics' pages show none",
    () =>
      withWorld(async ({ db, server }) => {
        // Done-when "the owner sees used and allowed". On main there is no
        // reports row. It fails if used includes released or reserved rows.
        await seedPlans(db, 3);
        const owner = await clinicWith(server, db, "k1", ACTIVE_INDIVIDUAL);
        const clinicPlan = await clinicWith(server, db, "k2", ACTIVE_CLINIC);
        const trial = await clinicWith(server, db, "k3", TRIALING);
        await takeSlot(db, "k1", "counted");
        await takeSlot(db, "k1", "counted");
        await takeSlot(db, "k1", "released");
        await takeSlot(db, "k1", null);
        const { seen, want, note } = notes();

        const reportsCell = (html: string) => {
          const m = html.match(/<strong\b[^>]*\bdata-billing="reports"[^>]*>([\s\S]*?)<\/strong>/);
          return m === null ? null : m[1].replace(/<!--.*?-->/g, "").trim();
        };
        const page = await call(server, "GET", "/subscription", owner);
        note("the owner's page status", page.status, 200);
        note("<h3>التقارير</h3>", page.text.includes("<h3>التقارير</h3>"), true);
        note("the label", page.text.includes("التقارير المولدة في هذه الفترة"), true);
        note('[data-billing="reports"] text', reportsCell(page.text), "٢ من ٣");

        for (const [label, cookie] of [
          ["active Clinic plan", clinicPlan],
          ["trialing", trial],
        ] as const) {
          const other = await call(server, "GET", "/subscription", cookie);
          note(`${label}: page status`, other.status, 200);
          note(`${label}: reports row`, other.text.includes('data-billing="reports"'), false);
        }

        expect(seen).toEqual(want);
      }),
    TIMEOUT,
  );
});
