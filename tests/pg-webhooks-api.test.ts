import { existsSync, readFileSync, rmSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { describe, expect, it } from "vitest";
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

// T20–T24 of #139 (Renewals and webhooks), part 139c-0: the webhook record,
// through `next start` against the fake provider, written before the
// implementation, in a separate session, from the approved spec (v3). PR
// 139c-0 ships them with a webhook route that writes no `payment_webhook_events`
// row, so each is red on main by design until 139c merges. The edits are E6 and
// E7 (pg-checkout-api.test.ts T16 and T17) and T25 (audit-inventory.ts), each
// marked "#139 (PR 139c-0)"; AI1 is red until 139c too.
//
// What each does on main, where POST /api/payments/webhook verifies, settles a
// checkout payment and answers 200, and records nothing:
//  - T20: the first count of recorded rows is 0, not 1 (the deliveries and the
//    activation themselves already work).
//  - T21: the first renewal delivery answers 200, but its row doesn't exist
//    (and `lib/server/webhooks.ts` is missing for the source scan).
//  - T22: the two rows don't exist.
//  - T23: the refusals (401, the log line, nothing in the log) already pass on
//    main; the test is red because the genuine delivery leaves no row.
//  - T24: the genuine delivery answers 200, not 500, because nothing is
//    recorded before settling, so the trigger never fires.
//
// Every payments server gets MADA_PAYMENTS "fake", RAILWAY_ENVIRONMENT_NAME ""
// and MADA_RENEWALS_SECRET "s" x 40 plus a newline (the newline is deliberate:
// D18 says the secret is the trimmed value, so each authorised call proves it),
// and callers send `Authorization: Bearer ` + "s" x 40. Each test boots its own
// database and server, so delivery counts and "nothing else changed" snapshots
// never share state. Plans are seeded as admin: individual v1, clinic v1
// retired plus clinic v2 active (2-10 seats, impact dashboard), enterprise v1
// (active, not public). Edits to a subscription are as admin with the cause
// `founder` and a reason. A clinic that "pays through checkout" starts a
// checkout as its owner, completes the hosted payment through simulate and
// calls the return route; its checkout deliveries are then drained with
// `takeDeliveries`, so a later `takeDeliveries` holds only the renewal's. A
// clinic is made due by setting its period end to today's Riyadh midnight (in
// SQL) and its start one month before. No app code is imported: everything goes
// through HTTP or SQL (T21's source scan reads two files as text). The helpers
// are copied from pg-checkout-api.test.ts and pg-renewals-api.test.ts; nothing
// is shared.

const TIMEOUT = 2 * SERVER_START_MS + 180_000;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const REASON = "تعديل المؤسس للاختبار";
const CLINIC_PRICE = 15000;
const SECRET = "s".repeat(40);
const ENV_SECRET = SECRET + "\n";
const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Today at midnight in Riyadh, in SQL. */
const MIDNIGHT = `((now() AT TIME ZONE 'Asia/Riyadh')::date::timestamp AT TIME ZONE 'Asia/Riyadh')`;
const DUE_SET = `current_period_end = ${MIDNIGHT}, current_period_start = ${MIDNIGHT} - interval '1 month'`;

// #142 (PR 142b-0): ZERO gains cards_removed and cards_failed (red on main until 142b merges, by design).
const ZERO = { renewed: 0, past_due: 0, declined: 0, no_card: 0, pending: 0, not_applied: 0, skipped: 0, failed: 0, cards_removed: 0, cards_failed: 0 };
const counts = (some: Partial<typeof ZERO>) => ({ ...ZERO, ...some });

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

const RECORD = "payment_webhook_events";

/** A snapshot without the webhook record. */
const withoutRecord = (s: Snap): Snap => Object.fromEntries(Object.entries(s).filter(([t]) => t !== RECORD));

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

async function boot(defer: Defer): Promise<Env> {
  const db = await createTestDb();
  defer(db.drop);
  const dataDir = makeDataDir();
  defer(() => rmSync(dataDir, { recursive: true, force: true }));
  const server = await startServer({
    dataDir,
    env: { DATABASE_URL: db.url, MADA_PAYMENTS: "fake", RAILWAY_ENVIRONMENT_NAME: "", MADA_RENEWALS_SECRET: ENV_SECRET },
  });
  defer(server.stop);
  await migrate(server.base);
  await seedPlans(db);
  return { db, server };
}

/** A new clinic (trialing, from the database) with an owner signed in; returns the owner's cookie. */
async function addClinic(env: Env, id: string): Promise<string> {
  await env.db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [id, `عيادة اختبار ${id}`, CREATED_AT]);
  return (await signIn(env.server.base, env.db, { clinicId: id, role: "owner" })).cookie;
}

const count = async (db: TestDb, sql: string, params: unknown[] = []) => Number((await db.query(sql, params))[0].n);

/** The recorded webhook rows, in event id order, as comparable values. */
const recorded = (db: TestDb) =>
  db.query(
    `SELECT event_id, type, payment_id, amount_halalas, clinic_id, deliveries, outcome, processed_at IS NOT NULL AS processed,
            floor(extract(epoch FROM processed_at) * 1000)::float8 AS processed_ms
     FROM ${RECORD} ORDER BY event_id`,
  );

const paymentEvents = (db: TestDb, clinic: string) =>
  count(db, `SELECT count(*)::int AS n FROM subscription_events WHERE clinic_id = $1 AND cause = 'payment'`, [clinic]);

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

const OK = { ok: true };

const renewalsCall = (server: Server) =>
  call(server, "POST", "/api/payments/renewals", { headers: { authorization: `Bearer ${SECRET}` } });

/** A POST that must answer 200 with exactly `expected` counts. */
async function pass(server: Server, expected: Partial<typeof ZERO>, label: string): Promise<void> {
  const a = await renewalsCall(server);
  const wrong: string[] = [];
  want(wrong, label, a, 200, { ok: true, counts: counts(expected) });
  expect(wrong, label).toEqual([]);
}

const simulateCall = (server: Server, cookie: string | null, body: unknown) =>
  call(server, "POST", "/api/payments/simulate", { cookie, body });
const returnCall = (server: Server, id: string) => call(server, "GET", `/api/subscription/checkout/return?id=${encodeURIComponent(id)}`);

type Delivery = { body: string; headers: Record<string, string> };
const deliverCall = (server: Server, d: Delivery) => call(server, "POST", "/api/payments/webhook", { rawBody: d.body, headers: d.headers });

type WebhookEvent = { id: string; type: string; paymentId: string; amountHalalas: number };
const parse = (d: Delivery) => JSON.parse(d.body) as WebhookEvent;

/** The deliveries of one event type among a list of deliveries. */
const deliveriesOf = (ds: Delivery[], type: string): Delivery[] => ds.filter((d) => parse(d).type === type);

/** Each delivery must answer 200 {"ok":true}. */
async function deliverAll(server: Server, ds: Delivery[], label: string): Promise<void> {
  const wrong: string[] = [];
  for (const [i, d] of ds.entries()) want(wrong, `${label} ${i + 1}`, await deliverCall(server, d), 200, OK);
  expect(wrong, label).toEqual([]);
}

/* ─── Steps ────────────────────────────────────────────────────────────── */

/** A start that must succeed: returns the provider's payment id. */
async function start(env: Env, cookie: string, seats: number) {
  const a = await call(env.server, "POST", "/api/subscription/checkout", { cookie, body: { planCode: "clinic", seats } });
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
async function takeDeliveries(env: Env, cookie: string, opts: { duplicate?: boolean; order?: "as_occurred" | "reversed" } = {}): Promise<Delivery[]> {
  const a = await simulateCall(env.server, cookie, { action: "webhooks", ...opts });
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

/** A clinic that pays for clinic, `seats` seats, through checkout; its checkout deliveries are drained. Returns the owner's cookie. */
async function payClinic(env: Env, id: string, seats = 3): Promise<string> {
  const cookie = await addClinic(env, id);
  const payId = await start(env, cookie, seats);
  await complete(env, cookie, payId, "succeed");
  const r = await returnCall(env.server, payId);
  expect({ status: r.status, to: r.location }, `${id}: the return`).toEqual({ status: 303, to: "/subscription?checkout=paid" });
  await takeDeliveries(env, cookie);
  return cookie;
}

type Row = Record<string, unknown>;

async function subOf(db: TestDb, clinic: string): Promise<Row> {
  return (
    await db.query(
      `SELECT status, seats,
              floor(extract(epoch FROM current_period_start) * 1000)::float8 AS start_ms,
              floor(extract(epoch FROM current_period_end) * 1000)::float8 AS end_ms
       FROM subscriptions WHERE clinic_id = $1`,
      [clinic],
    )
  )[0];
}

/** The attempts on the clinic's renewal invoices. */
const renewalAttempts = (db: TestDb, clinic: string) =>
  db.query(
    `SELECT a.id::text AS id, a.status, a.failure_code, a.reference
     FROM subscription_invoice_attempts a
     JOIN subscription_renewals r ON r.invoice_number = a.invoice_number AND r.clinic_id = a.clinic_id
     WHERE a.clinic_id = $1 ORDER BY a.id`,
    [clinic],
  );

const occurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1;

async function waitForLog(server: Server, text: string): Promise<boolean> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (server.log().includes(text)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return server.log().includes(text);
}

/** Waits until the log holds `text` at least `n` times (or 5 s), then returns how many times it holds it. */
async function waitForCount(server: Server, text: string, n: number): Promise<number> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && occurrences(server.log(), text) < n) await new Promise((r) => setTimeout(r, 100));
  return occurrences(server.log(), text);
}

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("the webhook record, through next start (#139)", () => {
  it(
    "T20: a checkout payment's duplicated webhook is recorded once, with two deliveries and the outcome checkout_paid, activates once, and a third delivery changes only the counter",
    () =>
      withCleanup(async (defer) => {
        // Done-when "a duplicate delivery never settles twice: one payment
        // event". On main no row is written, so the first count of rows fails.
        const env = await boot(defer);
        const { db, server } = env;
        const own = await addClinic(env, "ka");
        const payId = await start(env, own, 3);
        await complete(env, own, payId, "succeed");
        const ds = await takeDeliveries(env, own, { duplicate: true });
        expect(ds.length, "a duplicated paid event is two deliveries").toBe(2);
        const event = parse(ds[0]);

        const answers = await Promise.all(ds.map((d) => deliverCall(server, d)));
        const wrong: string[] = [];
        answers.forEach((a, i) => want(wrong, `delivery ${i + 1}`, a, 200, OK));
        expect(wrong, "both concurrent deliveries").toEqual([]);

        const rows = await recorded(db);
        expect(rows.length, "one row").toBe(1);
        expect(rows[0], "the row").toMatchObject({
          event_id: event.id,
          type: "payment.paid",
          payment_id: payId,
          amount_halalas: CLINIC_PRICE * 3,
          clinic_id: "ka",
          deliveries: 2,
          outcome: "checkout_paid",
          processed: true,
        });
        expect(await paymentEvents(db, "ka"), "one payment event").toBe(1);
        expect((await subOf(db, "ka")).status, "the clinic is active").toBe("active");

        // A third delivery: only the counter moves.
        const before = await snapshot(db);
        await deliverAll(server, [ds[0]], "third delivery");
        const after = await snapshot(db);
        expect(changedTables(withoutRecord(before), withoutRecord(after)), "every other table is unchanged").toEqual({});
        const third = await recorded(db);
        expect(third.length, "still one row").toBe(1);
        expect(third[0], "deliveries 3, outcome and processed_at unchanged").toMatchObject({
          event_id: event.id,
          deliveries: 3,
          outcome: "checkout_paid",
          processed: true,
          processed_ms: rows[0].processed_ms,
        });
        expect(await paymentEvents(db, "ka"), "still one payment event").toBe(1);
      }),
    TIMEOUT,
  );

  it(
    "T21: a renewal's webhooks are recorded as confirmed, or unmatched when they arrive before the charge answer, and no delivery changes an attempt, an invoice, a subscription or a payment id",
    () =>
      withCleanup(async (defer) => {
        // Done-when "a webhook never changes an attempt, invoice or
        // subscription for a renewal payment". The flows are T13, T14 and T15
        // of 139b-0. Each clinic's checkout deliveries are drained by
        // payClinic before its pass, so only the renewal's events come here.
        // On main no row is written, so the first row check fails.
        const env = await boot(defer);
        const { db, server } = env;

        // T13's flow: a renewal paid. The webhook confirms it.
        const ka = await payClinic(env, "ka");
        await founder(db, "ka", DUE_SET);
        await pass(server, { renewed: 1 }, "ka's pass");
        const paid = deliveriesOf(await takeDeliveries(env, ka), "payment.paid");
        expect(paid.length, "ka: one payment.paid").toBe(1);
        const beforeKa = await snapshot(db);
        await deliverAll(server, paid, "ka's payment.paid");
        const afterKa = await snapshot(db);
        expect(changedNames(changedTables(beforeKa, afterKa)), "ka: only the webhook record changed").toEqual([RECORD]);
        expect(await recorded(db), "ka: one row, confirmed, with the clinic").toMatchObject([
          { event_id: parse(paid[0]).id, type: "payment.paid", payment_id: parse(paid[0]).paymentId, clinic_id: "ka", deliveries: 1, outcome: "confirmed", processed: true },
        ]);

        // T14's flow: a renewal declined. The webhook confirms it.
        const kd = await payClinic(env, "kd");
        await founder(db, "kd", DUE_SET);
        await queueOutcomes(env, kd, ["decline"]);
        await pass(server, { past_due: 1 }, "kd's pass");
        const failed = deliveriesOf(await takeDeliveries(env, kd), "payment.failed");
        expect(failed.length, "kd: one payment.failed").toBe(1);
        const beforeKd = await snapshot(db);
        await deliverAll(server, failed, "kd's payment.failed");
        expect(changedNames(changedTables(beforeKd, await snapshot(db))), "kd: only the webhook record changed").toEqual([RECORD]);
        expect(await recorded(db), "kd: its row is confirmed").toContainEqual(
          expect.objectContaining({ event_id: parse(failed[0]).id, type: "payment.failed", clinic_id: "kd", deliveries: 1, outcome: "confirmed", processed: true }),
        );

        // T15's flow: the provider took the payment but the answer was lost.
        // Its payment.paid arrives before the second pass: Mada doesn't know
        // the payment yet, so it is unmatched, and nothing else moves.
        const kt = await payClinic(env, "kt");
        await founder(db, "kt", DUE_SET);
        await queueOutcomes(env, kt, ["timeout"]);
        await pass(server, { pending: 1 }, "kt's first pass");
        const p1 = deliveriesOf(await takeDeliveries(env, kt), "payment.paid");
        expect(p1.length, "kt: one payment.paid, P1").toBe(1);
        const ktWas = await subOf(db, "kt");
        const beforeP1 = await snapshot(db);
        await deliverAll(server, p1, "P1 before the second pass");
        expect(changedNames(changedTables(beforeP1, await snapshot(db))), "kt: only the webhook record changed").toEqual([RECORD]);
        expect(await recorded(db), "kt: P1 is unmatched, with no clinic").toContainEqual(
          expect.objectContaining({ event_id: parse(p1[0]).id, payment_id: parse(p1[0]).paymentId, clinic_id: null, deliveries: 1, outcome: "unmatched", processed: true }),
        );
        expect(await renewalAttempts(db, "kt"), "kt: the attempt is still pending").toMatchObject([{ status: "pending", reference: null }]);
        expect(await subOf(db, "kt"), "kt: the period is unchanged").toMatchObject({ status: "active", start_ms: ktWas.start_ms, end_ms: ktWas.end_ms });

        await pass(server, { renewed: 1 }, "kt's second pass");
        expect(await renewalAttempts(db, "kt"), "kt: the retry succeeded with P1").toMatchObject([{ status: "succeeded", reference: parse(p1[0]).paymentId }]);

        const beforeAgain = await snapshot(db);
        await deliverAll(server, p1, "P1 again");
        const againChanges = changedTables(beforeAgain, await snapshot(db));
        expect(changedNames(againChanges), "redelivering P1 changes only the webhook record").toEqual([RECORD]);
        expect(await recorded(db), "P1: deliveries 2, still unmatched").toContainEqual(
          expect.objectContaining({ event_id: parse(p1[0]).id, deliveries: 2, outcome: "unmatched", clinic_id: null }),
        );
        expect(await recorded(db), "three rows in all").toHaveLength(3);

        // The renewals' attempts: exactly one per clinic, and each unchanged by a webhook (the diffs above).
        expect(await renewalAttempts(db, "ka"), "ka: one succeeded attempt").toMatchObject([{ status: "succeeded", reference: parse(paid[0]).paymentId }]);
        expect(await renewalAttempts(db, "kd"), "kd: one failed attempt").toMatchObject([{ status: "failed", failure_code: "card_declined", reference: parse(failed[0]).paymentId }]);

        // The webhook code never charges and never runs a pass.
        const files = ["lib/server/webhooks.ts", "app/api/payments/webhook/route.ts"];
        const missing = files.filter((f) => !existsSync(path.join(ROOT, f)));
        expect(missing, "the webhook files exist").toEqual([]);
        for (const f of files) {
          const text = readFileSync(path.join(ROOT, f), "utf8");
          expect({ file: f, charge: text.includes(".charge("), runRenewals: text.includes("runRenewals") }, `${f} neither charges nor runs a pass`).toEqual({
            file: f,
            charge: false,
            runRenewals: false,
          });
        }
      }),
    TIMEOUT,
  );

  it(
    "T22: deliveries out of order, duplicated and reversed, activate the paid payment once and record each event with two deliveries",
    () =>
      withCleanup(async (defer) => {
        // Done-when "webhooks never twice", reversed. On main no row is
        // written, so the row count fails.
        const env = await boot(defer);
        const { db, server } = env;
        const own = await addClinic(env, "ka");
        const a = await start(env, own, 3);
        const b = await start(env, own, 4);
        expect(b, "B is a new hosted payment").not.toBe(a);
        await complete(env, own, a, "decline");
        await complete(env, own, b, "succeed");
        const ds = await takeDeliveries(env, own, { order: "reversed", duplicate: true });
        expect(ds.length, "two events, each twice").toBe(4);

        await deliverAll(server, ds, "delivery");

        expect((await subOf(db, "ka")).status, "B is active").toBe("active");
        expect(await paymentEvents(db, "ka"), "B activated once: one payment event").toBe(1);
        const rows = await recorded(db);
        expect(rows.length, "two rows").toBe(2);
        expect(rows, "B paid and A declined, two deliveries each").toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: "payment.paid", payment_id: b, amount_halalas: CLINIC_PRICE * 4, deliveries: 2, outcome: "checkout_paid", processed: true }),
            expect.objectContaining({ type: "payment.failed", payment_id: a, amount_halalas: CLINIC_PRICE * 3, deliveries: 2, outcome: "checkout_declined", processed: true }),
          ]),
        );
      }),
    TIMEOUT,
  );

  it(
    "T23: a missing, changed or zero signature and a changed amount under the original signature are refused with 401 and never recorded, and the log holds neither their body nor the payment id",
    () =>
      withCleanup(async (defer) => {
        // Done-when "a refused or tampered webhook writes no row and leaves
        // the recorded row alone". On main the refusals already pass; the
        // genuine delivery then leaves no row, so the row check fails.
        const env = await boot(defer);
        const { db, server } = env;
        const own = await addClinic(env, "ka");
        const payId = await start(env, own, 3);
        await complete(env, own, payId, "succeed");
        const ds = await takeDeliveries(env, own);
        expect(ds.length, "one paid event").toBe(1);
        const genuine = ds[0];
        const SIGNATURE = Object.keys(genuine.headers).find((h) => h.toLowerCase().includes("signature")) ?? "";
        expect(SIGNATURE, "the delivery carries a signature header").not.toBe("");

        const tampered = genuine.body.slice(0, 5) + (genuine.body[5] === "x" ? "y" : "x") + genuine.body.slice(6);
        const noSignature = Object.fromEntries(Object.entries(genuine.headers).filter(([h]) => h !== SIGNATURE));
        const zeros = "0".repeat(64);
        const refused = { error: "invalid_signature" };
        const wrong: string[] = [];
        want(wrong, "missing signature", await call(server, "POST", "/api/payments/webhook", { rawBody: genuine.body, headers: noSignature }), 401, refused);
        want(wrong, "one character changed", await call(server, "POST", "/api/payments/webhook", { rawBody: tampered, headers: genuine.headers }), 401, refused);
        want(
          wrong,
          "64 zeros",
          await call(server, "POST", "/api/payments/webhook", { rawBody: genuine.body, headers: { ...genuine.headers, [SIGNATURE]: zeros } }),
          401,
          refused,
        );
        expect(wrong, "the three refusals").toEqual([]);
        expect(await count(db, `SELECT count(*)::int AS n FROM ${RECORD}`), "no row after the refusals").toBe(0);

        // The genuine delivery is recorded.
        await deliverAll(server, [genuine], "the genuine delivery");
        const rows = await recorded(db);
        expect(rows, "the genuine delivery leaves one row").toMatchObject([{ event_id: parse(genuine).id, payment_id: payId, deliveries: 1 }]);

        // A copy with the amount changed, under the original signature.
        const changed = JSON.stringify({ ...parse(genuine), amountHalalas: parse(genuine).amountHalalas + 1 });
        expect(changed, "the copy differs from the genuine body").not.toBe(genuine.body);
        const before = await snapshot(db);
        const copyWrong: string[] = [];
        want(copyWrong, "amount changed", await call(server, "POST", "/api/payments/webhook", { rawBody: changed, headers: genuine.headers }), 401, refused);
        expect(copyWrong, "the changed copy").toEqual([]);
        expect(changedTables(before, await snapshot(db)), "the changed copy changed nothing").toEqual({});
        expect(await recorded(db), "the row is unchanged, deliveries 1").toEqual(rows);

        const line = "[payments] webhook refused: not verified";
        expect(await waitForCount(server, line, 4), "one refusal line per refused copy").toBe(4);
        const log = server.log();
        for (const [label, secret] of [
          ["the changed-character body", tampered],
          ["the changed-amount body", changed],
          ["the zero signature", zeros],
          ["the payment id", payId],
        ] as const) {
          expect(log.includes(secret), `the log doesn't hold ${label}`).toBe(false);
        }
      }),
    TIMEOUT,
  );

  it(
    "T24: the delivery is recorded before anything is settled, so a failing insert answers 500 with the failure logged, settles nothing, and the redelivery then records and settles",
    () =>
      withCleanup(async (defer) => {
        // Done-when "every webhook is recorded", and the mutation "settle
        // without receiveWebhook". On main nothing is recorded first, so the
        // trigger never fires and the delivery answers 200, not 500.
        const env = await boot(defer);
        const { db, server } = env;
        const own = await addClinic(env, "ka");
        const payId = await start(env, own, 3);
        await complete(env, own, payId, "succeed");
        const ds = await takeDeliveries(env, own);
        expect(ds.length, "one paid event").toBe(1);
        const genuine = ds[0];
        const eventId = parse(genuine).id;

        await db.query(
          `CREATE FUNCTION test_block_events() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'blocked' USING ERRCODE = 'P0001'; END $$`,
        );
        await db.query(`CREATE TRIGGER test_block_events BEFORE INSERT ON ${RECORD} FOR EACH ROW EXECUTE FUNCTION test_block_events()`);

        const failedAnswer = await deliverCall(server, genuine);
        expect(failedAnswer.status, `the failing insert answers 500: ${failedAnswer.text.slice(0, 120)}`).toBe(500);
        const line = `[payments] webhook failed: ${eventId} (webhook_receive failed: P0001)`;
        expect(await waitForLog(server, line), "the log has the failure line").toBe(true);
        expect(await count(db, `SELECT count(*)::int AS n FROM ${RECORD}`), "no row").toBe(0);
        expect(
          (await db.query(`SELECT status FROM subscription_invoice_attempts WHERE method = 'card' AND reference = $1`, [payId]))[0],
          "the checkout attempt is still pending",
        ).toMatchObject({ status: "pending" });
        expect((await subOf(db, "ka")).status, "the clinic is not active").toBe("trialing");

        await db.query(`DROP TRIGGER test_block_events ON ${RECORD}`);
        await deliverAll(server, [genuine], "the redelivery");
        expect(await recorded(db), "one row, once, settled").toMatchObject([
          { event_id: eventId, payment_id: payId, clinic_id: "ka", deliveries: 1, outcome: "checkout_paid", processed: true },
        ]);
        expect((await subOf(db, "ka")).status, "the clinic is active").toBe("active");
        expect(await paymentEvents(db, "ka"), "one payment event").toBe(1);
      }),
    TIMEOUT,
  );
});
