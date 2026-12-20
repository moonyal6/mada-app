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

// T21 to T25 of #140 (Failed payments: retries, grace and recovery), part
// 140c-0: the owner's payment of the open renewal invoice, through `next start`
// against the fake provider, written before the implementation, in a separate
// session, from the approved spec (v3.1). PR 140c-0 ships them with no app code,
// so all five are red on main by design, until 140c merges. 140a and 140b (the
// migrations 0025 and 0026) are on main, so the database half works; what is
// missing is the route, the page's pay form and the db.ts exports.
//
// What each does on main:
//  - T21: POST /api/subscription/pay answers the app's 404 page, not 401, 403,
//    503 or 409 (the first check, signed out, fails).
//  - T22, T23, T24: the pay POST answers 404, not 200 or 409.
//  - T25: the page has no `[data-pay-due]`, no pay button and no
//    `data-billing="pay-in-progress"`; it still shows the checkout form (a
//    read_only owner) or the contact line (a past_due owner).
//
// The helpers are copied from pg-renewals-api.test.ts, pg-checkout-api.test.ts
// and pg-renewal-retries-api.test.ts; nothing is shared. These tests use REAL
// time: the renewal date E is computed in SQL as today's Riyadh midnight minus k
// days, and a state is made by a payment through checkout, the founder's edit of
// the period to [E - 1 month, E], `charge_outcomes ["decline"]` and a POST to the
// renewals route. Every payments server gets MADA_PAYMENTS "fake",
// RAILWAY_ENVIRONMENT_NAME "" and MADA_RENEWALS_SECRET "s" x 40 plus a newline;
// callers send `Authorization: Bearer ` + "s" x 40.
//
// A run that crosses Riyadh midnight (21:00 UTC) between the decline pass and
// the next call can move a clinic into the next retry window; that rare flake is
// the one the spec lists for #139's own tests too.

const TIMEOUT = 4 * SERVER_START_MS + 240_000;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const REASON = "تعديل المؤسس للاختبار";
const CLINIC_PRICE = 15000;
const SEATS = 3;
const TOTAL = CLINIC_PRICE * SEATS;
const SECRET = "s".repeat(40);
const ENV_SECRET = SECRET + "\n";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const JOB_URL = pathToFileURL(path.join(ROOT, "scripts", "subscription-job.mjs")).href;

const ARABIC_DIGITS = "٠١٢٣٤٥٦٧٨٩";
const toAr = (n: number | string) => String(n).replace(/\d/g, (d) => ARABIC_DIGITS[Number(d)]);
function halalasText(h: number): string {
  return `${toAr(Math.trunc(h / 100))}.${toAr(String(h % 100).padStart(2, "0"))} ر.س`;
}

// The exact Arabic strings of the spec's 140c scope, copied literally.
const PAY_DUE_NOTE = "تدفع في صفحة مزوّد الدفع، وتُحفظ البطاقة التي تدفع بها بدلاً من البطاقة الحالية لتجديد الاشتراك القادم.";
const PAY_DUE_IN_PROGRESS = "جارٍ تحصيل دفعة من البطاقة المحفوظة. حدّث الصفحة بعد دقائق.";
const PAY_BUTTON_TEXT = `ادفع ${halalasText(TOTAL)}`;
// #138's strings, which the page must stop showing while a payment is due.
const CONTACT = "لتغيير الخطة أو عدد المقاعد أو للدفع تواصل مع فريق مدى.";
const CHECKOUT_TITLE = "اختر خطتك";
const CHECKOUT_PAY_BUTTON = "ادفع وابدأ الاشتراك";
const CLINIC_PLAN_NAME = "العيادة";
const INDIVIDUAL_PLAN_NAME = "الفردي";
const INDIVIDUAL_PRICE = 20000;
const optionText = (nameAr: string, price: number) => `${nameAr}، ${halalasText(price)} للمقعد شهرياً`;

// #142 (PR 142b-0): ZERO gains cards_removed and cards_failed (red on main until 142b merges, by design).
const ZERO = { renewed: 0, past_due: 0, declined: 0, no_card: 0, pending: 0, not_applied: 0, skipped: 0, failed: 0, cards_removed: 0, cards_failed: 0 };
const counts = (some: Partial<typeof ZERO>) => ({ ...ZERO, ...some });

type Defer = (cleanup: () => unknown) => void;
type Env = { db: TestDb; server: Server };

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
  await insertPlan(db, { code: "clinic", version: 1, nameAr: CLINIC_PLAN_NAME, price: 12000, min: 2, max: 10, allowance: null, features: ["impact_dashboard"], active: false, isPublic: true });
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

/** E for k: today's Riyadh midnight minus k days, as SQL. */
function riyadhMidnightMinus(k: number): string {
  if (!Number.isInteger(k) || k < 0 || k > 400) throw new Error(`riyadhMidnightMinus: not a day count: ${k}`);
  return `(((now() AT TIME ZONE 'Asia/Riyadh')::date::timestamp AT TIME ZONE 'Asia/Riyadh') - interval '${k} days')`;
}

/** The period [E - 1 month, E], as the founder, with E = today's Riyadh midnight minus k days. */
const atE = (k: number) => `current_period_start = (${riyadhMidnightMinus(k)} - interval '1 month'), current_period_end = ${riyadhMidnightMinus(k)}`;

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
async function addClinic(env: Env, id: string): Promise<{ cookie: string }> {
  await env.db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [id, `عيادة اختبار ${id}`, CREATED_AT]);
  return signIn(env.server.base, env.db, { clinicId: id, role: "owner" });
}

const count = async (db: TestDb, sql: string, params: unknown[] = []) => Number((await db.query(sql, params))[0].n);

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

const payCall = (server: Server, cookie: string | null, o: { rawBody?: string } = {}) =>
  call(server, "POST", "/api/subscription/pay", { cookie, ...o });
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

/* ─── Steps ────────────────────────────────────────────────────────────── */

/** A start that must succeed: returns the provider's payment id. */
async function start(env: Env, cookie: string, seats: number) {
  const a = await checkoutCall(env.server, cookie, { planCode: "clinic", seats });
  expect({ status: a.status, "has redirectUrl": typeof (a.json as { redirectUrl?: unknown } | null)?.redirectUrl }, `start x ${seats}: ${a.text.slice(0, 120)}`).toEqual({
    status: 200,
    "has redirectUrl": "string",
  });
  return new URL((a.json as { redirectUrl: string }).redirectUrl).searchParams.get("id") ?? "";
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

/** A clinic that pays for clinic, SEATS seats, through checkout; its checkout deliveries are drained. Returns the owner. */
async function payClinic(env: Env, id: string): Promise<{ cookie: string }> {
  const owner = await addClinic(env, id);
  const payId = await start(env, owner.cookie, SEATS);
  await complete(env, owner.cookie, payId, "succeed");
  const r = await returnCall(env.server, payId);
  expect({ status: r.status, to: r.location }, `${id}: the return`).toEqual({ status: 303, to: "/subscription?checkout=paid" });
  await takeDeliveries(env, owner.cookie);
  return owner;
}

/** A paid clinic whose renewal date was k days ago and whose renewal was declined once: past_due, with one open renewal invoice. */
async function pastDueClinic(env: Env, id: string, k: number): Promise<{ cookie: string }> {
  const owner = await payClinic(env, id);
  await founder(env.db, id, atE(k));
  await queueOutcomes(env, owner.cookie, ["decline"]);
  await pass(env.server, { past_due: 1 }, `${id}: the renewal declines`);
  await takeDeliveries(env, owner.cookie);
  return owner;
}

type Job = {
  runSubscriptionJob: (options: {
    connectionString: string;
    now: Date;
    report: (error: unknown, context: { clinicId: string | null }) => void | Promise<void>;
  }) => Promise<{ changed: { clinicId: string; from: string; to: string }[]; failed: { clinicId: string; code: string | null }[] }>;
};

/** The #133 job at the real now: the clinic must go past_due to read_only. */
async function jobMakesReadOnly(db: TestDb, clinic: string): Promise<void> {
  const job = (await import(JOB_URL)) as Job;
  const reports: unknown[] = [];
  const ran = await job.runSubscriptionJob({
    connectionString: db.ownerUrl,
    now: new Date(),
    report: (error) => {
      reports.push(error);
    },
  });
  expect({ changed: ran.changed, failed: ran.failed, reports }, `the job moves ${clinic}`).toEqual({
    changed: [{ clinicId: clinic, from: "past_due", to: "read_only" }],
    failed: [],
    reports: [],
  });
}

/** A past_due clinic k days past its renewal date, moved to read_only by the job. */
async function readOnlyClinic(env: Env, id: string, k: number): Promise<{ cookie: string }> {
  const owner = await pastDueClinic(env, id, k);
  await jobMakesReadOnly(env.db, id);
  return owner;
}

type Row = Record<string, unknown>;

async function subOf(db: TestDb, clinic: string): Promise<Row> {
  return (
    await db.query(
      `SELECT status, plan_code, plan_version, seats,
              floor(extract(epoch FROM current_period_start) * 1000)::float8 AS start_ms,
              floor(extract(epoch FROM current_period_end) * 1000)::float8 AS end_ms
       FROM subscriptions WHERE clinic_id = $1`,
      [clinic],
    )
  )[0];
}

/** The clinic's renewal invoice (each renewal, with its invoice). */
const renewalsOf = (db: TestDb, clinic: string) =>
  db.query(
    `SELECT i.number, i.status AS invoice_status, i.total_halalas, (i.void_reason IS NOT NULL) AS voided,
            floor(extract(epoch FROM r.period_start) * 1000)::float8 AS old_end_ms
     FROM subscription_renewals r JOIN subscription_invoices i ON i.number = r.invoice_number AND i.clinic_id = r.clinic_id
     WHERE r.clinic_id = $1 ORDER BY r.period_start`,
    [clinic],
  );

/** The checkout rows whose invoice is a renewal invoice. */
const renewalCheckouts = (db: TestDb, clinic: string) =>
  db.query(
    `SELECT c.payment_id, c.seats, c.plan_code
     FROM subscription_checkouts c JOIN subscription_renewals r ON r.invoice_number = c.invoice_number AND r.clinic_id = c.clinic_id
     WHERE c.clinic_id = $1 ORDER BY c.payment_id`,
    [clinic],
  );

const paymentEvents = (db: TestDb, clinic: string) =>
  count(db, `SELECT count(*)::int AS n FROM subscription_events WHERE clinic_id = $1 AND cause = 'payment'`, [clinic]);

/** The saved card and token of a clinic. */
async function cardOf(db: TestDb, clinic: string) {
  const card = (
    await db.query(
      `SELECT payment_id, brand, last4, floor(extract(epoch FROM saved_at) * 1000)::float8 AS saved_ms FROM subscription_cards WHERE clinic_id = $1`,
      [clinic],
    )
  )[0];
  const token = await db.query(`SELECT token FROM subscription_card_tokens WHERE clinic_id = $1`, [clinic]);
  return { card, token: token.length === 1 ? String(token[0].token) : `${token.length} token rows` };
}

/** The payment id a pay answer carries, or "" when it carries none. */
function payIdOf(a: Answer): string {
  const url = (a.json as { redirectUrl?: unknown } | null)?.redirectUrl;
  if (typeof url !== "string") return "";
  return new URL(url).searchParams.get("id") ?? "";
}

/** Nothing secret in the log: no token, no renewal key prefix. */
function expectNoSecretsInLog(server: Server, label: string) {
  const log = server.log();
  expect({ token: log.includes("tok_fake_"), key: log.includes("rnw_") }, `${label}: no token or key in the log`).toEqual({ token: false, key: false });
}

/* ─── HTML ─────────────────────────────────────────────────────────────── */

type Page = { status: number; html: string };

/** One GET, never following a redirect. React's text separators (`<!-- -->`) are removed from the HTML. */
async function get(server: Server, urlPath: string, cookie: string | null): Promise<Page> {
  const headers: Record<string, string> = {};
  if (cookie !== null) headers.cookie = cookie;
  const res = await fetch(server.base + urlPath, { headers, redirect: "manual", signal: AbortSignal.timeout(20_000) });
  const html = (await res.text()).replace(/<!--[\s\S]*?-->/g, "");
  return { status: res.status, html };
}

/** The visible text of the first element carrying `attr="value"` (or the bare attribute), tags removed and trimmed, or null. */
function textOfMarker(html: string, attr: string, value?: string): string | null {
  const m = new RegExp(`<([a-z0-9]+)\\b[^>]*\\b${attr}${value === undefined ? "" : `="${value}"`}(?=[\\s>=])[^>]*>([\\s\\S]*?)</\\1>`).exec(html);
  return m === null ? null : m[2].replace(/<[^>]*>/g, "").trim();
}

const countOf = (html: string, attr: string, value?: string) =>
  (html.match(new RegExp(`\\b${attr}${value === undefined ? "(?=[\\s>=])" : `="${value}"`}`, "g")) ?? []).length;

/** What the owner's page shows of the pay form, the checkout form and the contact line. */
function pageOf(p: Page) {
  return {
    status: p.status,
    "pay form": countOf(p.html, "data-pay-due"),
    "pay button": textOfMarker(p.html, "data-pay-due-button"),
    "pay note": textOfMarker(p.html, "data-pay-due-note"),
    "in progress": textOfMarker(p.html, "data-billing", "pay-in-progress"),
    "checkout title": p.html.includes(CHECKOUT_TITLE),
    "checkout button": p.html.includes(CHECKOUT_PAY_BUTTON),
    plans: countOf(p.html, "data-plan"),
    contact: p.html.includes(CONTACT),
  };
}

const PAYABLE_PAGE = {
  status: 200,
  "pay form": 1,
  "pay button": PAY_BUTTON_TEXT,
  "pay note": PAY_DUE_NOTE,
  "in progress": null,
  "checkout title": false,
  "checkout button": false,
  plans: 0,
  contact: false,
};

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("the owner's payment of the renewal invoice, through next start (#140)", () => {
  it(
    "T21: the pay route checks in order, 401 then 403 then 503 then the database's 409 nothing_due, ignores the body, answers JSON with no-store and writes nothing",
    () =>
      withCleanup(async (defer) => {
        // On main every call answers the app's 404 page.
        const env = await boot(defer, true);
        const { db, server } = env;
        const owner = await payClinic(env, "ka");
        const therapist = (await signIn(server.base, db, { clinicId: "ka", role: "therapist" })).cookie;
        const noProvider = await bootNoProviderOn(defer, env);

        const before = await snap(db);
        const wrong: string[] = [];
        // 401 before everything: with a provider and without one.
        for (const [label, cookie] of [
          ["no cookie", null],
          ["unknown session", UNKNOWN_SESSION_COOKIE],
        ] as const) {
          want(wrong, `signed out, ${label}`, await payCall(server, cookie), 401, { error: "signed_out" });
          want(wrong, `signed out, ${label}, no provider`, await payCall(noProvider, cookie), 401, { error: "signed_out" });
        }
        // 403 before 503: only the no-provider server tells the owner check from the database's own refusal.
        want(wrong, "therapist", await payCall(server, therapist), 403, { error: "forbidden" });
        want(wrong, "therapist, no provider", await payCall(noProvider, therapist), 403, { error: "forbidden" });
        // 503 for an owner with no provider.
        want(wrong, "owner, no provider", await payCall(noProvider, owner.cookie), 503, { error: "payments_unavailable" });
        // The database's answer: an active clinic owes nothing. The body is ignored, valid or not.
        want(wrong, "active owner", await payCall(server, owner.cookie), 409, { error: "nothing_due" });
        want(wrong, "active owner, body not JSON", await payCall(server, owner.cookie, { rawBody: "not json" }), 409, { error: "nothing_due" });
        want(wrong, "active owner, body a number", await payCall(server, owner.cookie, { rawBody: "42" }), 409, { error: "nothing_due" });
        expect(wrong, "the answers").toEqual([]);

        expect(changedTables(before, await snap(db)), "nothing is written by any of them").toEqual({});
        expect(await renewalsOf(db, "ka"), "no renewal invoice").toEqual([]);
        expectNoSecretsInLog(server, "T21");
      }),
    TIMEOUT,
  );

  it(
    "T22: from past_due the owner pays on the hosted page: a second POST gives the same redirect and one checkout row, the return activates the clinic from the original renewal date and replaces the card and token, the hosted webhook changes only its record, and the next pass charges nothing",
    () =>
      withCleanup(async (defer) => {
        // Done-when 2 and 4. On main the pay POST answers 404.
        const env = await boot(defer, true);
        const { db, server } = env;
        const owner = await pastDueClinic(env, "ka", 2);
        const sub = await subOf(db, "ka");
        expect(sub, "past_due, the period ends at E").toMatchObject({ status: "past_due" });
        const eMs = sub.end_ms as number;
        const [renewal] = await renewalsOf(db, "ka");
        expect(renewal, "one open renewal invoice for the whole amount").toMatchObject({ invoice_status: "open", total_halalas: TOTAL, old_end_ms: eMs });
        const cardBefore = await cardOf(db, "ka");
        const events = await paymentEvents(db, "ka");

        const first = await payCall(server, owner.cookie);
        expect({ status: first.status, "no-store": noStore(first), "has redirectUrl": typeof (first.json as { redirectUrl?: unknown } | null)?.redirectUrl }, `the first pay: ${first.text.slice(0, 120)}`).toEqual({
          status: 200,
          "no-store": true,
          "has redirectUrl": "string",
        });
        const redirectUrl = (first.json as { redirectUrl: string }).redirectUrl;
        const url = new URL(redirectUrl);
        expect(`${url.origin}${url.pathname}`, "the callback is the shared return route on this server").toBe(`${server.base}/api/subscription/checkout/return`);
        const payId = payIdOf(first);
        expect(payId, "the hosted payment id").toMatch(/^pay_fake_[a-z]{8}_\d+$/);

        const second = await payCall(server, owner.cookie);
        expect({ status: second.status, redirectUrl: (second.json as { redirectUrl?: unknown } | null)?.redirectUrl }, "the second pay gives the same redirect").toEqual({
          status: 200,
          redirectUrl,
        });
        expect(
          (await renewalCheckouts(db, "ka")).map((c) => ({ payment: c.payment_id, seats: c.seats, plan: c.plan_code })),
          "one checkout row on the renewal invoice",
        ).toEqual([{ payment: payId, seats: SEATS, plan: "clinic" }]);

        await complete(env, owner.cookie, payId, "succeed");
        const r = await returnCall(server, payId);
        expect({ status: r.status, to: r.location }, "the return").toEqual({ status: 303, to: "/subscription?checkout=paid" });

        expect(await subOf(db, "ka"), "active, the period starts at E, not at the payment").toMatchObject({
          status: "active",
          plan_code: "clinic",
          plan_version: 2,
          seats: SEATS,
          start_ms: eMs,
        });
        expect(
          (await renewalsOf(db, "ka")).map((x) => x.invoice_status),
          "the one renewal invoice is paid",
        ).toEqual(["paid"]);
        const attempt = (
          await db.query(`SELECT status, method, amount_halalas FROM subscription_invoice_attempts WHERE clinic_id = 'ka' AND reference = $1`, [payId])
        )[0];
        expect(attempt, "the hosted attempt succeeded").toEqual({ status: "succeeded", method: "card", amount_halalas: TOTAL });
        expect(await paymentEvents(db, "ka"), "one more payment event").toBe(events + 1);
        const cardAfter = await cardOf(db, "ka");
        expect(cardAfter.card.payment_id, "the card row names the hosted payment").toBe(payId);
        expect(cardAfter.card.saved_ms as number, "the card was saved again, later").toBeGreaterThan(cardBefore.card.saved_ms as number);
        expect(cardAfter.token.startsWith("tok_fake_"), "a fake token").toBe(true);
        expect(cardAfter.token, "the token is a new one").not.toBe(cardBefore.token);

        const ds = await takeDeliveries(env, owner.cookie);
        expect(
          { paid: eventsOf(ds, "payment.paid").length, all: ds.length },
          "one payment.paid for the hosted payment",
        ).toEqual({ paid: 1, all: 1 });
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

        await pass(server, {}, "the next pass charges nothing");
        expect(await takeDeliveries(env, owner.cookie), "no delivery: no second charge").toEqual([]);
        expect(
          { charges: await count(db, `SELECT count(*)::int AS n FROM subscription_invoice_attempts WHERE clinic_id = 'ka' AND method = 'card' AND reference IS NOT NULL`) },
          "the attempts: the initial checkout, the declined renewal, the hosted payment",
        ).toEqual({ charges: 3 });
        expectNoSecretsInLog(server, "T22");
      }),
    TIMEOUT,
  );

  it(
    "T23: from read_only the pay route is not refused: the owner's write is 403 clinic_read_only, pay answers 200, the return activates from the original renewal date, and the write then succeeds",
    () =>
      withCleanup(async (defer) => {
        // Done-when 3. On main the pay POST answers 404.
        const env = await boot(defer, true);
        const { db, server } = env;
        const owner = await readOnlyClinic(env, "kb", 15);
        const sub = await subOf(db, "kb");
        expect(sub, "the job made it read_only").toMatchObject({ status: "read_only" });
        const eMs = sub.end_ms as number;

        const body = { name: "مريض اختبار", caseKey: "back" };
        const refused = await call(server, "POST", "/api/patients", { cookie: owner.cookie, body });
        expect({ status: refused.status, error: (refused.json as { error?: unknown } | null)?.error }, "POST /api/patients while read_only").toEqual({
          status: 403,
          error: "clinic_read_only",
        });

        const a = await payCall(server, owner.cookie);
        expect({ status: a.status, "no-store": noStore(a), "has redirectUrl": typeof (a.json as { redirectUrl?: unknown } | null)?.redirectUrl }, `pay: ${a.text.slice(0, 120)}`).toEqual({
          status: 200,
          "no-store": true,
          "has redirectUrl": "string",
        });
        const payId = payIdOf(a);
        await complete(env, owner.cookie, payId, "succeed");
        const r = await returnCall(server, payId);
        expect({ status: r.status, to: r.location }, "the return").toEqual({ status: 303, to: "/subscription?checkout=paid" });
        expect(await subOf(db, "kb"), "active, the period starts at E").toMatchObject({ status: "active", start_ms: eMs });
        expect((await renewalsOf(db, "kb")).map((x) => x.invoice_status), "the renewal invoice is paid").toEqual(["paid"]);

        const created = await call(server, "POST", "/api/patients", { cookie: owner.cookie, body });
        expect(created.status, `POST /api/patients after paying: ${created.text.slice(0, 120)}`).toBe(201);
        expectNoSecretsInLog(server, "T23");
      }),
    TIMEOUT,
  );

  it(
    "T24: pay is refused with 409 payment_in_progress while a charge is pending and with 409 nothing_due once the invoice's month has ended (where checkout is open again), and checkout is refused with 409 checkout_not_allowed while a read_only clinic's invoice is payable (where pay answers 200); refusals write nothing",
    () =>
      withCleanup(async (defer) => {
        // Done-when 2 (no double charge). On main the pay POST answers 404.
        const env = await boot(defer, true);
        const { db, server } = env;

        // (b) read_only, the invoice's month ended: nothing to pay; a new checkout is allowed (D10).
        const qb = await readOnlyClinic(env, "qb", 40);
        const beforeB = await snap(db);
        const wrongB: string[] = [];
        want(wrongB, "(b) pay after the month ended", await payCall(server, qb.cookie), 409, { error: "nothing_due" });
        expect(wrongB, "(b) the answer").toEqual([]);
        expect(changedTables(beforeB, await snap(db)), "(b) nothing is written").toEqual({});
        const fresh = await checkoutCall(server, qb.cookie, { planCode: "clinic", seats: SEATS });
        expect({ status: fresh.status, "has redirectUrl": typeof (fresh.json as { redirectUrl?: unknown } | null)?.redirectUrl }, `(b) checkout: ${fresh.text.slice(0, 120)}`).toEqual({
          status: 200,
          "has redirectUrl": "string",
        });

        // (c) read_only, the invoice payable: checkout is refused, pay answers 200.
        const qc = await readOnlyClinic(env, "qc", 15);
        const beforeC = await snap(db);
        const wrongC: string[] = [];
        want(wrongC, "(c) checkout while the invoice is payable", await checkoutCall(server, qc.cookie, { planCode: "clinic", seats: SEATS }), 409, { error: "checkout_not_allowed" });
        expect(wrongC, "(c) the answer").toEqual([]);
        expect(changedTables(beforeC, await snap(db)), "(c) the refusal writes nothing").toEqual({});
        const paid = await payCall(server, qc.cookie);
        expect({ status: paid.status, "has redirectUrl": typeof (paid.json as { redirectUrl?: unknown } | null)?.redirectUrl }, `(c) pay: ${paid.text.slice(0, 120)}`).toEqual({
          status: 200,
          "has redirectUrl": "string",
        });
        // (a) A charge left pending, the clinic then past_due by the founder. It comes last: a later pass would ask the pending charge again and take the outcomes queued for the other clinics.
        const qa = await payClinic(env, "qa");
        await founder(db, "qa", atE(0));
        await queueOutcomes(env, qa.cookie, ["timeout"]);
        await pass(server, { pending: 1 }, "qa: the charge is left pending");
        await founder(db, "qa", `status = 'past_due'`);
        const beforeA = await snap(db);
        const wrongA: string[] = [];
        want(wrongA, "(a) pay with a charge pending", await payCall(server, qa.cookie), 409, { error: "payment_in_progress" });
        expect(wrongA, "(a) the answer").toEqual([]);
        expect(changedTables(beforeA, await snap(db)), "(a) nothing is written").toEqual({});
        expect(await renewalCheckouts(db, "qa"), "(a) no checkout row on the renewal invoice").toEqual([]);

        expectNoSecretsInLog(server, "T24");
      }),
    TIMEOUT,
  );

  it(
    "T25: the owner's page shows the pay form (title, the button with the amount, the note) and neither the checkout form nor the contact line for a payable past_due or read_only clinic; a pending charge shows the in-progress line; a read_only clinic whose month ended and a server with no provider show no pay form",
    () =>
      withCleanup(async (defer) => {
        // On main there is no [data-pay-due], no pay button and no in-progress line.
        const env = await boot(defer, true);
        const { server } = env;
        const noProvider = await bootNoProviderOn(defer, env);

        const pd = await pastDueClinic(env, "pd", 2);
        const ro = await readOnlyClinic(env, "ro", 15);
        const old = await readOnlyClinic(env, "old", 40);
        const busy = await payClinic(env, "busy");
        await founder(env.db, "busy", atE(0));
        await queueOutcomes(env, busy.cookie, ["timeout"]);
        await pass(server, { pending: 1 }, "busy: the charge is left pending");
        await founder(env.db, "busy", `status = 'past_due'`);

        const seen: Record<string, unknown> = {};
        const wanted: Record<string, unknown> = {};
        const note = (label: string, got: unknown, expected: unknown) => {
          seen[label] = got;
          wanted[label] = expected;
        };

        note("past_due and payable", pageOf(await get(server, "/subscription", pd.cookie)), PAYABLE_PAGE);

        const readOnly = await get(server, "/subscription", ro.cookie);
        note("read_only and payable", pageOf(readOnly), PAYABLE_PAGE);
        note(
          "read_only and payable: no plan options",
          { clinic: readOnly.html.includes(optionText(CLINIC_PLAN_NAME, CLINIC_PRICE)), individual: readOnly.html.includes(optionText(INDIVIDUAL_PLAN_NAME, INDIVIDUAL_PRICE)) },
          { clinic: false, individual: false },
        );

        note("a pending charge", pageOf(await get(server, "/subscription", busy.cookie)), {
          status: 200,
          "pay form": 0,
          "pay button": null,
          "pay note": null,
          "in progress": PAY_DUE_IN_PROGRESS,
          "checkout title": false,
          "checkout button": false,
          plans: 0,
          contact: false,
        });

        // The month ended: nothing is payable, so #138's checkout form is back.
        note("read_only, the month ended", pageOf(await get(server, "/subscription", old.cookie)), {
          status: 200,
          "pay form": 0,
          "pay button": null,
          "pay note": null,
          "in progress": null,
          "checkout title": true,
          "checkout button": true,
          plans: 2,
          contact: false,
        });

        // The same payable clinics, on a server with no provider: the contact line, no pay form.
        for (const [label, cookie] of [
          ["past_due", pd.cookie],
          ["read_only", ro.cookie],
        ] as const) {
          note(`${label} and payable, no provider`, pageOf(await get(noProvider, "/subscription", cookie)), {
            status: 200,
            "pay form": 0,
            "pay button": null,
            "pay note": null,
            "in progress": null,
            "checkout title": false,
            "checkout button": false,
            plans: 0,
            contact: true,
          });
        }
        note("a pending charge, no provider", pageOf(await get(noProvider, "/subscription", busy.cookie)), {
          status: 200,
          "pay form": 0,
          "pay button": null,
          "pay note": null,
          "in progress": null,
          "checkout title": false,
          "checkout button": false,
          plans: 0,
          contact: true,
        });

        expect(seen).toEqual(wanted);
      }),
    TIMEOUT,
  );
});
