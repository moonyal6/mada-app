import { rmSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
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

// T13–T22 of #138 (Start a paid plan), part 138b-0: the HTTP half, through
// `next start` against the fake provider, written before the implementation,
// in a separate session, from the approved spec (v3). PR 138b-0 ships them
// with no routes, so every one is red on main by design, until 138b merges.
// The edits are T12 (payments-select), and T23: read-only-inventory (.ts and
// .test.ts), audit-inventory.ts and pg-gate, each marked "#138 (PR 138b-0)".
//
// What each does on main, where /api/subscription/checkout,
// /api/subscription/checkout/return, /api/payments/webhook and
// /api/payments/simulate don't exist (each answers a bare 404 page) and the
// payments index has neither paymentsEnabled nor paymentSimulator:
//  - T13: the first signed-out POST answers 404, not 401.
//  - T14: the first start answers 404, not 200.
//  - T15: both concurrent starts answer 404, not 200.
//  - T16, T17, T18, T19, T22: the first start answers 404, not 200.
//  - T20: the no-provider webhook answers a bare 404 page, not the JSON
//    {"error":"not_found"}.
//  - T21: the no-provider return answers a bare 404 page, not the JSON body.
//
// Every payments server gets MADA_PAYMENTS "fake" and
// RAILWAY_ENVIRONMENT_NAME "" (so a local env file can't change them); every
// other server gets MADA_PAYMENTS "". Each test boots its own database and
// server(s), so the fake's payment counter and webhook queue never bleed from
// one test into another; T13 and T15 depend on that (`…_1`, `…_2`), and T14's
// https start uses a fresh clinic so D2's reuse can't return the earlier
// http://localhost URL. Plans are seeded as admin: individual v1 (1 seat,
// allowance), clinic v1 retired plus clinic v2 active (2–10 seats, impact
// dashboard), enterprise v1 (active, not public). Every version is at least
// 1. Status edits are as admin with the cause `founder` and a reason. Accounts
// are signed in with the harness's `signIn`. The fake's payer is driven only
// through POST /api/payments/simulate, as an owner. No app code is imported:
// everything goes through HTTP or SQL. The helpers are copied from
// pg-checkout-db.test.ts and pg-gate.test.ts; nothing is shared.
//
// The payment-id format is the fake's: pay_fake_<8 letters>_<n>. Its card for
// a successful hosted payment is visa 1111, month 12, this year + 3. The
// webhook deliveries are the fake's: {body, headers} with an HMAC signature
// header, as POST /api/payments/simulate {action:"webhooks"} returns them.

const TIMEOUT = 2 * SERVER_START_MS + 120_000;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const REASON = "تعديل المؤسس للاختبار";
const CLINIC_PRICE = 15000;
const NOT_FOUND = { error: "not_found" };

type Defer = (cleanup: () => unknown) => void;
type Env = { db: TestDb; server: Server };

/* ─── Database ─────────────────────────────────────────────────────────── */

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

type Snap = Record<string, string[]>;

/** Every row of every table in public, as text, sorted, by table (one connection). */
async function snapshot(db: TestDb): Promise<Snap> {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    const tables = (await client.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`)).rows.map(
      (r) => r.tablename as string,
    );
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

const changedNames = (c: Changes) => Object.keys(c).sort();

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
  await insertPlan(db, { code: "individual", version: 1, nameAr: "الفردي", price: 20000, min: 1, max: 1, allowance: 30, features: [], active: true, isPublic: true });
  await insertPlan(db, { code: "clinic", version: 1, nameAr: "العيادة", price: 12000, min: 2, max: 10, allowance: null, features: ["impact_dashboard"], active: false, isPublic: true });
  await insertPlan(db, { code: "clinic", version: 2, nameAr: "العيادة", price: CLINIC_PRICE, min: 2, max: 10, allowance: null, features: ["impact_dashboard"], active: true, isPublic: true });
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
  } finally {
    await client.end();
  }
}

const STATUS_SET = {
  trialing: `status = 'trialing'`,
  comped: `status = 'comped'`,
  read_only: `status = 'read_only'`,
  cancelled: `status = 'cancelled'`,
  active: `status = 'active', plan_code = 'clinic', plan_version = 2, seats = 3, price_per_seat_override_halalas = NULL,
           current_period_end = current_period_start + interval '1 month'`,
  past_due: `status = 'past_due', plan_code = 'clinic', plan_version = 2, seats = 3, price_per_seat_override_halalas = NULL,
             current_period_end = current_period_start + interval '1 month'`,
} as const;
type Status = keyof typeof STATUS_SET;

/** A new clinic (the database gives it a trialing subscription) in `status`, with an owner signed in; returns the owner's cookie. */
async function addClinic(env: Env, id: string, status: Status = "trialing"): Promise<string> {
  await env.db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [id, `عيادة اختبار ${id}`, CREATED_AT]);
  if (status !== "trialing") await founder(env.db, id, STATUS_SET[status]);
  return (await signIn(env.server.base, env.db, { clinicId: id, role: "owner" })).cookie;
}

async function boot(defer: Defer, payments: boolean): Promise<Env> {
  const db = await createTestDb();
  defer(db.drop);
  const dataDir = makeDataDir();
  defer(() => rmSync(dataDir, { recursive: true, force: true }));
  const server = await startServer({
    dataDir,
    env: { DATABASE_URL: db.url, MADA_PAYMENTS: payments ? "fake" : "", RAILWAY_ENVIRONMENT_NAME: "" },
  });
  defer(server.stop);
  await migrate(server.base);
  await seedPlans(db);
  return { db, server };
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

/** Records a mismatch when the answer isn't a 303 to `location`. */
function wantRedirect(wrong: string[], label: string, a: Answer, location: string): void {
  if (a.status !== 303 || a.location !== location) wrong.push(`${label}: got ${a.status} to ${a.location}, want 303 to ${location}`);
}

const checkoutCall = (server: Server, cookie: string | null, body: unknown, headers?: Record<string, string>) =>
  call(server, "POST", "/api/subscription/checkout", { cookie, body, headers });
const checkoutRaw = (server: Server, cookie: string | null, rawBody: string) =>
  call(server, "POST", "/api/subscription/checkout", { cookie, rawBody, headers: { "content-type": "application/json" } });
const simulateCall = (server: Server, cookie: string | null, body: unknown) =>
  call(server, "POST", "/api/payments/simulate", { cookie, body });
const returnCall = (server: Server, id: string | null, cookie: string | null = null) =>
  call(server, "GET", `/api/subscription/checkout/return${id === null ? "" : `?id=${encodeURIComponent(id)}`}`, { cookie });

type Delivery = { body: string; headers: Record<string, string> };
const deliverCall = (server: Server, d: Delivery) =>
  call(server, "POST", "/api/payments/webhook", { rawBody: d.body, headers: d.headers });

/** The six signed-out cookies of pg-gate, minted in c1 (the seed clinic) before anything is aged or revoked. */
async function signedOutCookies(env: Env): Promise<{ label: string; cookie: string | null }[]> {
  const { db, server } = env;
  const revoked = await signIn(server.base, db, { clinicId: "c1" });
  const expired = await signIn(server.base, db, { clinicId: "c1" });
  const orphan = await signIn(server.base, db, { clinicId: "c1" });
  await db.query(`UPDATE auth_sessions SET revoked_at = now() WHERE staff_id = $1`, [revoked.staffId]);
  await db.query(
    `UPDATE auth_sessions SET created_at = created_at - interval '721 hours', expires_at = expires_at - interval '721 hours' WHERE staff_id = $1`,
    [expired.staffId],
  );
  await db.query(`DELETE FROM memberships WHERE staff_id = $1`, [orphan.staffId]);
  return [
    { label: "NONE", cookie: null },
    { label: "MALFORMED", cookie: "mada_session=abc" },
    { label: "UNKNOWN", cookie: UNKNOWN_SESSION_COOKIE },
    { label: "REVOKED", cookie: revoked.cookie },
    { label: "EXPIRED", cookie: expired.cookie },
    { label: "ORPHAN", cookie: orphan.cookie },
  ];
}

/* ─── Steps ────────────────────────────────────────────────────────────── */

/** A start that must succeed: returns the redirect URL and the provider's payment id. */
async function start(env: Env, cookie: string, seats: number, planCode = "clinic", headers?: Record<string, string>) {
  const a = await checkoutCall(env.server, cookie, { planCode, seats }, headers);
  expect({ status: a.status, "no-store": noStore(a), "has redirectUrl": typeof (a.json as { redirectUrl?: unknown } | null)?.redirectUrl }, `start ${planCode} x ${seats}: ${a.text.slice(0, 120)}`).toEqual({
    status: 200,
    "no-store": true,
    "has redirectUrl": "string",
  });
  const redirectUrl = (a.json as { redirectUrl: string }).redirectUrl;
  const payId = new URL(redirectUrl).searchParams.get("id") ?? "";
  return { redirectUrl, payId };
}

/** The payer on the hosted page, through the owner-gated simulate route. */
async function complete(env: Env, cookie: string, payId: string, outcome: "succeed" | "decline") {
  const a = await simulateCall(env.server, cookie, { action: "complete", paymentId: payId, outcome });
  expect({ status: a.status, json: a.json }, `complete ${outcome} ${payId}`).toEqual({ status: 200, json: { ok: true } });
}

/** Takes the queued webhook deliveries through the simulate route. */
async function takeDeliveries(env: Env, cookie: string, opts: { duplicate?: boolean; order?: "as_occurred" | "reversed" } = {}): Promise<Delivery[]> {
  const a = await simulateCall(env.server, cookie, { action: "webhooks", ...opts });
  expect(a.status, `webhooks: ${a.text.slice(0, 120)}`).toBe(200);
  const deliveries = (a.json as { deliveries?: unknown }).deliveries;
  expect(Array.isArray(deliveries), "webhooks: deliveries is an array").toBe(true);
  return deliveries as Delivery[];
}

const where = (payId: string) => `method = 'card' AND reference = '${payId.replace(/'/g, "''")}'`;

async function attemptOf(db: TestDb, payId: string) {
  return (
    await db.query(
      `SELECT status, failure_code, finished_at IS NOT NULL AS finished, amount_halalas FROM subscription_invoice_attempts WHERE ${where(payId)}`,
    )
  )[0];
}

async function invoiceOfPayment(db: TestDb, payId: string) {
  return (
    await db.query(
      `SELECT i.number, i.status, i.total_halalas, i.subtotal_halalas, i.vat_halalas, i.paid_at IS NOT NULL AS has_paid_at, i.void_reason,
              floor(extract(epoch FROM i.paid_at) * 1000)::float8 AS paid_ms
       FROM subscription_invoices i JOIN subscription_checkouts c ON c.invoice_number = i.number AND c.clinic_id = i.clinic_id
       WHERE c.payment_id = $1`,
      [payId],
    )
  )[0];
}

const count = async (db: TestDb, sql: string, params: unknown[] = []) => Number((await db.query(sql, params))[0].n);

/** T7's state after a settled payment: everything moved together, once. */
async function expectActivated(db: TestDb, label: string, clinic: string, payId: string, seats: number, was: string) {
  expect(await attemptOf(db, payId), `${label}: attempt`).toMatchObject({ status: "succeeded", finished: true, amount_halalas: CLINIC_PRICE * seats });
  expect(await invoiceOfPayment(db, payId), `${label}: invoice`).toMatchObject({
    status: "paid",
    has_paid_at: true,
    total_halalas: CLINIC_PRICE * seats,
    subtotal_halalas: CLINIC_PRICE * seats,
    vat_halalas: 0,
  });
  expect(
    (
      await db.query(
        `SELECT s.status, s.plan_code, s.plan_version, s.seats, s.price_per_seat_override_halalas AS override, s.reason,
                (s.current_period_start = i.period_start) AS start_is_period, (s.current_period_end = i.period_end) AS end_is_period,
                c.seat_limit
         FROM subscriptions s JOIN clinics c ON c.id = s.clinic_id
         JOIN subscription_checkouts k ON k.payment_id = $2 JOIN subscription_invoices i ON i.number = k.invoice_number AND i.clinic_id = k.clinic_id
         WHERE s.clinic_id = $1`,
        [clinic, payId],
      )
    )[0],
    `${label}: subscription`,
  ).toEqual({ status: "active", plan_code: "clinic", plan_version: 2, seats, override: null, reason: null, start_is_period: true, end_is_period: true, seat_limit: seats });
  expect(
    await db.query(`SELECT cause, old_values->>'status' AS was, new_values->>'status' AS now FROM subscription_events WHERE clinic_id = $1 AND cause = 'payment'`, [clinic]),
    `${label}: exactly one payment event`,
  ).toEqual([{ cause: "payment", was, now: "active" }]);
  expect(
    await db.query(`SELECT clinic_id, payment_id, brand, last4, exp_month, exp_year FROM subscription_cards WHERE clinic_id = $1`, [clinic]),
    `${label}: the card`,
  ).toEqual([{ clinic_id: clinic, payment_id: payId, brand: "visa", last4: "1111", exp_month: 12, exp_year: new Date().getUTCFullYear() + 3 }]);
  const tokens = await db.query(`SELECT token FROM subscription_card_tokens WHERE clinic_id = $1`, [clinic]);
  expect(tokens.length, `${label}: one token row`).toBe(1);
  expect(String(tokens[0].token).startsWith("tok_fake_"), `${label}: the fake's token`).toBe(true);
}

async function waitForLog(server: Server, text: string): Promise<boolean> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (server.log().includes(text)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return server.log().includes(text);
}

const occurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1;

// #139 (PR 139c-0): a snapshot without the webhook record, which counts deliveries (red until 139c).
const withoutWebhookRows = (s: Snap): Snap => Object.fromEntries(Object.entries(s).filter(([t]) => t !== "payment_webhook_events"));

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("starting a paid plan through the checkout routes, through next start (#138)", () => {
  it(
    "T13: the checkout checks in order, 401 then 403 then 503 then 400s then the database's answers, enforces the seat bounds, writes nothing on a refusal and calls no provider until a valid start",
    () =>
      withCleanup(async (defer) => {
        // Done-when "min/max". Its own server and database, so the first
        // valid start gets payment id …_1. On main every POST answers 404.
        const env = await boot(defer, true);
        const { db, server } = env;
        const kt = await addClinic(env, "kt");
        const therapist = (await signIn(server.base, db, { clinicId: "kt", role: "therapist" })).cookie;
        const ka = await addClinic(env, "ka", "active");
        const kp = await addClinic(env, "kp", "past_due");
        const kc = await addClinic(env, "kc", "cancelled");
        // Last: signing in prunes expired sessions, which would turn EXPIRED into UNKNOWN.
        const refused = await signedOutCookies(env);

        const before = await snapshot(db);
        const wrong: string[] = [];
        const GOOD = { planCode: "clinic", seats: 3 };

        for (const { label, cookie } of refused) {
          want(wrong, `signed out (${label})`, await checkoutCall(server, cookie, GOOD), 401, { error: "signed_out" });
        }
        want(wrong, "therapist", await checkoutCall(server, therapist, GOOD), 403, { error: "forbidden" });

        for (const [label, raw] of [["not JSON", "not json"], ["an array", "[]"], ["null", "null"]] as const) {
          want(wrong, `body ${label}`, await checkoutRaw(server, kt, raw), 400, { error: "invalid_json" });
        }

        const badPlans: [string, unknown][] = [
          ["missing", undefined],
          ["a number", 5],
          ["empty", ""],
          ["33 characters", "a".repeat(33)],
          ["nope", "nope"],
          ["enterprise", "enterprise"],
        ];
        for (const [label, planCode] of badPlans) {
          want(wrong, `planCode ${label}`, await checkoutCall(server, kt, { planCode, seats: 3 }), 400, { error: "invalid_plan" });
        }
        want(wrong, "planCode and seats both bad: the plan is checked first", await checkoutCall(server, kt, { planCode: 5, seats: 0 }), 400, { error: "invalid_plan" });

        const badSeats: [string, unknown][] = [
          ["missing", undefined],
          ["0", 0],
          ["-1", -1],
          ["1.5", 1.5],
          ['"3"', "3"],
          ["null", null],
          ["10001", 10001],
        ];
        for (const [label, seats] of badSeats) {
          want(wrong, `seats ${label}`, await checkoutCall(server, kt, { planCode: "clinic", seats }), 400, { error: "invalid_seats" });
        }

        for (const seats of [1, 11]) {
          want(wrong, `clinic x ${seats}`, await checkoutCall(server, kt, { planCode: "clinic", seats }), 400, { error: "seats_out_of_range", min: 2, max: 10 });
        }
        want(wrong, "individual x 2", await checkoutCall(server, kt, { planCode: "individual", seats: 2 }), 400, { error: "seats_out_of_range", min: 1, max: 1 });

        for (const [label, cookie] of [["active", ka], ["past_due", kp], ["cancelled", kc]] as const) {
          want(wrong, `status ${label}`, await checkoutCall(server, cookie, GOOD), 409, { error: "checkout_not_allowed" });
        }

        expect(wrong, "every refusal: status, body and no-store").toEqual([]);
        expect(changedTables(before, await snapshot(db)), "no refusal wrote anything").toEqual({});

        // The first valid start gets …_1: no refusal reached the provider.
        const atTwo = await start(env, kt, 2);
        expect(atTwo.payId, "the first payment id").toMatch(/^pay_fake_[a-z]{8}_1$/);
        const atTen = await start(env, kt, 10);
        expect(atTen.payId, "the second payment id").toMatch(/^pay_fake_[a-z]{8}_2$/);

        // 503 with no provider, on a separate server: after 401 and 403, before 400.
        const none = await boot(defer, false);
        const noneOwner = await addClinic(none, "kn");
        const noneTherapist = (await signIn(none.server.base, none.db, { clinicId: "kn", role: "therapist" })).cookie;
        const noneBefore = await snapshot(none.db);
        const noneWrong: string[] = [];
        want(noneWrong, "no provider, signed out", await checkoutCall(none.server, null, GOOD), 401, { error: "signed_out" });
        want(noneWrong, "no provider, therapist", await checkoutCall(none.server, noneTherapist, GOOD), 403, { error: "forbidden" });
        want(noneWrong, "no provider, owner", await checkoutCall(none.server, noneOwner, GOOD), 503, { error: "payments_unavailable" });
        want(noneWrong, "no provider, owner, body not JSON", await checkoutRaw(none.server, noneOwner, "not json"), 503, { error: "payments_unavailable" });
        expect(noneWrong, "with no provider").toEqual([]);
        expect(changedTables(noneBefore, await snapshot(none.db)), "no provider: nothing written").toEqual({});
      }),
    TIMEOUT,
  );

  it(
    "T14: a start from a trialing, a comped and a read_only clinic redirects to the callback on this server, paying through simulate and returning with no cookie activates once as in T7, and forwarded headers set the callback origin",
    () =>
      withCleanup(async (defer) => {
        // Done-when "one change". One server for the three clinics and the
        // fresh fourth, which proves the checkout, simulate and return
        // bundles share one fake. On main the first start answers 404.
        const env = await boot(defer, true);
        const { db, server } = env;
        const clinics: [Status, string][] = [
          ["trialing", "kt"],
          ["comped", "kc"],
          ["read_only", "kr"],
        ];
        for (const [status, clinic] of clinics) {
          const cookie = await addClinic(env, clinic, status);
          const { redirectUrl, payId } = await start(env, cookie, 3);
          const url = new URL(redirectUrl);
          expect(`${url.origin}${url.pathname}`, `${status}: the callback`).toBe(`${server.base}/api/subscription/checkout/return`);
          expect(payId, `${status}: the id param`).toMatch(/^pay_fake_[a-z]{8}_\d+$/);

          await complete(env, cookie, payId, "succeed");
          const wrong: string[] = [];
          wantRedirect(wrong, `${status}: return with no cookie`, await returnCall(server, payId), "/subscription?checkout=paid");
          expect(wrong).toEqual([]);
          await expectActivated(db, status, clinic, payId, 3, status);
          expect(await count(db, `SELECT count(*)::int AS n FROM subscription_invoices WHERE clinic_id = $1`, [clinic]), `${status}: one invoice`).toBe(1);
        }

        // A fresh fourth clinic, so D2's reuse can't return an http://localhost URL.
        const kh = await addClinic(env, "kh");
        const secure = await start(env, kh, 3, "clinic", { "x-forwarded-proto": "https", "x-forwarded-host": "billing.example.test" });
        const u = new URL(secure.redirectUrl);
        expect(
          { origin: u.origin, path: u.pathname, hasId: u.searchParams.get("id") === secure.payId && secure.payId !== "" },
          "forwarded https callback",
        ).toEqual({ origin: "https://billing.example.test", path: "/api/subscription/checkout/return", hasId: true });
      }),
    TIMEOUT,
  );

  it(
    "T15: two concurrent identical starts give the same hosted payment, one invoice, one attempt and one checkout, and the next start with other seats gets the second payment",
    () =>
      withCleanup(async (defer) => {
        // Done-when "once" (D2). Its own server and database, so the next
        // payment id is …_2. On main both POSTs answer 404.
        const env = await boot(defer, true);
        const { db, server } = env;
        const kt = await addClinic(env, "kt");
        const body = { planCode: "clinic", seats: 4 };
        const [a, b] = await Promise.all([checkoutCall(server, kt, body), checkoutCall(server, kt, body)]);
        expect({ a: a.status, b: b.status }, `two concurrent starts: ${a.text.slice(0, 100)} / ${b.text.slice(0, 100)}`).toEqual({ a: 200, b: 200 });
        const urlA = (a.json as { redirectUrl: string }).redirectUrl;
        const urlB = (b.json as { redirectUrl: string }).redirectUrl;
        expect(urlB, "both get the same redirect").toBe(urlA);
        expect(new URL(urlA).searchParams.get("id"), "the one payment is …_1").toMatch(/^pay_fake_[a-z]{8}_1$/);
        expect(
          {
            invoices: await count(db, `SELECT count(*)::int AS n FROM subscription_invoices WHERE clinic_id = 'kt'`),
            attempts: await count(db, `SELECT count(*)::int AS n FROM subscription_invoice_attempts WHERE clinic_id = 'kt'`),
            checkouts: await count(db, `SELECT count(*)::int AS n FROM subscription_checkouts WHERE clinic_id = 'kt'`),
          },
          "one of each",
        ).toEqual({ invoices: 1, attempts: 1, checkouts: 1 });

        const next = await start(env, kt, 5);
        expect(next.payId, "the next start, other seats").toMatch(/^pay_fake_[a-z]{8}_2$/);
      }),
    TIMEOUT,
  );

  it(
    "T16: duplicated webhooks and two returns, concurrently and again, activate once and leave paid_at alone; a reversed delivery after a superseded and a declined start still ends with the second payment active",
    () =>
      withCleanup(async (defer) => {
        // Done-when "once". On main the first start answers 404.
        const env = await boot(defer, true);
        const { db, server } = env;
        const own = await addClinic(env, "ka");

        const p = await start(env, own, 3);
        await complete(env, own, p.payId, "succeed");
        const ds = await takeDeliveries(env, own, { duplicate: true });
        expect(ds.length, "a duplicated paid event is two deliveries").toBe(2);

        const answers = await Promise.all([...ds.map((d) => deliverCall(server, d)), returnCall(server, p.payId), returnCall(server, p.payId)]);
        const wrong: string[] = [];
        answers.slice(0, ds.length).forEach((a, i) => want(wrong, `webhook delivery ${i + 1}`, a, 200, { ok: true }));
        answers.slice(ds.length).forEach((a, i) => wantRedirect(wrong, `return ${i + 1}`, a, "/subscription?checkout=paid"));
        expect(wrong, "the concurrent answers").toEqual([]);

        await expectActivated(db, "after the barrage", "ka", p.payId, 3, "trialing");
        const settled = await invoiceOfPayment(db, p.payId);
        const events = await count(db, `SELECT count(*)::int AS n FROM subscription_events WHERE clinic_id = 'ka' AND cause = 'payment'`);
        expect(events, "exactly one payment event").toBe(1);
        expect(await count(db, `SELECT count(*)::int AS n FROM subscription_invoice_attempts WHERE clinic_id = 'ka' AND status = 'succeeded'`), "one succeeded attempt").toBe(1);
        expect(await count(db, `SELECT count(*)::int AS n FROM subscription_cards WHERE clinic_id = 'ka'`), "one card row").toBe(1);
        expect(await count(db, `SELECT count(*)::int AS n FROM subscription_card_tokens WHERE clinic_id = 'ka'`), "one token row").toBe(1);

        // The same again, one after the other: nothing moves.
        const afterBarrage = await snapshot(db);
        const again: string[] = [];
        for (const d of ds) want(again, "repeat webhook", await deliverCall(server, d), 200, { ok: true });
        wantRedirect(again, "repeat return", await returnCall(server, p.payId), "/subscription?checkout=paid");
        expect(again).toEqual([]);
        // #139 (PR 139c-0): the webhook record counts every delivery, so it is left out of the comparison and checked on its own.
        // Red on main until 139c merges: no row exists.
        expect(changedTables(withoutWebhookRows(afterBarrage), withoutWebhookRows(await snapshot(db))), "repeats change nothing").toEqual({});
        const paidEventId = (JSON.parse(ds[0].body) as { id: string }).id;
        expect(
          await db.query(`SELECT deliveries, outcome FROM payment_webhook_events WHERE event_id = $1`, [paidEventId]),
          "the paid event's row counts all four deliveries",
        ).toEqual([{ deliveries: 4, outcome: "checkout_paid" }]);
        expect((await invoiceOfPayment(db, p.payId)).paid_ms, "paid_at unchanged by the repeats").toBe(settled.paid_ms);

        // A second clinic: A is superseded by B, A is declined, B is paid, and the deliveries arrive reversed.
        const second = await addClinic(env, "kb");
        const a = await start(env, second, 3);
        const b = await start(env, second, 4);
        expect(b.payId, "B is a new hosted payment").not.toBe(a.payId);
        await complete(env, second, a.payId, "decline");
        await complete(env, second, b.payId, "succeed");
        const reversed = await takeDeliveries(env, second, { order: "reversed" });
        expect(reversed.length, "two events, A failed and B paid").toBe(2);
        const reversedWrong: string[] = [];
        for (const d of reversed) want(reversedWrong, "reversed delivery", await deliverCall(server, d), 200, { ok: true });
        expect(reversedWrong).toEqual([]);

        await expectActivated(db, "B", "kb", b.payId, 4, "trialing");
        expect(await attemptOf(db, a.payId), "A's attempt failed").toMatchObject({ status: "failed", failure_code: "card_declined", finished: true });
        expect(await invoiceOfPayment(db, a.payId), "A's invoice is void").toMatchObject({ status: "void", void_reason: "superseded by a new checkout" });
      }),
    TIMEOUT,
  );

  it(
    "T17: a declined payment returns checkout=declined and changes only its attempt row, and delivering payment.failed twice changes nothing more",
    () =>
      withCleanup(async (defer) => {
        // Done-when "decline". On main the start answers 404.
        const env = await boot(defer, true);
        const { db, server } = env;
        const own = await addClinic(env, "kt");
        const p = await start(env, own, 3);
        const afterStart = await snapshot(db);

        await complete(env, own, p.payId, "decline");
        const wrong: string[] = [];
        wantRedirect(wrong, "return", await returnCall(server, p.payId), "/subscription?checkout=declined");
        expect(wrong).toEqual([]);

        const afterReturn = await snapshot(db);
        const changes = changedTables(afterStart, afterReturn);
        expect(changedNames(changes), "only the attempts table changed").toEqual(["subscription_invoice_attempts"]);
        expect({ added: changes.subscription_invoice_attempts.added.length, removed: changes.subscription_invoice_attempts.removed.length }, "one row replaced").toEqual({ added: 1, removed: 1 });
        expect(await attemptOf(db, p.payId), "the attempt").toMatchObject({ status: "failed", failure_code: "card_declined", finished: true });
        expect(await invoiceOfPayment(db, p.payId), "the invoice stays open").toMatchObject({ status: "open" });
        expect((await db.query(`SELECT status FROM subscriptions WHERE clinic_id = 'kt'`))[0].status, "the subscription is unchanged").toBe("trialing");

        const ds = await takeDeliveries(env, own, { duplicate: true });
        expect(ds.length, "payment.failed twice").toBe(2);
        const delivered: string[] = [];
        for (const d of ds) want(delivered, "payment.failed", await deliverCall(server, d), 200, { ok: true });
        expect(delivered).toEqual([]);
        // #139 (PR 139c-0): the webhook record is the one thing that changes, so it is left out of the comparison and checked on its own.
        // Red on main until 139c merges: no row exists.
        expect(changedTables(withoutWebhookRows(afterReturn), withoutWebhookRows(await snapshot(db))), "nothing more changed").toEqual({});
        expect(
          await db.query(`SELECT event_id, type, deliveries, outcome FROM payment_webhook_events`),
          "one row, checkout_declined, delivered twice",
        ).toEqual([{ event_id: (JSON.parse(ds[0].body) as { id: string }).id, type: "payment.failed", deliveries: 2, outcome: "checkout_declined" }]);
      }),
    TIMEOUT,
  );

  it(
    "T18: an abandoned payment returns checkout=pending with its id, changes nothing and has no webhooks",
    () =>
      withCleanup(async (defer) => {
        // Done-when "abandon". On main the start answers 404.
        const env = await boot(defer, true);
        const { db, server } = env;
        const own = await addClinic(env, "kt");
        const p = await start(env, own, 3);
        const afterStart = await snapshot(db);

        const wrong: string[] = [];
        wantRedirect(wrong, "return", await returnCall(server, p.payId), `/subscription?checkout=pending&payment=${encodeURIComponent(p.payId)}`);
        wantRedirect(wrong, "return again", await returnCall(server, p.payId), `/subscription?checkout=pending&payment=${encodeURIComponent(p.payId)}`);
        expect(wrong).toEqual([]);
        expect(changedTables(afterStart, await snapshot(db)), "nothing changed").toEqual({});
        expect(await attemptOf(db, p.payId), "the attempt is pending").toMatchObject({ status: "pending", finished: false });
        expect(await takeDeliveries(env, own), "no webhooks").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "T19: a payment on a superseded invoice returns not_applied, logs one line with no token and changes only its attempt, and the newer payment then activates",
    () =>
      withCleanup(async (defer) => {
        // Done-when "once" (D8). On main the first start answers 404.
        const env = await boot(defer, true);
        const { db, server } = env;
        const own = await addClinic(env, "kt");
        const a = await start(env, own, 3);
        const b = await start(env, own, 4);
        expect(b.payId, "B is a new hosted payment").not.toBe(a.payId);

        await complete(env, own, a.payId, "succeed");
        const beforeA = await snapshot(db);
        const wrong: string[] = [];
        wantRedirect(wrong, "return for A", await returnCall(server, a.payId), "/subscription?checkout=not_applied");
        expect(wrong).toEqual([]);

        const line = `[payments] checkout payment not applied: ${a.payId}`;
        expect(await waitForLog(server, line), "the log has the not-applied line for A").toBe(true);
        expect(occurrences(server.log(), line), "one line for A").toBe(1);
        expect(changedNames(changedTables(beforeA, await snapshot(db))), "only the attempt changed").toEqual(["subscription_invoice_attempts"]);
        expect((await db.query(`SELECT status, plan_code, seats FROM subscriptions WHERE clinic_id = 'kt'`))[0], "the subscription is unchanged").toMatchObject({ status: "trialing" });

        await complete(env, own, b.payId, "succeed");
        const paid: string[] = [];
        wantRedirect(paid, "return for B", await returnCall(server, b.payId), "/subscription?checkout=paid");
        expect(paid).toEqual([]);
        await expectActivated(db, "B", "kt", b.payId, 4, "trialing");
        expect(await attemptOf(db, a.payId), "A's attempt succeeded").toMatchObject({ status: "succeeded", finished: true });
        expect(await invoiceOfPayment(db, a.payId), "on a void invoice").toMatchObject({ status: "void" });

        // The repeats of A (its webhook, its return) log nothing more.
        for (const d of await takeDeliveries(env, own)) await deliverCall(server, d);
        await returnCall(server, a.payId);
        expect(occurrences(server.log(), line), "repeats log nothing").toBe(1);
        expect(server.log().includes("tok_fake_"), "no token in the log").toBe(false);
      }),
    TIMEOUT,
  );

  it(
    "T20: the webhook answers 404 JSON with no provider, refuses a missing, tampered or zero signature with 401 and a log line without the body, refuses an oversize body with 413, and accepts the genuine delivery",
    () =>
      withCleanup(async (defer) => {
        // On main the no-provider POST answers a bare 404 page, not the JSON
        // body, and the start answers 404.
        const none = await boot(defer, false);
        const noneWrong: string[] = [];
        want(noneWrong, "no provider", await call(none.server, "POST", "/api/payments/webhook", { rawBody: "{}" }), 404, NOT_FOUND);
        expect(noneWrong, "no provider").toEqual([]);

        const env = await boot(defer, true);
        const { db, server } = env;
        const own = await addClinic(env, "kt");
        const p = await start(env, own, 3);
        await complete(env, own, p.payId, "succeed");
        const ds = await takeDeliveries(env, own);
        expect(ds.length, "one paid event").toBe(1);
        const genuine = ds[0];
        const SIGNATURE = Object.keys(genuine.headers).find((h) => h.toLowerCase().includes("signature")) ?? "";
        expect(SIGNATURE, "the delivery carries a signature header").not.toBe("");

        const before = await snapshot(db);
        const tampered = genuine.body.slice(0, 5) + (genuine.body[5] === "x" ? "y" : "x") + genuine.body.slice(6);
        const noSignature = Object.fromEntries(Object.entries(genuine.headers).filter(([h]) => h !== SIGNATURE));
        const zeros = "0".repeat(64);
        const wrong: string[] = [];
        want(wrong, "missing signature", await call(server, "POST", "/api/payments/webhook", { rawBody: genuine.body, headers: noSignature }), 401, { error: "invalid_signature" });
        want(wrong, "one character changed", await call(server, "POST", "/api/payments/webhook", { rawBody: tampered, headers: genuine.headers }), 401, { error: "invalid_signature" });
        want(
          wrong,
          "64 zeros",
          await call(server, "POST", "/api/payments/webhook", { rawBody: genuine.body, headers: { ...genuine.headers, [SIGNATURE]: zeros } }),
          401,
          { error: "invalid_signature" },
        );
        want(wrong, "70 000 characters", await call(server, "POST", "/api/payments/webhook", { rawBody: "a".repeat(70_000), headers: genuine.headers }), 413, { error: "payload_too_large" });
        expect(wrong, "the refusals").toEqual([]);
        expect(changedTables(before, await snapshot(db)), "nothing changed").toEqual({});
        expect(await attemptOf(db, p.payId), "the payment is still pending here").toMatchObject({ status: "pending" });

        const refusal = "[payments] webhook refused: not verified";
        expect(await waitForLog(server, refusal), "the log has the refusal line").toBe(true);
        expect(occurrences(server.log(), refusal), "one line per refused signature").toBe(3);
        for (const secret of [genuine.body, tampered, zeros, genuine.headers[SIGNATURE], p.payId]) {
          expect(server.log().includes(secret), `the log holds none of: ${secret.slice(0, 24)}`).toBe(false);
        }

        // Control: the untouched delivery is accepted and settles.
        const ok: string[] = [];
        want(ok, "the genuine delivery", await deliverCall(server, genuine), 200, { ok: true });
        expect(ok).toEqual([]);
        await expectActivated(db, "genuine", "kt", p.payId, 3, "trialing");
      }),
    TIMEOUT,
  );

  it(
    "T21: return answers 404 JSON with no provider and 303 unknown for a missing, unknown or oversize id, settles the same for any cookie, and simulate needs an owner session: 401, 403, and 404 with no provider",
    () =>
      withCleanup(async (defer) => {
        // On main the no-provider return answers a bare 404 page, and every
        // simulate call answers 404.
        const none = await boot(defer, false);
        const noneOwner = await addClinic(none, "kn");
        const noneRefused = await signedOutCookies(none);
        const noneWrong: string[] = [];
        want(noneWrong, "no provider, return", await returnCall(none.server, "pay_x"), 404, NOT_FOUND);
        want(noneWrong, "no provider, return with no id", await returnCall(none.server, null), 404, NOT_FOUND);
        want(noneWrong, "no provider, simulate signed out", await simulateCall(none.server, noneRefused[0].cookie, { action: "webhooks" }), 401, { error: "signed_out" });
        want(noneWrong, "no provider, simulate as owner", await simulateCall(none.server, noneOwner, { action: "webhooks" }), 404, NOT_FOUND);
        expect(noneWrong, "no provider").toEqual([]);

        const env = await boot(defer, true);
        const { db, server } = env;
        const own = await addClinic(env, "kt");
        const therapist = (await signIn(server.base, db, { clinicId: "kt", role: "therapist" })).cookie;
        const other = await addClinic(env, "ko");
        const refused = await signedOutCookies(env);

        const wrong: string[] = [];
        for (const [label, id] of [["no id", null], ["empty id", ""], ["unknown id", "pay_fake_zzzzzzzz_99"], ["201 characters", "p".repeat(201)]] as const) {
          wantRedirect(wrong, `return, ${label}`, await returnCall(server, id), "/subscription?checkout=unknown");
        }

        // A therapist's cookie, a stranger's and none settle the same.
        const p = await start(env, own, 3);
        const pending = `/subscription?checkout=pending&payment=${encodeURIComponent(p.payId)}`;
        wantRedirect(wrong, "return pending, therapist", await returnCall(server, p.payId, therapist), pending);
        wantRedirect(wrong, "return pending, no cookie", await returnCall(server, p.payId, null), pending);

        // The simulate gate: nothing completes the payment.
        const before = await snapshot(db);
        for (const { label, cookie } of refused) {
          want(wrong, `simulate signed out (${label})`, await simulateCall(server, cookie, { action: "complete", paymentId: p.payId, outcome: "succeed" }), 401, { error: "signed_out" });
        }
        want(wrong, "simulate, therapist", await simulateCall(server, therapist, { action: "complete", paymentId: p.payId, outcome: "succeed" }), 403, { error: "forbidden" });
        want(wrong, "simulate webhooks, therapist", await simulateCall(server, therapist, { action: "webhooks" }), 403, { error: "forbidden" });
        expect(changedTables(before, await snapshot(db)), "the gate wrote nothing").toEqual({});
        wantRedirect(wrong, "the payment stays pending", await returnCall(server, p.payId), pending);

        // An owner: bad bodies, an unknown id, a second complete.
        for (const [label, body] of [
          ["empty object", {}],
          ["unknown action", { action: "nope" }],
          ["complete with no id or outcome", { action: "complete" }],
          ["complete with a bad outcome", { action: "complete", paymentId: p.payId, outcome: "maybe" }],
          ["complete with a numeric id", { action: "complete", paymentId: 5, outcome: "succeed" }],
        ] as const) {
          want(wrong, `simulate, owner, ${label}`, await simulateCall(server, own, body), 400, { error: "invalid_request" });
        }
        want(wrong, "simulate, unknown id", await simulateCall(server, own, { action: "complete", paymentId: "pay_fake_zzzzzzzz_99", outcome: "succeed" }), 409, { error: "not_pending" });
        // Another clinic's payment, so this start doesn't supersede P.
        const q = await start(env, other, 4);
        want(wrong, "simulate, first complete", await simulateCall(server, own, { action: "complete", paymentId: q.payId, outcome: "decline" }), 200, { ok: true });
        want(wrong, "simulate, second complete", await simulateCall(server, own, { action: "complete", paymentId: q.payId, outcome: "succeed" }), 409, { error: "not_pending" });

        // Another clinic's owner can complete the payment: the fake isn't per clinic (staging behaviour).
        want(wrong, "simulate, another clinic's owner", await simulateCall(server, other, { action: "complete", paymentId: p.payId, outcome: "succeed" }), 200, { ok: true });
        wantRedirect(wrong, "return, therapist, paid", await returnCall(server, p.payId, therapist), "/subscription?checkout=paid");
        wantRedirect(wrong, "return, no cookie, paid", await returnCall(server, p.payId, null), "/subscription?checkout=paid");
        expect(wrong).toEqual([]);
        await expectActivated(db, "kt", "kt", p.payId, 3, "trialing");
      }),
    TIMEOUT,
  );

  it(
    "T22: paying for fewer seats than active staff leaves every membership alone, refuses an add and a reactivation at the limit, and allows an add only once staff are under it",
    () =>
      withCleanup(async (defer) => {
        // Done-when "fewer seats than staff". A trialing clinic with 3 seats
        // pays for 2 while its owner and two therapists are active. On main
        // the start answers 404.
        const env = await boot(defer, true);
        const { db, server } = env;
        await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('ks', 'عيادة اختبار ks', $1)`, [CREATED_AT]);
        const owner = (await signIn(server.base, db, { clinicId: "ks", role: "owner" })).cookie;
        const dead = await signIn(server.base, db, { clinicId: "ks", role: "therapist" });
        const th1 = await signIn(server.base, db, { clinicId: "ks", role: "therapist" });
        // The third seat is freed by deactivating `dead`, then used by th2.
        const off = await call(server, "POST", `/api/staff/${dead.staffId}/deactivate`, { cookie: owner });
        expect(off.status, "setup: deactivate the first therapist").toBe(200);
        const th2 = await signIn(server.base, db, { clinicId: "ks", role: "therapist" });

        const members = () =>
          db.query(`SELECT staff_id, role, deactivated_at IS NOT NULL AS deactivated FROM memberships WHERE clinic_id = 'ks' ORDER BY staff_id`);
        const membersBefore = await members();
        expect(membersBefore.filter((m) => !m.deactivated).length, "setup: owner and two therapists are active").toBe(3);

        const p = await start(env, owner, 2);
        await complete(env, owner, p.payId, "succeed");
        const wrong: string[] = [];
        wantRedirect(wrong, "return", await returnCall(server, p.payId), "/subscription?checkout=paid");
        expect(wrong).toEqual([]);
        expect(await members(), "every membership is unchanged").toEqual(membersBefore);
        await expectActivated(db, "ks", "ks", p.payId, 2, "trialing");

        const add = () => call(server, "POST", "/api/staff", { cookie: owner, body: { name: "د. ريم العتيبي", identifier: "+966500000138" } });
        const refusal = { status: 409, json: { error: "seat_limit_reached" } };
        const asRefusal = (a: Answer) => ({ status: a.status, json: a.json });
        expect(asRefusal(await add()), "add at 3 active, limit 2").toEqual(refusal);
        expect(asRefusal(await call(server, "POST", `/api/staff/${dead.staffId}/reactivate`, { cookie: owner })), "reactivate at 3 active, limit 2").toEqual(refusal);
        expect(await members(), "the refusals changed no membership").toEqual(membersBefore);

        expect((await call(server, "POST", `/api/staff/${th1.staffId}/deactivate`, { cookie: owner })).status, "deactivate one").toBe(200);
        expect(asRefusal(await add()), "add at 2 active, limit 2").toEqual(refusal);

        expect((await call(server, "POST", `/api/staff/${th2.staffId}/deactivate`, { cookie: owner })).status, "deactivate another").toBe(200);
        expect((await add()).status, "add at 1 active, limit 2").toBe(201);
      }),
    TIMEOUT,
  );
});
