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

// T12–T18 of #139 (Renewals and webhooks), part 139b-0: the HTTP half of the
// renewal pass, through `next start` against the fake provider, written before
// the implementation, in a separate session, from the approved spec (v3). PR
// 139b-0 ships them with no route, so every one is red on main by design,
// until 139b merges. The edits (T19) are read-only-inventory (.ts and
// .test.ts), audit-inventory.ts and pg-gate, each marked "#139 (PR 139b-0)";
// RI1, AI1 and G1 are red until 139b too.
//
// What each does on main, where POST /api/payments/renewals doesn't exist (the
// app's bare 404 page, not the JSON) and POST /api/payments/simulate answers
// 400 to {action:"charge_outcomes"}. Every seeding step (checkout, return,
// simulate "complete" and "webhooks", the admin edits) uses routes that exist
// on main, so each test reaches its first renewals call, and fails there:
//  - T12: the first no-provider POST answers a bare 404 page, not the JSON
//    {"error":"not_found"}.
//  - T13, T13b, T14, T15, T16, T17: the first POST answers 404, not 200 (T17:
//    not 409). T14 and T15 first queue a charge outcome, and that call answers
//    400 on main, so they fail there, one step earlier.
//  - T18: the owner's charge_outcomes answers 400, not 200.
//
// Every payments server gets MADA_PAYMENTS "fake", RAILWAY_ENVIRONMENT_NAME ""
// and MADA_RENEWALS_SECRET "s" x 40 plus a newline (the newline is deliberate:
// D18 says the secret is the trimmed value, so each authorised call proves it),
// and callers send `Authorization: Bearer ` + "s" x 40. Every other server gets
// MADA_PAYMENTS "". Each test boots its own database and server(s), so the
// fake's payment counter, charge outcomes and webhook queue never bleed from
// one test into another. Plans are seeded as admin: individual v1, clinic v1
// retired plus clinic v2 active (2-10 seats, impact dashboard), enterprise v1
// (active, not public). Status and period edits are as admin with the cause
// `founder` and a reason. A clinic that "pays through checkout" starts a
// checkout as its owner, completes the hosted payment through simulate and
// calls the return route; its checkout webhook deliveries are then drained with
// `takeDeliveries`, so a later `takeDeliveries` holds only the renewal's. A
// clinic is made due by setting its period end to today's Riyadh midnight (in
// SQL) and its start one month before. No app code is imported (the job, in
// T16, is the script's own module): everything goes through HTTP or SQL. The
// helpers are copied from pg-checkout-api.test.ts and pg-subscription-job.test.ts;
// nothing is shared.

const TIMEOUT = 4 * SERVER_START_MS + 180_000;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const REASON = "تعديل المؤسس للاختبار";
const CLINIC_PRICE = 15000;
const NOT_FOUND = { error: "not_found" };
const SECRET = "s".repeat(40);
const ENV_SECRET = SECRET + "\n";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const JOB_URL = pathToFileURL(path.join(ROOT, "scripts", "subscription-job.mjs")).href;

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

/** Active on clinic v2 with `seats`, no checkout and no token, and due today. */
const activeDue = (seats: number) =>
  `status = 'active', plan_code = 'clinic', plan_version = 2, seats = ${seats}, price_per_seat_override_halalas = NULL, ${DUE_SET}`;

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

/** What the database holds about one clinic, as one comparable value. */
async function clinicState(db: TestDb, clinic: string): Promise<Row> {
  return {
    subscription: (await db.query(`SELECT x::text AS r FROM subscriptions x WHERE clinic_id = $1`, [clinic]))[0].r,
    events: await count(db, `SELECT count(*)::int AS n FROM subscription_events WHERE clinic_id = $1`, [clinic]),
    invoices: await count(db, `SELECT count(*)::int AS n FROM subscription_invoices WHERE clinic_id = $1`, [clinic]),
    lines: await count(db, `SELECT count(*)::int AS n FROM subscription_invoice_lines WHERE clinic_id = $1`, [clinic]),
    attempts: await count(db, `SELECT count(*)::int AS n FROM subscription_invoice_attempts WHERE clinic_id = $1`, [clinic]),
    renewals: await count(db, `SELECT count(*)::int AS n FROM subscription_renewals WHERE clinic_id = $1`, [clinic]),
    cards: await cardRows(db, clinic),
  };
}

const occurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1;

/** Waits until the log holds `text` at least `n` times (or 5 s), then returns how many times it holds it. */
async function waitForCount(server: Server, text: string, n: number): Promise<number> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && occurrences(server.log(), text) < n) await new Promise((r) => setTimeout(r, 100));
  return occurrences(server.log(), text);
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

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("the renewals route, through next start (#139)", () => {
  it(
    "T12: the route answers 404 with no provider, no secret or a short secret, then 401 for a missing, wrong, extended or cookie-only credential with nothing written and one log line each, and the lower-case scheme renews",
    () =>
      withCleanup(async (defer) => {
        // Done-when "a wrong or missing secret gives 401 and nothing is
        // written". Four servers. On main every POST answers a bare 404 page,
        // so the first no-provider check fails on its body.
        const wrong: string[] = [];

        // No provider, with the secret.
        const none = await boot(defer, false);
        want(wrong, "no provider, with the secret", await renewalsCall(none.server), 404, NOT_FOUND);

        // The fake with no secret, and with a secret of 31 characters padded with spaces to 40.
        const unset = await boot(defer, true, null);
        want(wrong, "fake, no secret", await renewalsCall(unset.server), 404, NOT_FOUND);
        const short = await boot(defer, true, "s".repeat(31) + " ".repeat(9));
        want(wrong, "fake, a 31-character secret padded to 40", await renewalsCall(short.server, `Bearer ${"s".repeat(31)}`), 404, NOT_FOUND);
        want(wrong, "fake, the padded value as sent", await renewalsCall(short.server, `Bearer ${"s".repeat(31)}${" ".repeat(9)}`), 404, NOT_FOUND);
        expect(wrong, "the three 404s").toEqual([]);

        // The main server, with one due clinic.
        const env = await boot(defer, true);
        const { db, server } = env;
        const owner = await payClinic(env, "kz");
        await founder(db, "kz", DUE_SET);
        const oldEnd = (await subOf(db, "kz")).end_ms;
        const before = await snapshot(db);
        const state = await clinicState(db, "kz");

        const refused: [string, Answer][] = [
          ["no Authorization", await renewalsCall(server, null)],
          ["Bearer wrong", await renewalsCall(server, "Bearer wrong")],
          ["Bearer <secret>x", await renewalsCall(server, `Bearer ${SECRET}x`)],
          ["an owner's cookie, no header", await renewalsCall(server, null, owner)],
        ];
        for (const [label, a] of refused) want(wrong, label, a, 401, { error: "unauthorized" });
        expect(wrong, "the four 401s").toEqual([]);

        expect(changedTables(before, await snapshot(db)), "the four 401s changed nothing").toEqual({});
        expect(await clinicState(db, "kz"), "kz is untouched, with no renewal row and no new attempt").toEqual(state);
        expect(await count(db, `SELECT count(*)::int AS n FROM subscription_renewals`), "no renewal row anywhere").toBe(0);
        expect(await subOf(db, "kz"), "kz is still active with its old period").toMatchObject({ status: "active", end_ms: oldEnd });

        const line = "[payments] renewals refused: bad secret";
        expect(await waitForCount(server, line, 4), "one log line per 401").toBe(4);
        const log = server.log();
        expect({ secret: log.includes(SECRET), wrongValue: log.includes("Bearer wrong") }, "the log has neither the secret nor the sent values").toEqual({ secret: false, wrongValue: false });

        // Control: the lower-case scheme, and the trimmed secret, renew.
        const ok = await renewalsCall(server, `bearer ${SECRET}`);
        want(wrong, "lower-case scheme", ok, 200, { ok: true, counts: counts({ renewed: 1 }) });
        expect(wrong, "the control").toEqual([]);
        const moved = await subOf(db, "kz");
        expect({ status: moved.status, start: moved.start_ms, endMoved: moved.end_ms !== oldEnd, endIsNext: moved.end_is_next }, "kz's period has moved").toEqual({
          status: "active",
          start: oldEnd,
          endMoved: true,
          endIsNext: true,
        });
        expectNoSecretsInLog(server, "T12");
      }),
    TIMEOUT,
  );

  it(
    "T13: a due clinic renews end to end, with one paid invoice, one succeeded attempt that is the provider's payment, the next period and one payment event, and a second pass changes nothing",
    () =>
      withCleanup(async (defer) => {
        // Done-when "once per period". On main the first POST answers 404.
        const env = await boot(defer, true);
        const { db, server } = env;
        const owner = await payClinic(env, "ka");
        await founder(db, "ka", DUE_SET);
        const was = await subOf(db, "ka");
        const cards = await cardRows(db, "ka");
        const events = await paymentEvents(db, "ka");

        await pass(server, { renewed: 1 }, "the first pass");

        const renewals = await renewalsOf(db, "ka");
        expect(renewals, "one renewal, with a paid invoice for [old end, next end] and one line").toEqual([
          {
            number: expect.any(Number),
            invoice_status: "paid",
            total_halalas: CLINIC_PRICE * 3,
            subtotal_halalas: CLINIC_PRICE * 3,
            vat_halalas: 0,
            old_end_ms: was.end_ms,
            starts_at_old_end: true,
            ends_at_next: true,
            has_paid_at: true,
            lines: 1,
          },
        ]);
        const paid = eventsOf(await takeDeliveries(env, owner), "payment.paid");
        expect(paid.length, "one payment.paid delivery").toBe(1);
        expect(await renewalAttempts(db, "ka"), "one succeeded card attempt, the provider's payment").toEqual([
          {
            id: expect.any(String),
            method: "card",
            status: "succeeded",
            failure_code: null,
            reference: paid[0].paymentId,
            amount_halalas: CLINIC_PRICE * 3,
            finished: true,
          },
        ]);
        expect(await subOf(db, "ka"), "the subscription is active with the new period").toMatchObject({
          status: "active",
          start_ms: was.end_ms,
          end_is_next: true,
          seats: 3,
        });
        expect((await subOf(db, "ka")).end_ms, "the end moved").not.toBe(was.end_ms);
        expect(await paymentEvents(db, "ka"), "exactly one new payment event").toBe(events + 1);
        expect(await cardRows(db, "ka"), "the card and the token are unchanged").toEqual(cards);

        const after = await snapshot(db);
        await pass(server, {}, "the second pass");
        expect(changedTables(after, await snapshot(db)), "the second pass changed nothing").toEqual({});
        expect(await takeDeliveries(env, owner), "no second payment").toEqual([]);
        expectNoSecretsInLog(server, "T13");
      }),
    TIMEOUT,
  );

  it(
    "T13b: one pass over four due clinics goes on after one fails: kb has no card, kc is not billable, kf fails, kg renews, and with the failure gone kf renews on the next pass",
    () =>
      withCleanup(async (defer) => {
        // Done-when "a failure for one clinic doesn't stop the pass". Its own
        // server and database: every clinic is due, and the ids sort (COLLATE
        // "C") kb, kc, kf, kg, so kf is not last. Fails if renewalsDue yields
        // only the first id (kb alone: renewed would be 0), or if the pass
        // stops at kf (kg never renews). On main the first POST answers 404.
        const env = await boot(defer, true);
        const { db, server } = env;
        await addClinic(env, "kb");
        await founder(db, "kb", activeDue(2));
        await addClinic(env, "kc");
        await founder(db, "kc", activeDue(0));
        const kfOwner = await payClinic(env, "kf");
        await founder(db, "kf", DUE_SET);
        await payClinic(env, "kg");
        await founder(db, "kg", DUE_SET);
        await db.query(
          `CREATE FUNCTION test_block_kf() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'blocked' USING ERRCODE = 'P0001'; END $$`,
        );
        await db.query(
          `CREATE TRIGGER test_block_kf BEFORE INSERT ON subscription_renewals FOR EACH ROW WHEN (NEW.clinic_id = 'kf') EXECUTE FUNCTION test_block_kf()`,
        );

        const kb = await subOf(db, "kb");
        const kc = await clinicState(db, "kc");
        const kf = await clinicState(db, "kf");
        const kg = await subOf(db, "kg");
        const kgEvents = await paymentEvents(db, "kg");

        await pass(server, { renewed: 1, no_card: 1, skipped: 1, failed: 1 }, "the first pass");

        // kb: an open invoice, no attempt, past_due, the period end kept.
        expect(await renewalsOf(db, "kb"), "kb: one open renewal invoice").toMatchObject([{ invoice_status: "open", old_end_ms: kb.end_ms, lines: 1 }]);
        expect(await renewalAttempts(db, "kb"), "kb: no attempt").toEqual([]);
        expect(await subOf(db, "kb"), "kb: past_due, period end kept").toMatchObject({ status: "past_due", end_ms: kb.end_ms });
        // kc: nothing written.
        expect(await clinicState(db, "kc"), "kc: as seeded").toEqual(kc);
        // kf: nothing written either.
        expect(await clinicState(db, "kf"), "kf: no invoice, renewal row or attempt, the subscription unchanged").toEqual(kf);
        // kg: renewed.
        expect(await renewalsOf(db, "kg"), "kg: a paid invoice").toMatchObject([{ invoice_status: "paid", old_end_ms: kg.end_ms, ends_at_next: true }]);
        expect(await renewalAttempts(db, "kg"), "kg: one succeeded attempt").toMatchObject([{ status: "succeeded" }]);
        expect(await subOf(db, "kg"), "kg: the new period").toMatchObject({ status: "active", start_ms: kg.end_ms, end_is_next: true });
        expect(await paymentEvents(db, "kg"), "kg: one new payment event").toBe(kgEvents + 1);
        const delivered = await takeDeliveries(env, kfOwner);
        expect(
          delivered.map((d) => (JSON.parse(d.body) as { type: string }).type),
          "exactly one payment.paid, and nothing else",
        ).toEqual(["payment.paid"]);

        expect(await waitForCount(server, "[payments] renewal not billable: kc", 1), "kc: one not-billable line").toBe(1);
        expect(await waitForCount(server, "[payments] renewal failed: kf (renewal_begin failed: P0001)", 1), "kf: one failed line").toBe(1);
        expectNoSecretsInLog(server, "after the first pass");

        // Drop the trigger: kf renews, kc is skipped again, kb is no longer due.
        await db.query(`DROP TRIGGER test_block_kf ON subscription_renewals`);
        await pass(server, { renewed: 1, skipped: 1 }, "the second pass");
        expect(await renewalsOf(db, "kf"), "kf: a paid invoice").toMatchObject([{ invoice_status: "paid" }]);
        expect(await subOf(db, "kf"), "kf: active with the new period").toMatchObject({ status: "active", end_is_next: true });
        expect(await renewalsOf(db, "kb"), "kb: still the one renewal").toHaveLength(1);
        expectNoSecretsInLog(server, "T13b");
      }),
    TIMEOUT,
  );

  it(
    "T14: a declined charge fails its attempt with card_declined, makes the clinic past_due with the period end kept and the invoice open, and a second pass does nothing",
    () =>
      withCleanup(async (defer) => {
        // Done-when "a decline keeps current_period_end". On main the
        // charge_outcomes call answers 400.
        const env = await boot(defer, true);
        const { db, server } = env;
        const owner = await payClinic(env, "kd");
        await founder(db, "kd", DUE_SET);
        await queueOutcomes(env, owner, ["decline"]);
        const was = await subOf(db, "kd");
        const events = await paymentEvents(db, "kd");

        await pass(server, { past_due: 1 }, "the first pass");

        const failed = eventsOf(await takeDeliveries(env, owner), "payment.failed");
        expect(failed.length, "one payment.failed queued").toBe(1);
        expect(await renewalsOf(db, "kd"), "the invoice stays open").toMatchObject([{ invoice_status: "open", old_end_ms: was.end_ms }]);
        expect(await renewalAttempts(db, "kd"), "the attempt failed card_declined, with the provider's payment id").toEqual([
          {
            id: expect.any(String),
            method: "card",
            status: "failed",
            failure_code: "card_declined",
            reference: failed[0].paymentId,
            amount_halalas: CLINIC_PRICE * 3,
            finished: true,
          },
        ]);
        expect(await subOf(db, "kd"), "past_due, the period end unchanged").toMatchObject({ status: "past_due", start_ms: was.start_ms, end_ms: was.end_ms });
        expect(await paymentEvents(db, "kd"), "one payment event, for the status").toBe(events + 1);

        const after = await snapshot(db);
        await pass(server, {}, "the second pass");
        expect(changedTables(after, await snapshot(db)), "a second pass changes nothing (#139 doesn't retry)").toEqual({});
        expectNoSecretsInLog(server, "T14");
      }),
    TIMEOUT,
  );

  it(
    "T15: an unanswered charge leaves the attempt pending and the clinic active, and the next pass retries it with the same key, takes no second payment and renews",
    () =>
      withCleanup(async (defer) => {
        // Done-when "an unanswered charge doesn't make the clinic past_due,
        // and its retry takes no second payment". Fails if the retry uses a
        // new key, or if unknown marks the clinic past_due. On main the
        // charge_outcomes call answers 400.
        const env = await boot(defer, true);
        const { db, server } = env;
        const owner = await payClinic(env, "kt");
        await founder(db, "kt", DUE_SET);
        await queueOutcomes(env, owner, ["timeout"]);
        const was = await subOf(db, "kt");
        const events = await paymentEvents(db, "kt");

        await pass(server, { pending: 1 }, "the first pass");

        expect(await renewalAttempts(db, "kt"), "the attempt is pending, with no reference").toEqual([
          { id: expect.any(String), method: "card", status: "pending", failure_code: null, reference: null, amount_halalas: CLINIC_PRICE * 3, finished: false },
        ]);
        expect(await subOf(db, "kt"), "active, the period unchanged").toMatchObject({ status: "active", start_ms: was.start_ms, end_ms: was.end_ms });
        expect(await renewalsOf(db, "kt"), "the invoice is open").toMatchObject([{ invoice_status: "open" }]);
        expect(await waitForCount(server, "[payments] renewal charge unanswered: kt", 1), "one unanswered line").toBe(1);
        const first = eventsOf(await takeDeliveries(env, owner), "payment.paid");
        expect(first.length, "one payment.paid, the provider took the payment").toBe(1);
        const p1 = first[0].paymentId;
        const attemptId = (await renewalAttempts(db, "kt"))[0].id;

        await pass(server, { renewed: 1 }, "the second pass");

        expect(await renewalAttempts(db, "kt"), "the same attempt, succeeded, with P1").toEqual([
          { id: attemptId, method: "card", status: "succeeded", failure_code: null, reference: p1, amount_halalas: CLINIC_PRICE * 3, finished: true },
        ]);
        expect(await renewalsOf(db, "kt"), "one invoice for the period, paid").toMatchObject([{ invoice_status: "paid", old_end_ms: was.end_ms, ends_at_next: true }]);
        expect(await subOf(db, "kt"), "active with the new period").toMatchObject({ status: "active", start_ms: was.end_ms, end_is_next: true });
        expect(await paymentEvents(db, "kt"), "one payment event").toBe(events + 1);
        expect(await takeDeliveries(env, owner), "no second payment was taken").toEqual([]);
        expect(occurrences(server.log(), "[payments] renewal charge unanswered: kt"), "still one unanswered line").toBe(1);
        expectNoSecretsInLog(server, "T15");
      }),
    TIMEOUT,
  );

  it(
    "T16: a clinic with no saved card gets an open invoice, no attempt and past_due, and after the job moves a paid clinic to past_due the pass renews it, with the events scheduled_job then payment",
    () =>
      withCleanup(async (defer) => {
        // Done-when "success restores active" (D2, D6). On main the first POST
        // answers 404.
        const env = await boot(defer, true);
        const { db, server } = env;
        await addClinic(env, "kn");
        await founder(db, "kn", activeDue(2));
        const kn = await subOf(db, "kn");

        await pass(server, { no_card: 1 }, "the no-card pass");
        expect(await renewalsOf(db, "kn"), "kn: an open invoice").toMatchObject([{ invoice_status: "open", old_end_ms: kn.end_ms }]);
        expect(await renewalAttempts(db, "kn"), "kn: no attempt").toEqual([]);
        expect(await subOf(db, "kn"), "kn: past_due, period end kept").toMatchObject({ status: "past_due", end_ms: kn.end_ms });

        // The job first.
        await payClinic(env, "kj");
        await founder(db, "kj", DUE_SET);
        const kj = await subOf(db, "kj");
        const lastEvent = Number((await db.query(`SELECT coalesce(max(id), 0)::text AS m FROM subscription_events`))[0].m);

        const job = (await import(JOB_URL)) as Job;
        const reported: unknown[] = [];
        const ran = await job.runSubscriptionJob({
          connectionString: db.ownerUrl,
          now: new Date(),
          report: (e) => {
            reported.push(e);
          },
        });
        expect({ reported: reported.length, failed: ran.failed }, "the job ran clean").toEqual({ reported: 0, failed: [] });
        expect(ran.changed, "the job moved kj to past_due").toContainEqual({ clinicId: "kj", from: "active", to: "past_due" });
        expect(await subOf(db, "kj"), "kj is past_due").toMatchObject({ status: "past_due", end_ms: kj.end_ms });

        await pass(server, { renewed: 1 }, "the pass after the job");
        expect(await subOf(db, "kj"), "kj is active with the new period").toMatchObject({ status: "active", start_ms: kj.end_ms, end_is_next: true });
        expect(
          (await db.query(`SELECT cause FROM subscription_events WHERE clinic_id = 'kj' AND id > $1 ORDER BY id`, [lastEvent])).map((r) => r.cause),
          "the events are scheduled_job then payment",
        ).toEqual(["scheduled_job", "payment"]);
        expectNoSecretsInLog(server, "T16");
      }),
    TIMEOUT,
  );

  it(
    "T17: a held pass lock gives 409 renewals_running and writes nothing, the pass runs once it is released, and it leaves the lock free afterwards",
    () =>
      withCleanup(async (defer) => {
        // Done-when "a held pass lock gives 409 and writes nothing". Fails if
        // the pass drops withRenewalsLock, or returns its connection with
        // release() instead of release(true) (the session lock would stay).
        // On main the first POST answers 404.
        const env = await boot(defer, true);
        const { db, server } = env;
        await payClinic(env, "kl");
        await founder(db, "kl", DUE_SET);

        const holder = new pg.Client({ connectionString: db.ownerUrl });
        await holder.connect();
        defer(() => holder.end());
        await holder.query(`SELECT pg_advisory_lock(4, 0)`);

        const before = await snapshot(db);
        const wrong: string[] = [];
        want(wrong, "while the lock is held", await renewalsCall(server), 409, { error: "renewals_running" });
        expect(wrong, "the 409").toEqual([]);
        expect(changedTables(before, await snapshot(db)), "nothing written, the due clinic is untouched").toEqual({});

        await holder.query(`SELECT pg_advisory_unlock(4, 0)`);
        await pass(server, { renewed: 1 }, "after the unlock");

        const probe = new pg.Client({ connectionString: db.ownerUrl });
        await probe.connect();
        try {
          // #139 (PR 139b-0): release(true) ends the pass's connection asynchronously, so poll
          // briefly (well under the pool's 10 s idle timeout, which would hide a plain release()).
          let got = false;
          const until = Date.now() + 2000;
          while (!got && Date.now() < until) {
            got = (await probe.query(`SELECT pg_try_advisory_lock(4, 0) AS got`)).rows[0].got;
            if (!got) await new Promise((r) => setTimeout(r, 100));
          }
          expect(got, "the pass released its session lock").toBe(true);
          await probe.query(`SELECT pg_advisory_unlock(4, 0)`);
        } finally {
          await probe.end();
        }
        expectNoSecretsInLog(server, "T17");
      }),
    TIMEOUT,
  );

  it(
    "T18: simulate's charge_outcomes takes an owner's 1 to 20 outcomes, refuses a therapist and a signed-out caller, rejects every other shape with 400 invalid_request, and answers 404 with no provider",
    () =>
      withCleanup(async (defer) => {
        // On main the owner's valid call answers 400.
        const env = await boot(defer, true);
        const { db, server } = env;
        const owner = await addClinic(env, "ks");
        const therapist = (await signIn(server.base, db, { clinicId: "ks", role: "therapist" })).cookie;
        const wrong: string[] = [];

        want(wrong, "an owner", await simulateCall(server, owner, { action: "charge_outcomes", outcomes: ["succeed", "decline", "timeout"] }), 200, { ok: true });
        want(wrong, "a therapist", await simulateCall(server, therapist, { action: "charge_outcomes", outcomes: ["succeed"] }), 403, { error: "forbidden" });
        want(wrong, "signed out", await simulateCall(server, null, { action: "charge_outcomes", outcomes: ["succeed"] }), 401, { error: "signed_out" });

        const bad: [string, unknown][] = [
          ["outcomes missing", { action: "charge_outcomes" }],
          ['outcomes "x"', { action: "charge_outcomes", outcomes: "x" }],
          ["outcomes []", { action: "charge_outcomes", outcomes: [] }],
          ['outcomes ["maybe"]', { action: "charge_outcomes", outcomes: ["maybe"] }],
          ["21 items", { action: "charge_outcomes", outcomes: Array.from({ length: 21 }, () => "succeed") }],
        ];
        for (const [label, body] of bad) want(wrong, label, await simulateCall(server, owner, body), 400, { error: "invalid_request" });

        const none = await boot(defer, false);
        const noneOwner = await addClinic(none, "kn");
        want(wrong, "no provider, an owner", await simulateCall(none.server, noneOwner, { action: "charge_outcomes", outcomes: ["succeed"] }), 404, NOT_FOUND);

        expect(wrong, "every answer: status, body and no-store").toEqual([]);
      }),
    TIMEOUT,
  );
});
