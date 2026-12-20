import { rmSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

// T16 to T21 and T24 of #141 (Change seats or plan), part 141c-0: the owner's
// plan or seat change through `next start` against the fake provider, written
// before the implementation, in a separate session, from the approved spec (v3).
// PR 141c-0 ships them with no app code, so they are red on main by design, until
// 141c merges. 141a and 141b (the migrations 0027 and 0028) are on main, so the
// database half works; what is missing is the two routes, the page's change form
// and the three db.ts exports, and lib/subscription.ts's `prorationHalalas`.
//
// What each does on main:
//  - T16: POST /api/subscription/change answers the app's 404 page, not 401, 403,
//    503, 400, 409 or 502 (the first check, signed out, fails).
//  - T17, T18: the change POST answers 404, not 200, so no change is made.
//  - T19: POST /api/subscription/change/undo answers 404.
//  - T20: the change POST answers 404, not 409 change_not_allowed.
//  - T21: the page has no `[data-change]`, no radio `data-change-plan`, no
//    `data-billing="scheduled"`; it shows the contact line to an active owner.
//  - T24: lib/subscription.ts has no `prorationHalalas`, so the first call throws
//    "is not a function" (the SQL half, `proration_halalas`, is on main).
//
// The helpers are copied from pg-renewal-payment-api.test.ts and
// pg-checkout-api.test.ts; nothing is shared. These tests use a FIXED CLOCK:
// a clinic first pays a real checkout (3 seats) for its token, the founder (as
// admin, cause `founder`, with a reason) puts its period at [S, E], and only then
// `setClock(db, T0)` replaces public.billing_now() in that test's own database
// (never later than the real now). S = 2026-02-28T21:00:00Z (Riyadh 1 March),
// E = 2026-03-31T21:00:00Z (Riyadh 1 April), so D = 31; T0 = 2026-03-11T07:00:00Z
// (Riyadh 11 March 10:00), so d = 21. "ka with 3 used" is the owner and two
// therapists (3 seats, 3 active accounts). Every payments server gets
// MADA_PAYMENTS "fake", RAILWAY_ENVIRONMENT_NAME "" and MADA_RENEWALS_SECRET "s"
// x 40 plus a newline; callers send `Authorization: Bearer ` + "s" x 40.
//
// `prorationHalalas` (T24) is loaded by a computed path, so `tsc` doesn't resolve
// the new name and typecheck stays green on main (as past-due.test.ts did).

const TIMEOUT = 4 * SERVER_START_MS + 300_000;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const REASON = "تعديل المؤسس للاختبار";
const CLINIC_PRICE = 15000;
const SEATS = 3;
const SECRET = "s".repeat(40);
const ENV_SECRET = SECRET + "\n";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SUBSCRIPTION_MODULE = path.join(ROOT, "lib", "subscription.ts");

const S = "2026-02-28T21:00:00Z";
const E = "2026-03-31T21:00:00Z";
const T0 = "2026-03-11T07:00:00Z";
const E_PLUS_1H = "2026-03-31T22:00:00Z";

const ARABIC_DIGITS = "٠١٢٣٤٥٦٧٨٩";
const toAr = (n: number | string) => String(n).replace(/\d/g, (d) => ARABIC_DIGITS[Number(d)]);

// The exact Arabic strings of the spec (D14, T21), copied literally.
const CHANGE_TITLE = "تغيير الخطة أو عدد المقاعد";
const CHANGE_LATER_BUTTON = "جدولة التغيير عند التجديد";
const NO_CHANGE = "هذه خطتك وعدد مقاعدك الحاليان.";
const UNDO_BUTTON = "إلغاء التغيير المجدول";
const CURRENT_PLAN_TEXT = "العيادة، ١٥٠.٠٠ ر.س للمقعد شهرياً (خطتك الحالية)";
const SCHEDULED_TEXT = "تغيير مجدول: ابتداءً من ١ أبريل ٢٠٢٦ تصبح الخطة العيادة وعدد المقاعد ٢.";
const NEXT_CHARGE_TEXT = "٣٠٠.٠٠ ر.س في ١ أبريل ٢٠٢٦";
const SEATS_OVER_3_2 =
  "عدد الحسابات النشطة (٣) أكبر من عدد المقاعد الجديد (٢). لن يُوقَف أي حساب، لكن لن تتمكن من إضافة معالج أو إعادة تفعيل حساب حتى توقف الحسابات الزائدة.";
const LOG_PROVIDER_FAILED = "[payments] plan change could not start the hosted payment";
// #138's and #140's strings, which the page must or must not show.
const CONTACT = "لتغيير الخطة أو عدد المقاعد أو للدفع تواصل مع فريق مدى.";
const CHECKOUT_TITLE = "اختر خطتك";
const CLINIC_PLAN_NAME = "العيادة";
const INDIVIDUAL_PLAN_NAME = "الفردي";
const INDIVIDUAL_PRICE = 20000;

// #142 (PR 142b-0): ZERO gains cards_removed and cards_failed (red on main until 142b merges, by design).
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

// A snapshot without the webhook record, which counts deliveries.
const withoutWebhookRows = (s: Snap): Snap => Object.fromEntries(Object.entries(s).filter(([t]) => t !== "payment_webhook_events"));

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

const changeCall = (server: Server, cookie: string | null, body: unknown, headers?: Record<string, string>) =>
  call(server, "POST", "/api/subscription/change", { cookie, body, headers });
const changeRaw = (server: Server, cookie: string | null, rawBody: string) =>
  call(server, "POST", "/api/subscription/change", { cookie, rawBody });
const undoCall = (server: Server, cookie: string | null, rawBody?: string) =>
  call(server, "POST", "/api/subscription/change/undo", { cookie, rawBody });
const payCall = (server: Server, cookie: string | null) => call(server, "POST", "/api/subscription/pay", { cookie });
const checkoutCall = (server: Server, cookie: string | null, body: unknown) =>
  call(server, "POST", "/api/subscription/checkout", { cookie, body });
const simulateCall = (server: Server, cookie: string | null, body: unknown) =>
  call(server, "POST", "/api/payments/simulate", { cookie, body });
const returnCall = (server: Server, id: string) => call(server, "GET", `/api/subscription/checkout/return?id=${encodeURIComponent(id)}`);

type Delivery = { body: string; headers: Record<string, string> };
const deliverCall = (server: Server, d: Delivery) => call(server, "POST", "/api/payments/webhook", { rawBody: d.body, headers: d.headers });

/** The payment.paid / payment.failed events of a list of deliveries. */
function eventsOf(ds: Delivery[], type: string): { id: string; type: string; paymentId: string; amountHalalas: number }[] {
  return ds.map((d) => JSON.parse(d.body) as { id: string; type: string; paymentId: string; amountHalalas: number }).filter((e) => e.type === type);
}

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

/** Queues the fake's next charge outcomes, through simulate, as an owner. */
async function queueOutcomes(env: Env, cookie: string, outcomes: string[]) {
  const a = await simulateCall(env.server, cookie, { action: "charge_outcomes", outcomes });
  expect({ status: a.status, json: a.json }, `charge_outcomes ${outcomes.join(",")}`).toEqual({ status: 200, json: { ok: true } });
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

let phone = 10;
/** POST /api/staff with a fresh Saudi mobile number. */
const staffAdd = (server: Server, cookie: string) =>
  call(server, "POST", "/api/staff", { cookie, body: { name: "د. ريم العتيبي", identifier: `+9665000014${phone++}` } });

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

/** The clinic's change rows, with the status and total of the invoice an immediate one names. */
const changesOf = (db: TestDb, clinic: string) =>
  db.query(
    `SELECT ch.kind, ch.to_plan_code, ch.to_seats, i.status AS invoice_status, i.total_halalas
     FROM subscription_changes ch
     LEFT JOIN subscription_invoices i ON i.number = ch.invoice_number AND i.clinic_id = ch.clinic_id
     WHERE ch.clinic_id = $1 ORDER BY ch.id`,
    [clinic],
  );

/** The checkout rows whose invoice is a change invoice. */
const changeCheckouts = (db: TestDb, clinic: string) =>
  db.query(
    `SELECT c.payment_id, c.seats, c.plan_code
     FROM subscription_checkouts c JOIN subscription_changes ch ON ch.invoice_number = c.invoice_number AND ch.clinic_id = c.clinic_id
     WHERE c.clinic_id = $1 ORDER BY c.payment_id`,
    [clinic],
  );

const membershipsOf = (db: TestDb, clinic: string) =>
  db.query(`SELECT staff_id, role, (deactivated_at IS NOT NULL) AS deactivated FROM memberships WHERE clinic_id = $1 ORDER BY staff_id`, [clinic]);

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

/** Whether the first <button> carrying `attr` is disabled; null when there is none. */
function buttonDisabled(html: string, attr: string): boolean | null {
  const m = new RegExp(`<button\\b[^>]*\\b${attr}(?=[\\s>=])[^>]*>`).exec(html);
  return m === null ? null : /\sdisabled(?=[\s>=])/.test(m[0]);
}

/** What the owner's page shows of the change form and the contact line. */
function pageOf(p: Page) {
  return {
    status: p.status,
    "change forms": countOf(p.html, "data-change"),
    "radios": [...p.html.matchAll(/\bdata-change-plan="([^"]*)"/g)].map((m) => m[1]),
    "checkout title": p.html.includes(CHECKOUT_TITLE),
    "data-plan": countOf(p.html, "data-plan"),
    contact: p.html.includes(CONTACT),
  };
}

const NO_FORM_PAGE = { status: 200, "change forms": 0, radios: [] as string[], "checkout title": false, "data-plan": 0, contact: true };

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("the owner's plan or seat change, through next start (#141)", () => {
  it(
    "T16: the change route checks in order, 401 then 403 then 503 then 400 invalid_json, invalid_plan, invalid_seats, then the database's answers (409 change_not_allowed, 400 seats_out_of_range with min and max, 409 no_change, 400 invalid_plan), answers JSON with no-store, writes nothing on a refusal, and a provider that throws is 502 with one log line and nothing written",
    () =>
      withCleanup(async (defer) => {
        // On main every call answers the app's 404 page.
        const env = await boot(defer, true);
        const { db, server } = env;
        const ka = await readyClinic(env, "ka");
        const trialing = await addClinic(env, "kt");
        const noProvider = await bootNoProviderOn(defer, env);
        await setClock(db, T0);

        const clinic5 = { planCode: "clinic", seats: 5 };
        const before = await snap(db);
        const wrong: string[] = [];
        // 401 before everything: with a provider and without one.
        for (const [label, cookie] of [
          ["no cookie", null],
          ["unknown session", UNKNOWN_SESSION_COOKIE],
        ] as const) {
          want(wrong, `signed out, ${label}`, await changeCall(server, cookie, clinic5), 401, { error: "signed_out" });
          want(wrong, `signed out, ${label}, no provider`, await changeCall(noProvider, cookie, clinic5), 401, { error: "signed_out" });
        }
        // 403 before 503 and before the body is read.
        want(wrong, "therapist", await changeCall(server, ka.therapists[0].cookie, clinic5), 403, { error: "forbidden" });
        want(wrong, "therapist, no provider", await changeCall(noProvider, ka.therapists[0].cookie, clinic5), 403, { error: "forbidden" });
        want(wrong, "therapist, bad body", await changeRaw(server, ka.therapists[0].cookie, "not json"), 403, { error: "forbidden" });
        // 503 for an owner with no provider, before the body is read.
        want(wrong, "owner, no provider", await changeCall(noProvider, ka.owner.cookie, clinic5), 503, { error: "payments_unavailable" });
        want(wrong, "owner, no provider, bad body", await changeRaw(noProvider, ka.owner.cookie, "not json"), 503, { error: "payments_unavailable" });
        // 400 invalid_json: a body that isn't a JSON object.
        for (const [label, raw] of [
          ["an array", "[]"],
          ["null", "null"],
          ["bad JSON", "not json"],
        ] as const) {
          want(wrong, `body is ${label}`, await changeRaw(server, ka.owner.cookie, raw), 400, { error: "invalid_json" });
        }
        // 400 invalid_plan: a planCode that isn't a string of 1 to 32 characters. It is checked before the seats.
        for (const [label, planCode] of [
          ["7", 7],
          ["an empty string", ""],
          ["33 characters", "x".repeat(33)],
        ] as const) {
          want(wrong, `planCode is ${label}`, await changeCall(server, ka.owner.cookie, { planCode, seats: 5 }), 400, { error: "invalid_plan" });
        }
        want(wrong, "planCode 7 and seats 0: the plan is checked first", await changeCall(server, ka.owner.cookie, { planCode: 7, seats: 0 }), 400, { error: "invalid_plan" });
        // 400 invalid_seats: seats that aren't a safe integer from 1 to 10000.
        for (const [label, seats] of [
          ["0", 0],
          ["1.5", 1.5],
          ['the string "3"', "3"],
          ["10001", 10001],
        ] as const) {
          want(wrong, `seats are ${label}`, await changeCall(server, ka.owner.cookie, { planCode: "clinic", seats }), 400, { error: "invalid_seats" });
        }
        // The database's answers.
        want(wrong, "a trialing owner", await changeCall(server, trialing.cookie, { planCode: "clinic", seats: 3 }), 409, { error: "change_not_allowed" });
        want(wrong, "clinic 11", await changeCall(server, ka.owner.cookie, { planCode: "clinic", seats: 11 }), 400, { error: "seats_out_of_range", min: 2, max: 10 });
        want(wrong, "clinic 3, the same plan and seats", await changeCall(server, ka.owner.cookie, { planCode: "clinic", seats: 3 }), 409, { error: "no_change" });
        want(wrong, "enterprise", await changeCall(server, ka.owner.cookie, { planCode: "enterprise", seats: 3 }), 400, { error: "invalid_plan" });
        expect(wrong, "the answers").toEqual([]);
        expect(changedTables(before, await snap(db)), "nothing is written by any refusal").toEqual({});

        // A provider that throws: an unparseable forwarded host makes the callback URL invalid, so the fake refuses it.
        const failed = await changeCall(server, ka.owner.cookie, clinic5, { "x-forwarded-host": "bad host" });
        const failedWrong: string[] = [];
        want(failedWrong, "a provider that throws", failed, 502, { error: "payment_provider_failed" });
        expect(failedWrong, "the 502").toEqual([]);
        expect(server.log().split(LOG_PROVIDER_FAILED).length - 1, "one log line").toBe(1);
        expect(changedTables(before, await snap(db)), "the failed start writes nothing").toEqual({});
        expect(await changeCheckouts(db, "ka"), "no checkout row").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "T17: an immediate change end to end: no seat before the payment, a second POST gives the same redirect and one checkout row, the return activates 5 seats for 20323 halalas with one payment.paid, the hosted webhook changes only its record, and a declined payment changes no seat",
    () =>
      withCleanup(async (defer) => {
        // Done-when 1 and 2. On main the change POST answers 404.
        const env = await boot(defer, true);
        const { db, server } = env;
        const ka = await readyClinic(env, "ka");
        const kb = await readyClinic(env, "kb");
        await setClock(db, T0);
        const wrong: string[] = [];

        // ka, 3 used of 3: the add is refused, before and while the payment is pending.
        want(wrong, "POST /api/staff before", await staffAdd(server, ka.owner.cookie), 409, { error: "seat_limit_reached" });
        const first = await changeCall(server, ka.owner.cookie, { planCode: "clinic", seats: 5 });
        expect({ status: first.status, "no-store": noStore(first), "has redirectUrl": typeof (first.json as { redirectUrl?: unknown } | null)?.redirectUrl }, `the first change: ${first.text.slice(0, 120)}`).toEqual({
          status: 200,
          "no-store": true,
          "has redirectUrl": "string",
        });
        const redirectUrl = (first.json as { redirectUrl: string }).redirectUrl;
        const url = new URL(redirectUrl);
        expect(`${url.origin}${url.pathname}`, "the callback is the shared return route on this server").toBe(`${server.base}/api/subscription/checkout/return`);
        const payId = payIdOf(first);
        expect(payId, "the hosted payment id").toMatch(/^pay_fake_[a-z]{8}_\d+$/);

        const second = await changeCall(server, ka.owner.cookie, { planCode: "clinic", seats: 5 });
        expect({ status: second.status, redirectUrl: (second.json as { redirectUrl?: unknown } | null)?.redirectUrl }, "the second change gives the same redirect").toEqual({
          status: 200,
          redirectUrl,
        });
        expect(
          (await changeCheckouts(db, "ka")).map((c) => ({ payment: c.payment_id, seats: c.seats, plan: c.plan_code })),
          "one checkout row on the change invoice",
        ).toEqual([{ payment: payId, seats: 5, plan: "clinic" }]);
        expect(await subOf(db, "ka"), "pending: still 3 seats").toMatchObject({ seats: 3, seat_limit: 3 });
        want(wrong, "POST /api/staff while pending", await staffAdd(server, ka.owner.cookie), 409, { error: "seat_limit_reached" });
        expect(wrong, "the refusals before the payment").toEqual([]);

        await complete(env, ka.owner.cookie, payId, "succeed");
        const r = await returnCall(server, payId);
        expect({ status: r.status, to: r.location }, "the return").toEqual({ status: 303, to: "/subscription?checkout=paid" });
        expect(await subOf(db, "ka"), "5 seats, the plan and the period as they were").toMatchObject({
          status: "active",
          plan_code: "clinic",
          plan_version: 2,
          seats: 5,
          seat_limit: 5,
        });
        expect(await changesOf(db, "ka"), "one immediate change row, its invoice paid for 20323").toEqual([
          { kind: "immediate", to_plan_code: "clinic", to_seats: 5, invoice_status: "paid", total_halalas: 20323 },
        ]);

        const ds = await takeDeliveries(env, ka.owner.cookie);
        expect(
          eventsOf(ds, "payment.paid").map((e) => ({ id: e.paymentId, amountHalalas: e.amountHalalas })),
          "exactly one payment.paid, for the prorated amount",
        ).toEqual([{ id: payId, amountHalalas: 20323 }]);
        expect(ds.length, "and no other delivery").toBe(1);

        // Two more therapists fit; the third add is refused.
        const added = [(await staffAdd(server, ka.owner.cookie)).status, (await staffAdd(server, ka.owner.cookie)).status];
        expect(added, "two adds after the payment").toEqual([201, 201]);
        want(wrong, "the third add", await staffAdd(server, ka.owner.cookie), 409, { error: "seat_limit_reached" });
        expect(wrong, "the third add is refused").toEqual([]);

        // The hosted webhook changes only its record.
        const afterReturn = await snap(db);
        const answered: string[] = [];
        for (const d of ds) want(answered, "the hosted webhook", await deliverCall(server, d), 200, { ok: true });
        expect(answered).toEqual([]);
        expect(changedTables(withoutWebhookRows(afterReturn), withoutWebhookRows(await snap(db))), "the webhook changes nothing but its record").toEqual({});
        const eventId = (JSON.parse(ds[0].body) as { id: string }).id;
        expect(
          await db.query(`SELECT deliveries, outcome FROM payment_webhook_events WHERE event_id = $1`, [eventId]),
          "its record says checkout_paid",
        ).toEqual([{ deliveries: 1, outcome: "checkout_paid" }]);

        // kb: the same flow, declined.
        const b = await changeCall(server, kb.owner.cookie, { planCode: "clinic", seats: 5 });
        const bId = payIdOf(b);
        expect(bId, `kb: the hosted payment id (${b.text.slice(0, 120)})`).toMatch(/^pay_fake_[a-z]{8}_\d+$/);
        await complete(env, kb.owner.cookie, bId, "decline");
        const rb = await returnCall(server, bId);
        expect({ status: rb.status, to: rb.location }, "kb: the return").toEqual({ status: 303, to: "/subscription?checkout=declined" });
        expect(await subOf(db, "kb"), "kb: still 3 seats").toMatchObject({ status: "active", seats: 3, seat_limit: 3 });
        const wrongB: string[] = [];
        want(wrongB, "kb: POST /api/staff after the decline", await staffAdd(server, kb.owner.cookie), 409, { error: "seat_limit_reached" });
        expect(wrongB, "kb: the add is refused").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "T18: a scheduled reduction: the schedule and undo answer as the spec says, a new schedule replaces the last, at the renewal date the change route and undo are refused, the renewals pass bills the new plan and seats (20000), nobody is deactivated and adds stay refused",
    () =>
      withCleanup(async (defer) => {
        // Done-when 3. On main the change POST answers 404.
        const env = await boot(defer, true);
        const { db, server } = env;
        const ka = await readyClinic(env, "ka");
        await setClock(db, T0);
        const wrong: string[] = [];

        want(wrong, "schedule clinic 2", await changeCall(server, ka.owner.cookie, { planCode: "clinic", seats: 2 }), 200, { scheduled: true });
        want(wrong, "undo", await undoCall(server, ka.owner.cookie), 200, { undone: true });
        want(wrong, "undo again", await undoCall(server, ka.owner.cookie), 409, { error: "nothing_scheduled" });
        want(wrong, "schedule individual 1", await changeCall(server, ka.owner.cookie, { planCode: "individual", seats: 1 }), 200, { scheduled: true });
        expect(wrong, "the answers at T0").toEqual([]);
        expect(
          (await changesOf(db, "ka")).map((c) => `${c.kind} ${c.to_plan_code ?? "-"} ${c.to_seats ?? "-"}`),
          "the change rows: nothing is ever updated",
        ).toEqual(["scheduled clinic 2", "undo - -", "scheduled individual 1"]);
        expect(await subOf(db, "ka"), "nothing moved yet: 3 seats, clinic").toMatchObject({ seats: 3, seat_limit: 3, plan_code: "clinic" });

        // The renewal date has come, the pass has not run: nothing can be changed or undone.
        await setClock(db, E_PLUS_1H);
        want(wrong, "change at E + 1h", await changeCall(server, ka.owner.cookie, { planCode: "individual", seats: 1 }), 409, { error: "change_not_allowed" });
        want(wrong, "undo at E + 1h", await undoCall(server, ka.owner.cookie), 409, { error: "change_not_allowed" });
        expect(wrong, "the answers at E + 1h").toEqual([]);

        const members = await membershipsOf(db, "ka");
        await pass(server, { renewed: 1 }, "the renewals pass");
        const ds = await takeDeliveries(env, ka.owner.cookie);
        expect(
          eventsOf(ds, "payment.paid").map((e) => e.amountHalalas),
          "one payment.paid, 1 seat of individual",
        ).toEqual([20000]);
        expect(await subOf(db, "ka"), "individual v1, 1 seat, the limit follows").toMatchObject({
          status: "active",
          plan_code: "individual",
          plan_version: 1,
          seats: 1,
          seat_limit: 1,
        });
        expect(await membershipsOf(db, "ka"), "no membership changed: nobody is deactivated").toEqual(members);
        want(wrong, "POST /api/staff after the reduction", await staffAdd(server, ka.owner.cookie), 409, { error: "seat_limit_reached" });
        expect(wrong, "the add is refused").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "T19: the undo route checks in order, 401, 403, 503, 409 change_not_allowed (trialing), 409 nothing_scheduled, ignores the body, answers JSON with no-store and writes nothing",
    () =>
      withCleanup(async (defer) => {
        // On main every call answers the app's 404 page.
        const env = await boot(defer, true);
        const { db, server } = env;
        const ka = await readyClinic(env, "ka");
        const trialing = await addClinic(env, "kt");
        const noProvider = await bootNoProviderOn(defer, env);
        await setClock(db, T0);

        const before = await snap(db);
        const wrong: string[] = [];
        for (const [label, cookie] of [
          ["no cookie", null],
          ["unknown session", UNKNOWN_SESSION_COOKIE],
        ] as const) {
          want(wrong, `signed out, ${label}`, await undoCall(server, cookie), 401, { error: "signed_out" });
          want(wrong, `signed out, ${label}, no provider`, await undoCall(noProvider, cookie), 401, { error: "signed_out" });
        }
        want(wrong, "therapist", await undoCall(server, ka.therapists[0].cookie), 403, { error: "forbidden" });
        want(wrong, "therapist, no provider", await undoCall(noProvider, ka.therapists[0].cookie), 403, { error: "forbidden" });
        want(wrong, "owner, no provider", await undoCall(noProvider, ka.owner.cookie), 503, { error: "payments_unavailable" });
        want(wrong, "a trialing owner", await undoCall(server, trialing.cookie), 409, { error: "change_not_allowed" });
        want(wrong, "an active owner with nothing scheduled", await undoCall(server, ka.owner.cookie), 409, { error: "nothing_scheduled" });
        want(wrong, "the body is ignored: not JSON", await undoCall(server, ka.owner.cookie, "not json"), 409, { error: "nothing_scheduled" });
        want(wrong, "the body is ignored: a number", await undoCall(server, ka.owner.cookie, "42"), 409, { error: "nothing_scheduled" });
        expect(wrong, "the answers").toEqual([]);
        expect(changedTables(before, await snap(db)), "nothing is written by any of them").toEqual({});
      }),
    TIMEOUT,
  );

  it(
    "T20: a read_only owner's change is 409 change_not_allowed, not 403 clinic_read_only, though its other writes are refused; a past_due owner's change is 409 too, and its pay route still answers 200 as in #140",
    () =>
      withCleanup(async (defer) => {
        // On main the change POST answers 404.
        const env = await boot(defer, true);
        const { db, server } = env;
        const ko = await readyClinic(env, "ko");
        const kp = await readyClinic(env, "kp");
        await founder(db, "ko", `status = 'read_only'`);
        await setClock(db, T0);

        const before = await snap(db);
        const wrong: string[] = [];
        // The control: this clinic is read_only, so its patient write is refused.
        const refused = await call(server, "POST", "/api/patients", { cookie: ko.owner.cookie, body: { name: "مريض اختبار", caseKey: "back" } });
        expect({ status: refused.status, error: (refused.json as { error?: unknown } | null)?.error }, "POST /api/patients while read_only").toEqual({
          status: 403,
          error: "clinic_read_only",
        });
        want(wrong, "read_only: the change", await changeCall(server, ko.owner.cookie, { planCode: "clinic", seats: 5 }), 409, { error: "change_not_allowed" });
        expect(wrong, "the read_only answers").toEqual([]);
        expect(changedTables(before, await snap(db)), "nothing is written by them").toEqual({});

        // kp: at the renewal date its charge is declined, so it is past_due with one open renewal invoice.
        await setClock(db, E_PLUS_1H);
        await queueOutcomes(env, kp.owner.cookie, ["decline"]);
        await pass(server, { past_due: 1 }, "kp: the renewal declines");
        await takeDeliveries(env, kp.owner.cookie);
        expect(await subOf(db, "kp"), "kp is past_due").toMatchObject({ status: "past_due" });
        const beforePast = await snap(db);
        want(wrong, "past_due: the change", await changeCall(server, kp.owner.cookie, { planCode: "clinic", seats: 5 }), 409, { error: "change_not_allowed" });
        expect(wrong, "the past_due answer").toEqual([]);
        expect(changedTables(beforePast, await snap(db)), "nothing is written by it").toEqual({});
        const paid = await payCall(server, kp.owner.cookie);
        expect({ status: paid.status, "has redirectUrl": typeof (paid.json as { redirectUrl?: unknown } | null)?.redirectUrl }, `past_due: pay answers as #140: ${paid.text.slice(0, 120)}`).toEqual({
          status: 200,
          "has redirectUrl": "string",
        });
      }),
    TIMEOUT,
  );

  it(
    "T21: the owner's page shows one change form (title, the clinic and individual radios by data-change-plan, the current plan's text, the no-change preview and a disabled button) and none of #138's form or the contact line; a schedule shows its line, the new next charge, the over-limit line and the undo button; no provider, an override, the renewal date and a therapist keep the old page",
    () =>
      withCleanup(async (defer) => {
        // On main there is no [data-change] and an active owner sees the contact line.
        const env = await boot(defer, true);
        const { db, server } = env;
        const ka = await readyClinic(env, "ka");
        const kb = await readyClinic(env, "kb");
        const kp = await readyClinic(env, "kp");
        await founder(db, "kb", `price_per_seat_override_halalas = 14000`);
        const noProvider = await bootNoProviderOn(defer, env);
        await setClock(db, T0);

        const seen: Record<string, unknown> = {};
        const wanted: Record<string, unknown> = {};
        const note = (label: string, got: unknown, expected: unknown) => {
          seen[label] = got;
          wanted[label] = expected;
        };

        // The form, before any schedule.
        const page = await get(server, "/subscription", ka.owner.cookie);
        note("ka: the page", pageOf(page), { status: 200, "change forms": 1, radios: ["clinic", "individual"], "checkout title": false, "data-plan": 0, contact: false });
        note(
          "ka: the form's texts",
          {
            title: page.html.includes(CHANGE_TITLE),
            "current option": page.html.includes(CURRENT_PLAN_TEXT),
            preview: textOfMarker(page.html, "data-change-preview"),
            "button disabled": buttonDisabled(page.html, "data-change-submit"),
            "button text": textOfMarker(page.html, "data-change-submit"),
            "scheduled line": textOfMarker(page.html, "data-billing", "scheduled"),
            "undo buttons": countOf(page.html, "data-change-undo"),
          },
          { title: true, "current option": true, preview: NO_CHANGE, "button disabled": true, "button text": CHANGE_LATER_BUTTON, "scheduled line": null, "undo buttons": 0 },
        );

        // The controls that keep the old page.
        note("no provider", pageOf(await get(noProvider, "/subscription", ka.owner.cookie)), NO_FORM_PAGE);
        note("a price override", pageOf(await get(server, "/subscription", kb.owner.cookie)), NO_FORM_PAGE);
        const therapist = await get(server, "/subscription", ka.therapists[0].cookie);
        note("the therapist", { status: therapist.status, to: therapist.location }, { status: 307, to: "/dashboard" });

        // A schedule: clinic, 2 seats (3 used).
        const scheduled = await changeCall(server, ka.owner.cookie, { planCode: "clinic", seats: 2 });
        expect({ status: scheduled.status, json: scheduled.json }, `scheduling: ${scheduled.text.slice(0, 120)}`).toEqual({ status: 200, json: { scheduled: true } });
        const after = await get(server, "/subscription", ka.owner.cookie);
        note(
          "ka: after scheduling",
          {
            scheduled: textOfMarker(after.html, "data-billing", "scheduled"),
            "next charge": textOfMarker(after.html, "data-billing", "next-charge"),
            over: textOfMarker(after.html, "data-billing", "scheduled-over"),
            "undo button": textOfMarker(after.html, "data-change-undo"),
            "change forms": countOf(after.html, "data-change"),
            "seats paid": textOfMarker(after.html, "data-billing", "seats-paid"),
          },
          { scheduled: SCHEDULED_TEXT, "next charge": NEXT_CHARGE_TEXT, over: SEATS_OVER_3_2, "undo button": UNDO_BUTTON, "change forms": 1, "seats paid": toAr(3) },
        );

        // The renewal date, before the pass: the contact line and no form.
        await setClock(db, E_PLUS_1H);
        note("E + 1h, not yet renewed", pageOf(await get(server, "/subscription", ka.owner.cookie)), NO_FORM_PAGE);

        // A past_due owner gets #140's page: the pay form, no change form.
        await queueOutcomes(env, kp.owner.cookie, ["decline", "decline", "decline"]);
        await pass(server, { past_due: 3 }, "the renewals pass declines all three");
        await takeDeliveries(env, kp.owner.cookie);
        const past = await get(server, "/subscription", kp.owner.cookie);
        note("past_due", { status: past.status, "pay forms": countOf(past.html, "data-pay-due"), "change forms": countOf(past.html, "data-change"), contact: past.html.includes(CONTACT) }, {
          status: 200,
          "pay forms": 1,
          "change forms": 0,
          contact: false,
        });

        expect(seen).toEqual(wanted);
      }),
    TIMEOUT,
  );

  it(
    "T24: in SQL and in TypeScript the proration of every delta, period length and day left is the same number, so the page shows what is charged (944 cases, 0 mismatches)",
    () =>
      withCleanup(async (defer) => {
        // The SQL half is on main with 0027. On main lib/subscription.ts has no `prorationHalalas`.
        const env = await boot(defer, false);
        const m = (await import(/* @vite-ignore */ SUBSCRIPTION_MODULE)) as {
          prorationHalalas: (deltaHalalas: number, daysLeft: number, periodDays: number) => number;
        };
        const rows = await env.db.query(
          `SELECT delta::text AS delta, d, per, public.proration_halalas(delta, d, per)::text AS sql
           FROM unnest(ARRAY[1, 2, 967, 10000, 15000, 25000, 30000, 2147483647]::bigint[]) AS delta,
                unnest(ARRAY[28, 29, 30, 31]::integer[]) AS per,
                generate_series(1, per) AS d
           ORDER BY delta, per, d`,
        );
        expect(rows.length, "the grid: 8 deltas x (28 + 29 + 30 + 31) days").toBe(8 * 118);
        const mismatches = rows
          .map((r) => ({ delta: Number(r.delta), d: Number(r.d), per: Number(r.per), sql: Number(r.sql) }))
          .map((r) => ({ ...r, ts: m.prorationHalalas(r.delta, r.d, r.per) }))
          .filter((r) => r.ts !== r.sql)
          .map((r) => `(${r.delta}, ${r.d}, ${r.per}): SQL ${r.sql}, TS ${r.ts}`);
        expect(mismatches, "cases where TS and SQL differ").toEqual([]);
      }),
    TIMEOUT,
  );
});
