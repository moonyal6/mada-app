import { rmSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import { describe, expect, it } from "vitest";
import {
  SERVER_START_MS,
  UNKNOWN_SESSION_COOKIE,
  createTestDb,
  makeDataDir,
  migrate,
  signIn,
  startServer,
  withCleanup,
  type Server,
  type TestDb,
} from "./pg/harness.mjs";

// T18, T19, T20 and T23 of #142 (Cancel a subscription), part 142c-0: the
// owner's cancel and undo through `next start` against the fake provider,
// written before the implementation, in a separate session, from the approved
// spec (v2). PR 142c-0 ships them with no app code, so they are red on main by
// design, until 142c merges. 142a and 142b (migration 0029, card removal in the
// renewals pass) are on main, so the database half and the pass work; what is
// missing is the two routes, the page's cancel card and the three db.ts exports.
//
// What each does on main:
//  - T18: POST /api/subscription/cancel answers the app's 404 page, not 401, 403,
//    503, 200 or 409 (the first check, signed out, fails).
//  - T19: POST /api/subscription/cancel/undo answers the app's 404 page.
//  - T20: the page has no `[data-cancel]` (the cancel card), so the first
//    comparison (an active owner's card) fails; the later steps need the cancel
//    route, which answers 404.
//  - T23: the cancel POST answers 404, so X is never cancelled and the setup fails.
//
// The helpers are copied from pg-plan-change-api.test.ts and
// pg-cancel-cards-api.test.ts; nothing is shared. These tests use a FIXED CLOCK:
// a clinic first pays a real checkout (3 seats) for its token, the founder (as
// admin, cause `founder`, with a reason) puts its period at [S, E], and only then
// `setClock(db, T0)` replaces public.billing_now() in that test's own database
// (never later than the real now). S = 2026-02-28T21:00:00Z (Riyadh 1 March),
// E = 2026-03-31T21:00:00Z (Riyadh 1 April); T0 = 2026-03-11T07:00:00Z. "Active
// clinic X/3" is the owner and two therapists (3 seats, 3 active accounts).
// Every payments server gets MADA_PAYMENTS "fake", RAILWAY_ENVIRONMENT_NAME ""
// and MADA_RENEWALS_SECRET "s" x 40 plus a newline; callers send
// `Authorization: Bearer ` + "s" x 40. The Arabic strings of D12 and #137 are
// copied as literal characters.

const TIMEOUT = 4 * SERVER_START_MS + 300_000;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const REASON = "تعديل المؤسس للاختبار";
const CLINIC_PRICE = 15000;
const SEATS = 3;
const SECRET = "s".repeat(40);
const ENV_SECRET = SECRET + "\n";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const JOB_URL = pathToFileURL(path.join(ROOT, "scripts", "subscription-job.mjs")).href;

const S = "2026-02-28T21:00:00Z";
const E = "2026-03-31T21:00:00Z";
const T0 = "2026-03-11T07:00:00Z";
const T0_MINUS_1_MIN = "2026-03-11T06:59:00Z";

const INDIVIDUAL_PLAN_NAME = "الفردي";
const CLINIC_PLAN_NAME = "العيادة";
const INDIVIDUAL_PRICE = 20000;

// D12's copy at E (1 April 2026), and #137's and #138's strings the page shows.
const CANCEL_TITLE = "إلغاء الاشتراك";
const CANCEL_TEXT_E =
  "تعمل العيادة كالمعتاد حتى نهاية الفترة المدفوعة، وابتداءً من ١ أبريل ٢٠٢٦ تصبح في وضع القراءة فقط. لا يُحذف شيء، وتبقى كل البيانات متاحة للاطلاع والتصدير. لا تُخصم أي دفعة بعد ذلك، ولا يُسترد مبلغ عن الأيام المتبقية من الفترة الحالية. تُحذف البطاقة المحفوظة عند انتهاء الفترة، ويمكنك التراجع عن الإلغاء قبل ١ أبريل ٢٠٢٦.";
const UNDO_TEXT_E = "يمكنك التراجع عن الإلغاء قبل ١ أبريل ٢٠٢٦، فيعود الاشتراك نشطاً ويُجدَّد تلقائياً في ١ أبريل ٢٠٢٦.";
const STATUS_CANCELLED = "ملغى";
const STATUS_READ_ONLY = "قراءة فقط";
const MEANING_CANCELLED_E = "الاشتراك ملغى. تعمل العيادة كالمعتاد، وابتداءً من ١ أبريل ٢٠٢٦ تصبح في وضع القراءة فقط.";
const NO_CHARGE = "لا توجد دفعة مجدولة.";
const NO_CARD = "لا توجد بطاقة محفوظة.";
const CONTACT = "لتغيير الخطة أو عدد المقاعد أو للدفع تواصل مع فريق مدى.";
const CHECKOUT_TITLE = "اختر خطتك";

// #142 (PR 142b-0): ZERO has cards_removed and cards_failed (merged).
const ZERO = { renewed: 0, past_due: 0, declined: 0, no_card: 0, pending: 0, not_applied: 0, skipped: 0, failed: 0, cards_removed: 0, cards_failed: 0 };
const counts = (some: Partial<typeof ZERO>) => ({ ...ZERO, ...some });

type Defer = (cleanup: () => unknown) => void;
type Env = { db: TestDb; server: Server };
type Login = { cookie: string; token: string; staffId: string };

/* ─── Database ─────────────────────────────────────────────────────────── */

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

type Snap = Record<string, string[]>;

/** Every row of every table in public, as text, sorted, by table (one connection). */
async function snapshot(db: TestDb, skip: string[] = []): Promise<Snap> {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    const tables = (await client.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`)).rows
      .map((r) => r.tablename as string)
      .filter((t) => !skip.includes(t));
    const out: Snap = {};
    for (const t of tables) {
      out[t] = (await client.query(`SELECT x::text AS r FROM ${quoteIdent(t)} x ORDER BY 1`)).rows.map((r) => r.r as string);
    }
    return out;
  } finally {
    await client.end();
  }
}

type Changes = Record<string, { added: string[]; removed: string[] }>;

/** The tables whose rows differ between two snapshots, with the rows that appeared and the rows that went. */
function changedTables(before: Snap, after: Snap): Changes {
  const out: Changes = {};
  for (const t of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const b = before[t] ?? [];
    const a = after[t] ?? [];
    const added = a.filter((r) => !b.includes(r));
    const removed = b.filter((r) => !a.includes(r));
    if (added.length > 0 || removed.length > 0) out[t] = { added, removed };
  }
  return out;
}

/** Sessions and sign-in records move on their own while requests are served; nothing here is about them. */
const SESSION_TABLES = ["auth_sessions", "login_codes", "login_events"];
const snap = (db: TestDb) => snapshot(db, SESSION_TABLES);

async function insertPlan(
  db: TestDb,
  p: { code: string; version: number; nameAr: string; price: number; min: number; max: number; allowance: number | null; features: string[]; active: boolean; isPublic: boolean },
): Promise<void> {
  await db.query(
    `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats,
                       report_allowance_per_seat, features, active, public, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[], $10, $11, $12)`,
    [p.code, p.version, p.nameAr, `Plan ${p.code}`, p.price, p.min, p.max, p.allowance, p.features, p.active, p.isPublic, CREATED_AT],
  );
}

async function seedPlans(db: TestDb): Promise<void> {
  await insertPlan(db, { code: "individual", version: 1, nameAr: INDIVIDUAL_PLAN_NAME, price: INDIVIDUAL_PRICE, min: 1, max: 1, allowance: 30, features: [], active: true, isPublic: true });
  await insertPlan(db, { code: "clinic", version: 1, nameAr: CLINIC_PLAN_NAME, price: 12000, min: 2, max: 6, allowance: null, features: ["impact_dashboard"], active: false, isPublic: true });
  await insertPlan(db, { code: "clinic", version: 2, nameAr: CLINIC_PLAN_NAME, price: CLINIC_PRICE, min: 2, max: 10, allowance: null, features: ["impact_dashboard"], active: true, isPublic: true });
  await insertPlan(db, { code: "enterprise", version: 1, nameAr: "المؤسسات", price: 50000, min: 2, max: 50, allowance: null, features: ["impact_dashboard"], active: true, isPublic: false });
}

/** The founder's hand edit, as admin, in one transaction, with a reason. */
async function founder(db: TestDb, clinic: string, set: string): Promise<void> {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
    await client.query(`UPDATE subscriptions SET reason = $1, ${set} WHERE clinic_id = $2`, [REASON, clinic]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/** Replaces public.billing_now() as admin in this test's own database. Never later than the real now. */
async function setClock(db: TestDb, iso: string): Promise<void> {
  if (!/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(iso)) throw new Error(`setClock: not an instant: ${iso}`);
  if (Date.parse(iso) > Date.now()) throw new Error(`setClock: ${iso} is after the real now`);
  await db.query(
    `CREATE OR REPLACE FUNCTION public.billing_now() RETURNS timestamptz LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$ BEGIN RETURN '${iso}'::timestamptz; END $$`,
  );
}

type Secret = string | null;

/** One database and one server. `payments` false runs the server with no provider. */
async function boot(defer: Defer, payments: boolean, secret: Secret = ENV_SECRET): Promise<Env> {
  const db = await createTestDb();
  defer(db.drop);
  const dataDir = makeDataDir();
  defer(() => rmSync(dataDir, { recursive: true, force: true }));
  const server = await startServer({
    dataDir,
    env: {
      DATABASE_URL: db.url,
      MADA_PAYMENTS: payments ? "fake" : "",
      RAILWAY_ENVIRONMENT_NAME: "",
      MADA_RENEWALS_SECRET: secret ?? "",
    },
  });
  defer(server.stop);
  await migrate(server.base);
  await seedPlans(db);
  return { db, server };
}

/** A second server, with no provider, on the same database as `env`. */
async function bootNoProviderOn(defer: Defer, env: Env): Promise<Server> {
  const dataDir = makeDataDir();
  defer(() => rmSync(dataDir, { recursive: true, force: true }));
  const server = await startServer({
    dataDir,
    env: { DATABASE_URL: env.db.url, MADA_PAYMENTS: "", RAILWAY_ENVIRONMENT_NAME: "", MADA_RENEWALS_SECRET: "" },
  });
  defer(server.stop);
  return server;
}

/** A new clinic (trialing, from the database) with an owner signed in. */
async function addClinic(env: Env, id: string): Promise<Login> {
  await env.db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [id, `عيادة اختبار ${id}`, CREATED_AT]);
  return signIn(env.server.base, env.db, { clinicId: id, role: "owner" });
}

/* ─── HTTP ─────────────────────────────────────────────────────────────── */

type Answer = {
  status: number;
  text: string;
  json: unknown;
  headers: Headers;
  /** The Location header as path and query, or null. */
  location: string | null;
};

type CallOptions = { cookie?: string | null; body?: unknown; rawBody?: string; headers?: Record<string, string> };

async function call(server: Server, method: string, urlPath: string, o: CallOptions = {}): Promise<Answer> {
  const headers: Record<string, string> = { ...o.headers };
  if (o.cookie) headers.cookie = o.cookie;
  let body: string | undefined;
  if (o.rawBody !== undefined) {
    body = o.rawBody;
  } else if (o.body !== undefined) {
    body = JSON.stringify(o.body);
    headers["content-type"] = "application/json";
  }
  let res: Response;
  try {
    res = await fetch(server.base + urlPath, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    throw new Error(`${method} ${urlPath} got no response within 30000 ms: ${(e as Error).message}`);
  }
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  const location = res.headers.get("location");
  const parsed = location === null ? null : new URL(location, server.base);
  return { status: res.status, text, json, headers: res.headers, location: parsed === null ? null : parsed.pathname + parsed.search };
}

const noStore = (a: Answer) => (a.headers.get("cache-control") ?? "").includes("no-store");

/** Records a mismatch (label, what came, what was wanted) when the answer isn't `status` with the JSON `json`, JSON and no-store. */
function want(wrong: string[], label: string, a: Answer, status: number, json: unknown): void {
  const ok = a.status === status && a.json !== null && isDeepStrictEqual(a.json, json) && noStore(a);
  if (!ok) {
    wrong.push(`${label}: got ${a.status} ${a.text.slice(0, 120)} (no-store: ${noStore(a)}), want ${status} ${JSON.stringify(json)} with no-store`);
  }
}

/** The renewals route with the right bearer. */
const renewalsCall = (server: Server) =>
  call(server, "POST", "/api/payments/renewals", { headers: { authorization: `Bearer ${SECRET}` } });

/** A POST to the renewals route that must answer 200 with exactly `expected` counts. */
async function pass(server: Server, expected: Partial<typeof ZERO>, label: string): Promise<void> {
  const a = await renewalsCall(server);
  const wrong: string[] = [];
  want(wrong, label, a, 200, { ok: true, counts: counts(expected) });
  expect(wrong, label).toEqual([]);
}

const checkoutCall = (server: Server, cookie: string | null, body: unknown) =>
  call(server, "POST", "/api/subscription/checkout", { cookie, body });
const simulateCall = (server: Server, cookie: string | null, body: unknown) =>
  call(server, "POST", "/api/payments/simulate", { cookie, body });
const returnCall = (server: Server, id: string) => call(server, "GET", `/api/subscription/checkout/return?id=${encodeURIComponent(id)}`);

type Delivery = { body: string; headers: Record<string, string> };

/** A hosted payment's id from an answer's redirectUrl, or "". */
function payIdOf(a: Answer): string {
  const url = (a.json as { redirectUrl?: unknown } | null)?.redirectUrl;
  if (typeof url !== "string") return "";
  return new URL(url).searchParams.get("id") ?? "";
}
/* ─── Steps ────────────────────────────────────────────────────────────── */

/** A checkout start that must succeed: returns the provider's payment id. */
async function start(env: Env, cookie: string, seats: number) {
  const a = await checkoutCall(env.server, cookie, { planCode: "clinic", seats });
  expect({ status: a.status, "has redirectUrl": typeof (a.json as { redirectUrl?: unknown } | null)?.redirectUrl }, `start x ${seats}: ${a.text.slice(0, 120)}`).toEqual({
    status: 200,
    "has redirectUrl": "string",
  });
  return payIdOf(a);
}

/** The payer on the hosted page, through the owner-gated simulate route. */
async function complete(env: Env, cookie: string, payId: string, outcome: "succeed" | "decline") {
  const a = await simulateCall(env.server, cookie, { action: "complete", paymentId: payId, outcome });
  expect({ status: a.status, json: a.json }, `complete ${outcome} ${payId}`).toEqual({ status: 200, json: { ok: true } });
}

/** Takes the queued webhook deliveries through the simulate route. */
async function takeDeliveries(env: Env, cookie: string): Promise<Delivery[]> {
  const a = await simulateCall(env.server, cookie, { action: "webhooks" });
  expect(a.status, `webhooks: ${a.text.slice(0, 120)}`).toBe(200);
  const deliveries = (a.json as { deliveries?: unknown }).deliveries;
  expect(Array.isArray(deliveries), "webhooks: deliveries is an array").toBe(true);
  return deliveries as Delivery[];
}

/** A clinic that pays for clinic, SEATS seats, through checkout (real clock); its checkout deliveries are drained. Returns the owner. */
async function payClinic(env: Env, id: string): Promise<Login> {
  const owner = await addClinic(env, id);
  const payId = await start(env, owner.cookie, SEATS);
  await complete(env, owner.cookie, payId, "succeed");
  const r = await returnCall(env.server, payId);
  expect({ status: r.status, to: r.location }, `${id}: the return`).toEqual({ status: 303, to: "/subscription?checkout=paid" });
  await takeDeliveries(env, owner.cookie);
  return owner;
}
/** "Active clinic id/3": paid through checkout, the founder sets the period to [S, E], and two therapists make 3 used. The clock is the caller's. */
async function readyClinic(env: Env, id: string): Promise<{ owner: Login; therapists: Login[] }> {
  const owner = await payClinic(env, id);
  await founder(env.db, id, `current_period_start = '${S}', current_period_end = '${E}'`);
  const therapists = [
    await signIn(env.server.base, env.db, { clinicId: id, role: "therapist" }),
    await signIn(env.server.base, env.db, { clinicId: id, role: "therapist" }),
  ];
  return { owner, therapists };
}
type Row = Record<string, unknown>;

async function subOf(db: TestDb, clinic: string): Promise<Row> {
  return (
    await db.query(
      `SELECT s.status, s.plan_code, s.plan_version, s.seats, c.seat_limit,
              floor(extract(epoch FROM s.current_period_start) * 1000)::float8 AS start_ms,
              floor(extract(epoch FROM s.current_period_end) * 1000)::float8 AS end_ms
       FROM subscriptions s JOIN clinics c ON c.id = s.clinic_id WHERE s.clinic_id = $1`,
      [clinic],
    )
  )[0];
}
/* ─── HTML ─────────────────────────────────────────────────────────────── */

type Page = { status: number; html: string; location: string | null };

/** One GET, never following a redirect. React's text separators (`<!-- -->`) are removed from the HTML. */
async function get(server: Server, urlPath: string, cookie: string | null): Promise<Page> {
  const headers: Record<string, string> = {};
  if (cookie !== null) headers.cookie = cookie;
  const res = await fetch(server.base + urlPath, { headers, redirect: "manual", signal: AbortSignal.timeout(20_000) });
  const html = (await res.text()).replace(/<!--[\s\S]*?-->/g, "");
  const location = res.headers.get("location");
  return { status: res.status, html, location: location === null ? null : new URL(location, server.base).pathname };
}

/** The visible text of the first element carrying `attr="value"` (or the bare attribute), tags removed and trimmed, or null. */
function textOfMarker(html: string, attr: string, value?: string): string | null {
  const m = new RegExp(`<([a-z0-9]+)\\b[^>]*\\b${attr}${value === undefined ? "" : `="${value}"`}(?=[\\s>=])[^>]*>([\\s\\S]*?)</\\1>`).exec(html);
  return m === null ? null : m[2].replace(/<[^>]*>/g, "").trim();
}

const countOf = (html: string, attr: string, value?: string) =>
  (html.match(new RegExp(`\\b${attr}${value === undefined ? "(?=[\\s>=])" : `="${value}"`}`, "g")) ?? []).length;

const cancelCall = (server: Server, cookie: string | null, rawBody?: string) =>
  call(server, "POST", "/api/subscription/cancel", { cookie, rawBody });
const undoCall = (server: Server, cookie: string | null, rawBody?: string) =>
  call(server, "POST", "/api/subscription/cancel/undo", { cookie, rawBody });
const changeCall = (server: Server, cookie: string | null, body: unknown) =>
  call(server, "POST", "/api/subscription/change", { cookie, body });

/** The clinic's cancellation rows, oldest first. */
const cancellationsOf = (db: TestDb, clinic: string) =>
  db.query(`SELECT kind, requested_by FROM subscription_cancellations WHERE clinic_id = $1 ORDER BY id`, [clinic]);

/** Whether the clinic still has its saved card and token rows. */
async function cardRows(db: TestDb, clinic: string): Promise<{ cards: number; tokens: number }> {
  return {
    cards: Number((await db.query(`SELECT count(*)::int AS n FROM subscription_cards WHERE clinic_id = $1`, [clinic]))[0].n),
    tokens: Number((await db.query(`SELECT count(*)::int AS n FROM subscription_card_tokens WHERE clinic_id = $1`, [clinic]))[0].n),
  };
}

type Job = {
  runSubscriptionJob: (options: {
    connectionString: string;
    now: Date;
    report: (error: unknown, context: { clinicId: string | null }) => void | Promise<void>;
  }) => Promise<{ changed: { clinicId: string; from: string; to: string }[]; failed: { clinicId: string; code: string | null }[] }>;
};

/** One run of the subscription job as admin at `now`; it must report and fail nothing. */
async function runJob(db: TestDb, now: string): Promise<{ clinicId: string; from: string; to: string }[]> {
  const job = (await import(/* @vite-ignore */ JOB_URL)) as Job;
  const reported: unknown[] = [];
  const ran = await job.runSubscriptionJob({
    connectionString: db.ownerUrl,
    now: new Date(now),
    report: (e) => {
      reported.push(e);
    },
  });
  expect({ reported: reported.length, failed: ran.failed }, "the job ran clean").toEqual({ reported: 0, failed: [] });
  return ran.changed;
}

/** What the owner's page shows of the cancel card, the change form, the contact line and the checkout form. */
function pageOf(p: Page) {
  return {
    status: p.status,
    "cancel cards": countOf(p.html, "data-cancel"),
    "change forms": countOf(p.html, "data-change"),
    "checkout title": p.html.includes(CHECKOUT_TITLE),
    "data-plan": countOf(p.html, "data-plan"),
    contact: p.html.includes(CONTACT),
  };
}

/** The first <h3> after the opening of the cancel card, before its text, or null. */
function cancelHeading(html: string): string | null {
  const start = html.search(/\bdata-cancel(?=[\s>=])/);
  if (start < 0) return null;
  const rest = html.slice(start);
  const m = /<h3\b[^>]*>([\s\S]*?)<\/h3>/.exec(rest);
  const textAt = rest.search(/\bdata-cancel-text(?=[\s>=])/);
  if (m === null || (textAt >= 0 && m.index > textAt)) return null;
  return m[1].replace(/<[^>]*>/g, "").trim();
}

/** The cancel card as it reads: its heading, its text and the buttons it holds. */
function cancelCardOf(p: Page) {
  return {
    heading: cancelHeading(p.html),
    text: textOfMarker(p.html, "data-cancel-text"),
    submit: countOf(p.html, "data-cancel-submit"),
    undo: countOf(p.html, "data-cancel-undo"),
  };
}

/** The owner's page rows: the status, its meaning, the next charge and the saved card. */
const billingOf = (p: Page) => ({
  status: textOfMarker(p.html, "data-billing", "status"),
  meaning: textOfMarker(p.html, "data-billing", "meaning"),
  "next charge": textOfMarker(p.html, "data-billing", "next-charge"),
  card: textOfMarker(p.html, "data-billing", "card"),
});

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("the owner's cancel and undo, through next start (#142)", () => {
  it(
    "T18: the cancel route checks in order, 401 then 403 then 503, ignores the body, answers 200 cancelled with no-store and a cancelled row, then 409 cancel_not_allowed (again, or a trialing owner), and 409 payment_in_progress for a change payment started a minute earlier; every refusal writes nothing",
    () =>
      withCleanup(async (defer) => {
        // On main every call answers the app's 404 page.
        const env = await boot(defer, true);
        const { db, server } = env;
        const kx = await readyClinic(env, "kx");
        const ky = await readyClinic(env, "ky");
        const kz = await readyClinic(env, "kz");
        const kk = await readyClinic(env, "kk");
        const trialing = await addClinic(env, "kt");
        const noProvider = await bootNoProviderOn(defer, env);

        // K's owner starts a change payment (a hosted payment, not completed) one clock-minute before the cancels.
        await setClock(db, T0_MINUS_1_MIN);
        const started = await changeCall(server, kk.owner.cookie, { planCode: "clinic", seats: 5 });
        expect({ status: started.status, "has redirectUrl": typeof (started.json as { redirectUrl?: unknown } | null)?.redirectUrl }, `K's change payment: ${started.text.slice(0, 120)}`).toEqual({
          status: 200,
          "has redirectUrl": "string",
        });
        await setClock(db, T0);

        const before = await snap(db);
        const wrong: string[] = [];
        // 401 before everything: with a provider and without one.
        for (const [label, cookie] of [
          ["no cookie", null],
          ["unknown session", UNKNOWN_SESSION_COOKIE],
        ] as const) {
          want(wrong, `signed out, ${label}`, await cancelCall(server, cookie), 401, { error: "signed_out" });
          want(wrong, `signed out, ${label}, no provider`, await cancelCall(noProvider, cookie), 401, { error: "signed_out" });
        }
        // 403 before 503.
        want(wrong, "therapist", await cancelCall(server, kx.therapists[0].cookie), 403, { error: "forbidden" });
        want(wrong, "therapist, no provider", await cancelCall(noProvider, kx.therapists[0].cookie), 403, { error: "forbidden" });
        // 503 for an owner with no provider.
        want(wrong, "owner, no provider", await cancelCall(noProvider, kx.owner.cookie), 503, { error: "payments_unavailable" });
        // The database's refusals.
        want(wrong, "a trialing owner", await cancelCall(server, trialing.cookie), 409, { error: "cancel_not_allowed" });
        want(wrong, "K: a change payment started a minute ago", await cancelCall(server, kk.owner.cookie), 409, { error: "payment_in_progress" });
        expect(wrong, "the refusals").toEqual([]);
        expect(changedTables(before, await snap(db)), "nothing is written by any refusal").toEqual({});
        expect(await cancellationsOf(db, "kx"), "no cancellation row for kx").toEqual([]);
        expect(await subOf(db, "kk"), "K is still active").toMatchObject({ status: "active", seats: SEATS });

        // The owner cancels: with a body that isn't JSON, with none, with a JSON object. The body is ignored.
        const answers: string[] = [];
        want(answers, "kx, a body that is not JSON", await cancelCall(server, kx.owner.cookie, "not json"), 200, { cancelled: true });
        want(answers, "ky, no body", await cancelCall(server, ky.owner.cookie), 200, { cancelled: true });
        want(answers, "kz, a JSON object", await cancelCall(server, kz.owner.cookie, JSON.stringify({ planCode: "individual", seats: 1 })), 200, { cancelled: true });
        expect(answers, "the cancels").toEqual([]);
        for (const [id, owner] of [
          ["kx", kx.owner],
          ["ky", ky.owner],
          ["kz", kz.owner],
        ] as const) {
          expect(await subOf(db, id), `${id}: cancelled, plan, seats and limit kept`).toMatchObject({ status: "cancelled", plan_code: "clinic", seats: SEATS, seat_limit: SEATS });
          expect(await cancellationsOf(db, id), `${id}: one cancel row, by its owner`).toEqual([{ kind: "cancel", requested_by: owner.staffId }]);
        }

        // Again: nothing to cancel.
        const afterCancel = await snap(db);
        want(wrong, "kx again", await cancelCall(server, kx.owner.cookie), 409, { error: "cancel_not_allowed" });
        expect(wrong, "the repeat").toEqual([]);
        expect(changedTables(afterCancel, await snap(db)), "a repeat writes nothing").toEqual({});
      }),
    TIMEOUT,
  );

  it(
    "T19: the undo route checks in order, 401, 403, 503, answers 200 resumed for the owner of a cancelled clinic and then 409 undo_not_allowed, and 409 undo_not_allowed once the clock is at the period end; every refusal writes nothing",
    () =>
      withCleanup(async (defer) => {
        // On main every call answers the app's 404 page.
        const env = await boot(defer, true);
        const { db, server } = env;
        const kx = await readyClinic(env, "kx");
        const noProvider = await bootNoProviderOn(defer, env);
        await setClock(db, T0);

        const wrong: string[] = [];
        const before = await snap(db);
        for (const [label, cookie] of [
          ["no cookie", null],
          ["unknown session", UNKNOWN_SESSION_COOKIE],
        ] as const) {
          want(wrong, `signed out, ${label}`, await undoCall(server, cookie), 401, { error: "signed_out" });
          want(wrong, `signed out, ${label}, no provider`, await undoCall(noProvider, cookie), 401, { error: "signed_out" });
        }
        want(wrong, "therapist", await undoCall(server, kx.therapists[0].cookie), 403, { error: "forbidden" });
        want(wrong, "therapist, no provider", await undoCall(noProvider, kx.therapists[0].cookie), 403, { error: "forbidden" });
        want(wrong, "owner, no provider", await undoCall(noProvider, kx.owner.cookie), 503, { error: "payments_unavailable" });
        expect(wrong, "401, 403 and 503").toEqual([]);
        expect(changedTables(before, await snap(db)), "nothing is written by them").toEqual({});

        // The owner cancels, undoes, and cannot undo twice.
        want(wrong, "the cancel", await cancelCall(server, kx.owner.cookie), 200, { cancelled: true });
        want(wrong, "the undo", await undoCall(server, kx.owner.cookie, "not json"), 200, { resumed: true });
        expect(wrong, "the cancel and the undo").toEqual([]);
        expect(await subOf(db, "kx"), "active again, nothing else changed").toMatchObject({ status: "active", plan_code: "clinic", seats: SEATS, seat_limit: SEATS });
        expect((await cancellationsOf(db, "kx")).map((r) => r.kind), "the rows: cancel, undo").toEqual(["cancel", "undo"]);
        const afterUndo = await snap(db);
        want(wrong, "the undo again", await undoCall(server, kx.owner.cookie), 409, { error: "undo_not_allowed" });
        expect(wrong, "the second undo").toEqual([]);
        expect(changedTables(afterUndo, await snap(db)), "the second undo writes nothing").toEqual({});

        // Cancelled again, then the period ends: the undo is refused.
        want(wrong, "the second cancel", await cancelCall(server, kx.owner.cookie), 200, { cancelled: true });
        expect(wrong, "the second cancel").toEqual([]);
        await setClock(db, E);
        const atE = await snap(db);
        want(wrong, "the undo at E", await undoCall(server, kx.owner.cookie), 409, { error: "undo_not_allowed" });
        expect(wrong, "the undo at E").toEqual([]);
        expect(await subOf(db, "kx"), "still cancelled").toMatchObject({ status: "cancelled" });
        expect(changedTables(atE, await snap(db)), "the undo at E writes nothing").toEqual({});
        expect((await cancellationsOf(db, "kx")).map((r) => r.kind), "the rows: cancel, undo, cancel").toEqual(["cancel", "undo", "cancel"]);
      }),
    TIMEOUT,
  );

  it(
    "T20: an active owner's page shows the cancel card (title, text for E, one submit button) beside the change form and no contact line; after a cancel it shows ملغى, its meaning, no charge, the undo card and no change form, contact line or checkout form; at E it shows the contact line and no card; after the pass and the job it shows قراءة فقط, no card saved and the checkout form; an override, a founder-made cancel, past_due, trialing and a server with no provider show no card",
    () =>
      withCleanup(async (defer) => {
        // On main there is no [data-cancel] on any page.
        const env = await boot(defer, true);
        const { db, server } = env;
        const kx = await readyClinic(env, "kx");
        const ko = await readyClinic(env, "ko");
        const kf = await readyClinic(env, "kf");
        const kp = await readyClinic(env, "kp");
        const kn = await readyClinic(env, "kn");
        const trialing = await addClinic(env, "kt");
        await founder(db, "ko", `price_per_seat_override_halalas = 14000`);
        await founder(db, "kf", `status = 'cancelled'`);
        await founder(db, "kp", `status = 'past_due'`);
        const noProvider = await bootNoProviderOn(defer, env);
        await setClock(db, T0);

        const seen: Record<string, unknown> = {};
        const wanted: Record<string, unknown> = {};
        const note = (label: string, got: unknown, expected: unknown) => {
          seen[label] = got;
          wanted[label] = expected;
        };
        const NO_CARD_PAGE = { status: 200, "cancel cards": 0, "change forms": 0 };
        const noCard = (p: Page) => ({ status: p.status, "cancel cards": countOf(p.html, "data-cancel"), "change forms": countOf(p.html, "data-change") });

        // Active X at T0: the card beside the change form, no contact line, no checkout form.
        const active = await get(server, "/subscription", kx.owner.cookie);
        note("active: the page", pageOf(active), { status: 200, "cancel cards": 1, "change forms": 1, "checkout title": false, "data-plan": 0, contact: false });
        note("active: the card", cancelCardOf(active), { heading: CANCEL_TITLE, text: CANCEL_TEXT_E, submit: 1, undo: 0 });

        // The controls: no cancel card.
        note("an override", pageOf(await get(server, "/subscription", ko.owner.cookie)), { status: 200, "cancel cards": 0, "change forms": 0, "checkout title": false, "data-plan": 0, contact: true });
        note("a founder-made cancel", pageOf(await get(server, "/subscription", kf.owner.cookie)), { status: 200, "cancel cards": 0, "change forms": 0, "checkout title": false, "data-plan": 0, contact: true });
        note("past_due", pageOf(await get(server, "/subscription", kp.owner.cookie)), { status: 200, "cancel cards": 0, "change forms": 0, "checkout title": false, "data-plan": 0, contact: true });
        note("an active owner, no provider", pageOf(await get(noProvider, "/subscription", kn.owner.cookie)), { status: 200, "cancel cards": 0, "change forms": 0, "checkout title": false, "data-plan": 0, contact: true });
        // A trialing owner with a provider is offered #138's checkout form; with no provider it sees the contact line.
        note("trialing, with a provider", noCard(await get(server, "/subscription", trialing.cookie)), NO_CARD_PAGE);
        note("trialing, no provider", pageOf(await get(noProvider, "/subscription", trialing.cookie)), { status: 200, "cancel cards": 0, "change forms": 0, "checkout title": false, "data-plan": 0, contact: true });

        // After a cancel: the status, the undo card, and none of the other forms.
        const cancelled = await cancelCall(server, kx.owner.cookie);
        expect({ status: cancelled.status, json: cancelled.json }, `the cancel: ${cancelled.text.slice(0, 120)}`).toEqual({ status: 200, json: { cancelled: true } });
        const after = await get(server, "/subscription", kx.owner.cookie);
        note("cancelled: the page", pageOf(after), { status: 200, "cancel cards": 1, "change forms": 0, "checkout title": false, "data-plan": 0, contact: false });
        note(
          "cancelled: the rows",
          { status: billingOf(after).status, meaning: billingOf(after).meaning, "next charge": billingOf(after)["next charge"] },
          { status: STATUS_CANCELLED, meaning: MEANING_CANCELLED_E, "next charge": NO_CHARGE },
        );
        note("cancelled: the card", cancelCardOf(after), { heading: "التراجع عن الإلغاء", text: UNDO_TEXT_E, submit: 0, undo: 1 });

        // At E, before the pass: the clinic is still cancelled, and the card is gone.
        await setClock(db, E);
        const atE = await get(server, "/subscription", kx.owner.cookie);
        note("at E: the page", pageOf(atE), { status: 200, "cancel cards": 0, "change forms": 0, "checkout title": false, "data-plan": 0, contact: true });
        note("at E: the status", billingOf(atE).status, STATUS_CANCELLED);

        // After the pass and the job: read-only, no saved card, the checkout form to subscribe again.
        // A second database holding only X, so that the pass at E renews nobody else.
        const envB = await boot(defer, true);
        const xb = await readyClinic(envB, "kx");
        await setClock(envB.db, T0);
        const cancelledB = await cancelCall(envB.server, xb.owner.cookie);
        expect({ status: cancelledB.status, json: cancelledB.json }, `the cancel in the second database: ${cancelledB.text.slice(0, 120)}`).toEqual({ status: 200, json: { cancelled: true } });
        await setClock(envB.db, E);
        await pass(envB.server, { cards_removed: 1 }, "the renewals pass at E");
        const moved = await runJob(envB.db, E);
        expect(moved, "the job moved X to read_only").toContainEqual({ clinicId: "kx", from: "cancelled", to: "read_only" });
        const ended = await get(envB.server, "/subscription", xb.owner.cookie);
        const endedPage = pageOf(ended);
        note("ended: the rows", { status: billingOf(ended).status, card: billingOf(ended).card, "next charge": billingOf(ended)["next charge"] }, { status: STATUS_READ_ONLY, card: NO_CARD, "next charge": NO_CHARGE });
        note(
          "ended: the forms",
          { status: endedPage.status, "cancel cards": endedPage["cancel cards"], "change forms": endedPage["change forms"], "checkout title": endedPage["checkout title"], "checkout form": endedPage["data-plan"] > 0 },
          { status: 200, "cancel cards": 0, "change forms": 0, "checkout title": true, "checkout form": true },
        );

        expect(seen).toEqual(wanted);
      }),
    TIMEOUT,
  );

  it(
    "T23: after a cancel, the period end, the pass and the job (read_only), the owner's GET /api/export is 200 with the clinic's patients, and a write is 403 clinic_read_only",
    () =>
      withCleanup(async (defer) => {
        // On main the cancel POST answers 404, so X is never cancelled.
        const env = await boot(defer, true);
        const { db, server } = env;
        const kx = await readyClinic(env, "kx");
        await setClock(db, T0);

        const names = ["مريض اختبار أول", "مريض اختبار ثان"];
        const ids: string[] = [];
        for (const name of names) {
          const made = await call(server, "POST", "/api/patients", { cookie: kx.owner.cookie, body: { name, caseKey: "back" } });
          expect(made.status, `creating ${name}: ${made.text.slice(0, 120)}`).toBe(201);
          ids.push((made.json as { patient: { id: string } }).patient.id);
        }

        const wrong: string[] = [];
        want(wrong, "the cancel", await cancelCall(server, kx.owner.cookie), 200, { cancelled: true });
        expect(wrong, "the cancel").toEqual([]);
        // Cancelled, the clinic still works as usual: a write is accepted until E.
        const stillWorks = await call(server, "POST", "/api/patients", { cookie: kx.owner.cookie, body: { name: "مريض قبل الانتهاء", caseKey: "back" } });
        expect(stillWorks.status, "a write while cancelled, before E").toBe(201);
        ids.push((stillWorks.json as { patient: { id: string } }).patient.id);
        names.push("مريض قبل الانتهاء");

        await setClock(db, E);
        await pass(server, { cards_removed: 1 }, "the pass at E");
        expect(await cardRows(db, "kx"), "the card is deleted").toEqual({ cards: 0, tokens: 0 });
        const moved = await runJob(db, E);
        expect(moved, "the job moved X to read_only").toContainEqual({ clinicId: "kx", from: "cancelled", to: "read_only" });
        expect(await subOf(db, "kx"), "X is read_only").toMatchObject({ status: "read_only" });

        const exported = await call(server, "GET", "/api/export", { cookie: kx.owner.cookie });
        expect({ status: exported.status, "content-type": exported.headers.get("content-type") }, `GET /api/export: ${exported.text.slice(0, 120)}`).toEqual({
          status: 200,
          "content-type": "application/json; charset=utf-8",
        });
        const patients = ((exported.json as { patients?: { id: string; name: string }[] } | null)?.patients ?? []).map((p) => ({ id: p.id, name: p.name }));
        expect(
          patients.sort((a, b) => a.id.localeCompare(b.id)),
          "the export holds X's patients",
        ).toEqual(ids.map((id, i) => ({ id, name: names[i] })).sort((a, b) => a.id.localeCompare(b.id)));

        const write = await call(server, "POST", "/api/patients", { cookie: kx.owner.cookie, body: { name: "مريض بعد الانتهاء", caseKey: "back" } });
        expect({ status: write.status, error: (write.json as { error?: unknown } | null)?.error }, "a write while read_only").toEqual({ status: 403, error: "clinic_read_only" });
      }),
    TIMEOUT,
  );
});
