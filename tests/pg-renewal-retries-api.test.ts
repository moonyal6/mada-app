import { rmSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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

// T11 and T12 of #140 (Failed payments: retries, grace and recovery), part
// 140a-0: the HTTP half of the retry schedule, through `next start` against the
// fake provider, written before the implementation, in a separate session, from
// the approved spec (v3.1). PR 140a-0 ships them with no migration, so both
// are red on main by design, until 140a merges
// migrations/0025_renewal_retries.sql.
//
// What each does on main, where there is no 0025: the clock is replaced by
// `setClock` (it creates a billing_now() nothing calls), and 0024's pass reads
// now(), so the renewal pass never makes a day-1 or day-3 retry:
//  - T11: the first pass (the decline) answers past_due:1 as wanted, and the
//    day-1 pass answers all zeros (already_failed), not declined:1.
//  - T12: the same: the day-1 pass answers all zeros, not declined:1.
//
// The helpers are copied from pg-renewals-api.test.ts; nothing is shared. A
// clinic "pays through checkout" at the real now, and its deliveries are then
// drained, so a later `takeDeliveries` holds only the renewal passes'. The
// period is then set, as admin with the cause `founder`, to [E - 1 month, E]
// with E = 2026-02-28T21:00:00Z, and `setClock(db, iso)` replaces
// public.billing_now() as admin in that test's own database with a function
// returning `iso` (never after the real now). D(n, extra) is E + n x 24 h plus
// `extra`. Every payments server gets MADA_PAYMENTS "fake",
// RAILWAY_ENVIRONMENT_NAME "" and MADA_RENEWALS_SECRET "s" x 40 plus a newline;
// callers send `Authorization: Bearer ` + "s" x 40.

const TIMEOUT = 4 * SERVER_START_MS + 180_000;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const REASON = "تعديل المؤسس للاختبار";
const CLINIC_PRICE = 15000;
const SECRET = "s".repeat(40);
const ENV_SECRET = SECRET + "\n";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const JOB_URL = pathToFileURL(path.join(ROOT, "scripts", "subscription-job.mjs")).href;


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


type Secret = string | null;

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

/** A new clinic (trialing, from the database) with an owner signed in; returns the owner's cookie. */
async function addClinic(env: Env, id: string): Promise<string> {
  await env.db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [id, `عيادة اختبار ${id}`, CREATED_AT]);
  return (await signIn(env.server.base, env.db, { clinicId: id, role: "owner" })).cookie;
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

/** The renewals route: by default with the right bearer; `auth` null sends no Authorization header. */
const renewalsCall = (server: Server, auth: string | null = `Bearer ${SECRET}`, cookie: string | null = null) =>
  call(server, "POST", "/api/payments/renewals", { cookie, headers: auth === null ? {} : { authorization: auth } });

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

/** The payment.paid / payment.failed events of a list of deliveries. */
function eventsOf(ds: Delivery[], type: string): { id: string; type: string; paymentId: string; amountHalalas: number }[] {
  return ds.map((d) => JSON.parse(d.body) as { id: string; type: string; paymentId: string; amountHalalas: number }).filter((e) => e.type === type);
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
      `SELECT status, plan_code, plan_version, seats, price_per_seat_override_halalas AS override, reason,
              floor(extract(epoch FROM current_period_start) * 1000)::float8 AS start_ms,
              floor(extract(epoch FROM current_period_end) * 1000)::float8 AS end_ms,
              (current_period_end = public.billing_period_end(current_period_start)) AS end_is_next
       FROM subscriptions WHERE clinic_id = $1`,
      [clinic],
    )
  )[0];
}

/** Each renewal of the clinic, with its invoice and the checks done in SQL. */
const renewalsOf = (db: TestDb, clinic: string) =>
  db.query(
    `SELECT i.number, i.status AS invoice_status, i.total_halalas, i.subtotal_halalas, i.vat_halalas,
            floor(extract(epoch FROM r.period_start) * 1000)::float8 AS old_end_ms,
            (i.period_start = r.period_start) AS starts_at_old_end,
            (i.period_end = public.billing_period_end(r.period_start)) AS ends_at_next,
            i.paid_at IS NOT NULL AS has_paid_at,
            (SELECT count(*)::int FROM subscription_invoice_lines l WHERE l.invoice_number = i.number AND l.clinic_id = i.clinic_id) AS lines
     FROM subscription_renewals r JOIN subscription_invoices i ON i.number = r.invoice_number AND i.clinic_id = r.clinic_id
     WHERE r.clinic_id = $1 ORDER BY r.period_start`,
    [clinic],
  );

/** The attempts on the clinic's renewal invoices. */
const renewalAttempts = (db: TestDb, clinic: string) =>
  db.query(
    `SELECT a.id::text AS id, a.method, a.status, a.failure_code, a.reference, a.amount_halalas, a.finished_at IS NOT NULL AS finished
     FROM subscription_invoice_attempts a
     JOIN subscription_renewals r ON r.invoice_number = a.invoice_number AND r.clinic_id = a.clinic_id
     WHERE a.clinic_id = $1 ORDER BY a.id`,
    [clinic],
  );

const paymentEvents = (db: TestDb, clinic: string) =>
  count(db, `SELECT count(*)::int AS n FROM subscription_events WHERE clinic_id = $1 AND cause = 'payment'`, [clinic]);

/** The card and token rows, as text. */
async function cardRows(db: TestDb, clinic: string): Promise<string[]> {
  return [
    ...(await db.query(`SELECT x::text AS r FROM subscription_cards x WHERE clinic_id = $1`, [clinic])),
    ...(await db.query(`SELECT x::text AS r FROM subscription_card_tokens x WHERE clinic_id = $1`, [clinic])),
  ].map((r) => String(r.r));
}




/** Nothing secret in the log: no token, no renewal key prefix. */
function expectNoSecretsInLog(server: Server, label: string) {
  const log = server.log();
  expect({ token: log.includes("tok_fake_"), key: log.includes("rnw_") }, `${label}: no token or key in the log`).toEqual({ token: false, key: false });
}

/* ─── The job (T16) ────────────────────────────────────────────────────── */

type Job = {
  runSubscriptionJob: (options: {
    connectionString: string;
    now: Date;
    report: (error: unknown, context: { clinicId: string | null }) => void | Promise<void>;
  }) => Promise<{ changed: { clinicId: string; from: string; to: string }[]; failed: { clinicId: string; code: string | null }[] }>;
};

/* ─── The clock ────────────────────────────────────────────────────────── */

const E_ISO = "2026-02-28T21:00:00Z";
const E_MS = Date.parse(E_ISO);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const E_PERIOD_END = "2026-03-31T21:00:00Z";

/** D(n, extra): E + n x 24 h, plus `extra` hours, as an instant. */
function D(n: number, extra: { h?: number } = {}): string {
  return new Date(E_MS + n * DAY + (extra.h ?? 0) * HOUR).toISOString().replace(".000Z", "Z");
}

/** Replaces public.billing_now() as admin in this test's own database. */
async function setClock(db: TestDb, iso: string): Promise<void> {
  if (!/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(iso)) throw new Error(`setClock: not an instant: ${iso}`);
  if (Date.parse(iso) > Date.now()) throw new Error(`setClock: ${iso} is after the real now`);
  await db.query(
    `CREATE OR REPLACE FUNCTION public.billing_now() RETURNS timestamptz LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$ BEGIN RETURN '${iso}'::timestamptz; END $$`,
  );
}

/** The period [E - 1 month, E], as the founder. */
const AT_E = `current_period_start = '2026-01-31T21:00:00Z', current_period_end = '${E_ISO}'`;

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("the renewal retries, through next start (#140)", () => {
  it(
    "T11: the pass retries on day 1 and day 3 on a fixed clock: decline, decline, nothing between, then success renews [E, billing_period_end(E)] with three distinct charges and the right webhooks",
    () =>
      withCleanup(async (defer) => {
        // On main the day-1 pass answers all zeros (already_failed), not
        // declined:1.
        const env = await boot(defer, true);
        const { db, server } = env;
        const owner = await payClinic(env, "ka", 3);
        await founder(db, "ka", AT_E);
        const events = await paymentEvents(db, "ka");

        await setClock(db, D(0, { h: 1 }));
        await queueOutcomes(env, owner, ["decline"]);
        await pass(server, { past_due: 1 }, "D(0,+1h): the first pass declines");
        await setClock(db, D(1));
        await queueOutcomes(env, owner, ["decline"]);
        await pass(server, { declined: 1 }, "D(1): the day-1 retry declines");
        await setClock(db, D(1, { h: 2 }));
        await pass(server, {}, "D(1,+2h): nothing is due");
        await setClock(db, D(3));
        await pass(server, { renewed: 1 }, "D(3): the day-3 retry succeeds");

        const renewals = await renewalsOf(db, "ka");
        expect(
          renewals.map((r) => ({ status: r.invoice_status, total: r.total_halalas, startsAtOldEnd: r.starts_at_old_end, endsAtNext: r.ends_at_next, paidAt: r.has_paid_at })),
          "one renewal invoice, paid, for the original period",
        ).toEqual([{ status: "paid", total: CLINIC_PRICE * 3, startsAtOldEnd: true, endsAtNext: true, paidAt: true }]);
        const attempts = await renewalAttempts(db, "ka");
        expect(
          attempts.map((a) => ({ method: a.method, status: a.status, amount: a.amount_halalas })),
          "three charge attempts: two failed, one succeeded",
        ).toEqual([
          { method: "card", status: "failed", amount: CLINIC_PRICE * 3 },
          { method: "card", status: "failed", amount: CLINIC_PRICE * 3 },
          { method: "card", status: "succeeded", amount: CLINIC_PRICE * 3 },
        ]);
        const refs = attempts.map((a) => String(a.reference));
        expect(new Set(refs).size, "three distinct references").toBe(3);
        expect(refs.every((r) => r !== "null" && r !== ""), "each is the provider's payment id").toBe(true);
        expect(await subOf(db, "ka"), "active, the period [E, billing_period_end(E)]").toMatchObject({
          status: "active",
          start_ms: E_MS,
          end_ms: Date.parse(E_PERIOD_END),
          end_is_next: true,
        });
        expect(await paymentEvents(db, "ka"), "two new payment events").toBe(events + 2);

        const deliveries = await takeDeliveries(env, owner);
        expect(
          { failed: eventsOf(deliveries, "payment.failed").length, paid: eventsOf(deliveries, "payment.paid").length, all: deliveries.length },
          "two payment.failed and one payment.paid",
        ).toEqual({ failed: 2, paid: 1, all: 3 });

        const after = await snapshot(db);
        await pass(server, {}, "the final pass");
        expect(changedTables(after, await snapshot(db)), "the final pass changes nothing").toEqual({});
        expect(await takeDeliveries(env, owner), "the final pass sends nothing").toEqual([]);
        expectNoSecretsInLog(server, "T11");
      }),
    TIMEOUT,
  );

  it(
    "T12: four declines on day 0, 1, 3 and 7, then the job gives read_only: no retry follows, #131 refuses a write, and nothing is deleted",
    () =>
      withCleanup(async (defer) => {
        // Done-when "read_only: #131 holds, nothing deleted". On main the
        // day-1 pass answers all zeros, not declined:1.
        const env = await boot(defer, true);
        const { db, server } = env;
        const owner = await payClinic(env, "kb", 3);
        await founder(db, "kb", AT_E);

        const created = await call(server, "POST", "/api/patients", { cookie: owner, body: { name: "مريض اختبار", caseKey: "back" } });
        expect(created.status, `the patient is added: ${created.text.slice(0, 120)}`).toBe(201);

        await setClock(db, D(0));
        await queueOutcomes(env, owner, ["decline"]);
        await pass(server, { past_due: 1 }, "D(0): the first pass declines");
        for (const n of [1, 3, 7]) {
          await setClock(db, D(n));
          await queueOutcomes(env, owner, ["decline"]);
          await pass(server, { declined: 1 }, `D(${n}): a retry declines`);
        }
        const attempts = await renewalAttempts(db, "kb");
        expect(
          attempts.map((a) => a.status),
          "four failed charge attempts",
        ).toEqual(["failed", "failed", "failed", "failed"]);
        const failed = eventsOf(await takeDeliveries(env, owner), "payment.failed");
        expect(failed.length, "four payment.failed deliveries so far").toBe(4);

        const SKIP = ["subscriptions", "subscription_events", "schema_migrations", "auth_sessions", "login_codes", "login_events"];
        const before = await snapshot(db, SKIP);

        const job = (await import(JOB_URL)) as Job;
        const reports: unknown[] = [];
        const ran = await job.runSubscriptionJob({
          connectionString: db.ownerUrl,
          now: new Date(Date.parse(D(14))),
          report: (error) => {
            reports.push(error);
          },
        });
        expect({ changed: ran.changed, failed: ran.failed, reports }, "the job at D(14)").toEqual({
          changed: [{ clinicId: "kb", from: "past_due", to: "read_only" }],
          failed: [],
          reports: [],
        });
        expect(await subOf(db, "kb"), "kb is read_only").toMatchObject({ status: "read_only", end_ms: E_MS });

        await setClock(db, D(14, { h: 1 }));
        await pass(server, {}, "D(14,+1h): no retry in read_only");
        expect(await takeDeliveries(env, owner), "no delivery").toEqual([]);

        const refused = await call(server, "POST", "/api/patients", { cookie: owner, body: { name: "مريض آخر", caseKey: "back" } });
        expect({ status: refused.status, error: (refused.json as { error?: unknown } | null)?.error }, "POST /api/patients").toEqual({ status: 403, error: "clinic_read_only" });
        const list = await call(server, "GET", "/api/patients", { cookie: owner });
        expect(list.status, "GET /api/patients").toBe(200);
        expect(list.text, "the list holds the patient").toContain("مريض اختبار");
        const exported = await call(server, "GET", "/api/export", { cookie: owner });
        expect(exported.status, "GET /api/export").toBe(200);

        const changes = changedTables(before, await snapshot(db, SKIP));
        expect(Object.keys(changes), "only audit_events changed").toEqual(["audit_events"]);
        expect(
          { added: changes.audit_events.added.length, removed: changes.audit_events.removed.length },
          "one audit row added, none removed",
        ).toEqual({ added: 1, removed: 0 });
        expect(changes.audit_events.added[0], "it is the export's clinic_exported row").toContain("clinic_exported");
        expect(
          {
            attempts: (await renewalAttempts(db, "kb")).length,
            invoices: (await renewalsOf(db, "kb")).length,
            cards: (await cardRows(db, "kb")).length,
          },
          "the attempts, the renewal invoice, the card and the token are kept",
        ).toEqual({ attempts: 4, invoices: 1, cards: 2 });
        expectNoSecretsInLog(server, "T12");
      }),
    TIMEOUT,
  );
});

