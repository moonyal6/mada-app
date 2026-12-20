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

// T14 to T17 of #142 (Cancel a subscription), part 142b-0: the renewals pass
// that deletes the saved card of a clinic whose cancellation has taken effect,
// through `next start` against the fake provider, written before the
// implementation, in a separate session, from the approved spec (v2). PR
// 142b-0 ships them with no app code, so they are red on main by design, until
// 142b merges. 142a (migration 0029, the `cancellation_*` functions) is on
// main, so cancellations are made for real, through `cancellation_request` as
// `mada_app`.
//
// What each does on main:
//  - T14: the first pass answers counts without `cards_removed` and
//    `cards_failed`, so the first `pass` (at T0) fails on its body.
//  - T15: POST /api/payments/simulate answers 400 to
//    {action:"card_removal_outcomes"}, not 200.
//  - T16: the bad-input checks already pass on main (the action is 400); the
//    test fails at the pass after them, which answers without cards_removed and
//    cards_failed (and later at the valid call, which answers 400, not 200).
//  - T17: the same simulate call answers 400.
//
// Every payments server gets MADA_PAYMENTS "fake", RAILWAY_ENVIRONMENT_NAME ""
// and MADA_RENEWALS_SECRET "s" x 40 plus a newline; callers send
// `Authorization: Bearer ` + "s" x 40. These tests use a FIXED CLOCK: a clinic
// first pays a real checkout (3 seats) for its token, the founder (as admin,
// cause `founder`, with a reason) puts its period at [S, E], and only then
// `setClock(db, ...)` replaces public.billing_now() in that test's own database
// (never later than the real now). S = 2026-02-28T21:00:00Z, E =
// 2026-03-31T21:00:00Z, T0 = 2026-03-11T07:00:00Z. Cancellations go through
// `cancellation_request` as mada_app, with the owner's staff id. The helpers
// are copied from pg-renewals-api.test.ts and pg-plan-change-api.test.ts;
// nothing is shared.

const TIMEOUT = 4 * SERVER_START_MS + 300_000;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const REASON = "تعديل المؤسس للاختبار";
const CLINIC_PRICE = 15000;
const SECRET = "s".repeat(40);
const ENV_SECRET = SECRET + "\n";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const JOB_URL = pathToFileURL(path.join(ROOT, "scripts", "subscription-job.mjs")).href;

const S = "2026-02-28T21:00:00Z";
const E = "2026-03-31T21:00:00Z";
const T0 = "2026-03-11T07:00:00Z";
const E_PLUS_1D = "2026-04-01T21:00:00Z";

const ZERO = { renewed: 0, past_due: 0, declined: 0, no_card: 0, pending: 0, not_applied: 0, skipped: 0, failed: 0, cards_removed: 0, cards_failed: 0 };
const counts = (some: Partial<typeof ZERO>) => ({ ...ZERO, ...some });

type Defer = (cleanup: () => unknown) => void;
type Env = { db: TestDb; server: Server };
type Login = { cookie: string; token: string; staffId: string };

/* ─── Database ─────────────────────────────────────────────────────────── */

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

/** `cancellation_request` as mada_app in the clinic's context, as the owner's request would run; returns the jsonb answer. */
async function cancelAsApp(db: TestDb, clinic: string, actor: string): Promise<{ result?: string }> {
  const client = new pg.Client({ connectionString: db.url });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.clinic_id', $1, true)`, [clinic]);
    const r = (await client.query(`SELECT public.cancellation_request($1, $2) AS r`, [clinic, actor])).rows[0].r as { result?: string };
    await client.query("COMMIT");
    return r;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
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

/** A new clinic (trialing, from the database) with an owner signed in. */
async function addClinic(env: Env, id: string): Promise<Login> {
  await env.db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [id, `عيادة اختبار ${id}`, CREATED_AT]);
  return signIn(env.server.base, env.db, { clinicId: id, role: "owner" });
}

const count = async (db: TestDb, sql: string, params: unknown[] = []) => Number((await db.query(sql, params))[0].n);

/* ─── HTTP ─────────────────────────────────────────────────────────────── */

type Answer = { status: number; text: string; json: unknown; headers: Headers };
type CallOptions = { cookie?: string | null; body?: unknown; headers?: Record<string, string> };

async function call(server: Server, method: string, urlPath: string, o: CallOptions = {}): Promise<Answer> {
  const headers: Record<string, string> = { ...o.headers };
  if (o.cookie) headers.cookie = o.cookie;
  let body: string | undefined;
  if (o.body !== undefined) {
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
  return { status: res.status, text, json, headers: res.headers };
}

const noStore = (a: Answer) => (a.headers.get("cache-control") ?? "").includes("no-store");

/** Records a mismatch when the answer isn't `status` with the JSON `json`, JSON and no-store. */
function want(wrong: string[], label: string, a: Answer, status: number, json: unknown): void {
  const ok = a.status === status && a.json !== null && isDeepStrictEqual(a.json, json) && noStore(a);
  if (!ok) {
    wrong.push(`${label}: got ${a.status} ${a.text.slice(0, 120)} (no-store: ${noStore(a)}), want ${status} ${JSON.stringify(json)} with no-store`);
  }
}

/** The renewals pass with the right bearer. */
const renewalsCall = (server: Server) =>
  call(server, "POST", "/api/payments/renewals", { headers: { authorization: `Bearer ${SECRET}` } });

/** A pass that must answer 200 with exactly `expected` counts. Returns the raw body. */
async function pass(server: Server, expected: Partial<typeof ZERO>, label: string): Promise<string> {
  const a = await renewalsCall(server);
  const wrong: string[] = [];
  want(wrong, label, a, 200, { ok: true, counts: counts(expected) });
  expect(wrong, label).toEqual([]);
  return a.text;
}

const simulateCall = (server: Server, cookie: string | null, body: unknown) =>
  call(server, "POST", "/api/payments/simulate", { cookie, body });
const returnCall = (server: Server, id: string) => call(server, "GET", `/api/subscription/checkout/return?id=${encodeURIComponent(id)}`);

type Delivery = { body: string; headers: Record<string, string> };

/** The events of a given type in a list of deliveries. */
function eventsOf(ds: Delivery[], type: string): { id: string; type: string; paymentId: string; amountHalalas: number }[] {
  return ds.map((d) => JSON.parse(d.body) as { id: string; type: string; paymentId: string; amountHalalas: number }).filter((e) => e.type === type);
}

/* ─── Steps ────────────────────────────────────────────────────────────── */

/** A checkout start that must succeed: returns the provider's payment id. */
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

/** Queues the fake's next card removal outcomes, through simulate, as an owner. */
async function queueRemovals(env: Env, cookie: string, outcomes: string[]) {
  const a = await simulateCall(env.server, cookie, { action: "card_removal_outcomes", outcomes });
  expect({ status: a.status, json: a.json }, `card_removal_outcomes ${outcomes.join(",")}`).toEqual({ status: 200, json: { ok: true } });
}

/** A clinic that pays for clinic, 3 seats, through checkout (real clock); its checkout deliveries are drained. */
async function payClinic(env: Env, id: string): Promise<Login> {
  const owner = await addClinic(env, id);
  const payId = await start(env, owner.cookie, 3);
  await complete(env, owner.cookie, payId, "succeed");
  const r = await returnCall(env.server, payId);
  expect({ status: r.status }, `${id}: the return`).toEqual({ status: 303 });
  await takeDeliveries(env, owner.cookie);
  return owner;
}

/** A paid clinic whose period the founder puts at [S, E]. The clock is the caller's. */
async function readyClinic(env: Env, id: string): Promise<Login> {
  const owner = await payClinic(env, id);
  await founder(env.db, id, `current_period_start = '${S}', current_period_end = '${E}'`);
  return owner;
}

type Row = Record<string, unknown>;

/** A clinic's card and token rows, as text. */
async function cardRows(db: TestDb, clinic: string): Promise<string[]> {
  return [
    ...(await db.query(`SELECT x::text AS r FROM subscription_cards x WHERE clinic_id = $1`, [clinic])),
    ...(await db.query(`SELECT x::text AS r FROM subscription_card_tokens x WHERE clinic_id = $1`, [clinic])),
  ].map((r) => String(r.r));
}

const tokenOf = async (db: TestDb, clinic: string) =>
  String((await db.query(`SELECT token FROM subscription_card_tokens WHERE clinic_id = $1`, [clinic]))[0].token);

/** The `card_removed` rows, as clinic, period end (ms) and requested_by. */
const removedRows = (db: TestDb) =>
  db.query(
    `SELECT clinic_id, floor(extract(epoch FROM period_end) * 1000)::float8 AS end_ms, requested_by
     FROM subscription_cancellations WHERE kind = 'card_removed' ORDER BY clinic_id`,
  );

const renewalsOf = (db: TestDb, clinic: string) =>
  db.query(
    `SELECT i.status AS invoice_status, i.total_halalas
     FROM subscription_renewals r JOIN subscription_invoices i ON i.number = r.invoice_number AND i.clinic_id = r.clinic_id
     WHERE r.clinic_id = $1 ORDER BY r.period_start`,
    [clinic],
  );

const renewalAttempts = (db: TestDb, clinic: string): Promise<Row[]> =>
  db.query(
    `SELECT a.status, a.failure_code
     FROM subscription_invoice_attempts a
     JOIN subscription_renewals r ON r.invoice_number = a.invoice_number AND r.clinic_id = a.clinic_id
     WHERE a.clinic_id = $1 ORDER BY a.id`,
    [clinic],
  );

const invoiceCount = (db: TestDb, clinic: string) => count(db, `SELECT count(*)::int AS n FROM subscription_invoices WHERE clinic_id = $1`, [clinic]);

const occurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1;

/** Waits until the log holds `text` at least `n` times (or 5 s), then returns how many times it holds it. */
async function waitForCount(server: Server, text: string, n: number): Promise<number> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && occurrences(server.log(), text) < n) await new Promise((r) => setTimeout(r, 100));
  return occurrences(server.log(), text);
}

type Job = {
  runSubscriptionJob: (options: {
    connectionString: string;
    now: Date;
    report: (error: unknown, context: { clinicId: string | null }) => void | Promise<void>;
  }) => Promise<{ changed: { clinicId: string; from: string; to: string }[]; failed: { clinicId: string; code: string | null }[] }>;
};

/** A clinic cancelled by its owner through the database function, at the clock the caller has set. */
async function cancel(env: Env, clinic: string, owner: Login): Promise<void> {
  const r = await cancelAsApp(env.db, clinic, owner.staffId);
  expect(r, `${clinic}: cancellation_request`).toMatchObject({ result: "cancelled" });
}

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("the renewals pass and the saved card of a cancelled clinic, through next start (#142)", () => {
  it(
    "T14: the pass deletes the card of each cancelled clinic only once the period has ended (a token the provider no longer holds counts as gone), keeps the card of a clinic that renewed, charges the cancelled ones nothing, and a restored token is then declined unknown_token",
    () =>
      withCleanup(async (defer) => {
        // Done-when "the saved card is deleted at the provider when the
        // cancellation takes effect". Fails if the removal is skipped, happens
        // before E, or charges X, or if not_found counts as a failure. On main
        // the first pass answers counts with no cards_removed or cards_failed.
        const env = await boot(defer, true);
        const { db, server } = env;
        const x = await readyClinic(env, "kx");
        const y = await readyClinic(env, "ky");
        const z = await readyClinic(env, "kz");
        await setClock(db, T0);
        await cancel(env, "kx", x);
        await cancel(env, "kz", z);
        // Z's token is one the fake never minted (the provider no longer holds it).
        await db.query(`UPDATE subscription_card_tokens SET token = 'tok_planted_z' WHERE clinic_id = 'kz'`);
        await takeDeliveries(env, y.cookie);

        const tokenX = await tokenOf(db, "kx");
        const cardX = (await db.query(`SELECT to_jsonb(x) AS j FROM subscription_cards x WHERE clinic_id = 'kx'`))[0].j;
        const tokenRowX = (await db.query(`SELECT to_jsonb(x) AS j FROM subscription_card_tokens x WHERE clinic_id = 'kx'`))[0].j;
        const before = { kx: await cardRows(db, "kx"), ky: await cardRows(db, "ky"), kz: await cardRows(db, "kz") };
        expect([before.kx.length, before.ky.length, before.kz.length], "each clinic has a card row and a token row").toEqual([2, 2, 2]);
        const xInvoices = await invoiceCount(db, "kx");

        // Clock T0: nothing is due.
        await pass(server, {}, "the pass at T0");
        expect(
          { kx: await cardRows(db, "kx"), ky: await cardRows(db, "ky"), kz: await cardRows(db, "kz") },
          "every card row is kept at T0",
        ).toEqual(before);
        expect(await removedRows(db), "no card_removed row at T0").toEqual([]);

        // Clock E: Y renews, X's and Z's cards go.
        await setClock(db, E);
        await pass(server, { renewed: 1, cards_removed: 2 }, "the pass at E");
        expect(await cardRows(db, "kx"), "X: card and token rows are gone").toEqual([]);
        expect(await cardRows(db, "kz"), "Z: card and token rows are gone").toEqual([]);
        expect(await cardRows(db, "ky"), "Y: its rows are kept (the token it renewed with)").toHaveLength(2);
        expect(await removedRows(db), "one card_removed row each for X and Z, at E, with no staff").toEqual([
          { clinic_id: "kx", end_ms: Date.parse(E), requested_by: null },
          { clinic_id: "kz", end_ms: Date.parse(E), requested_by: null },
        ]);

        const yRenewal = await renewalsOf(db, "ky");
        expect(yRenewal, "Y: one paid renewal invoice").toMatchObject([{ invoice_status: "paid" }]);
        const delivered = await takeDeliveries(env, y.cookie);
        expect(delivered, "exactly one delivery").toHaveLength(1);
        const paid = eventsOf(delivered, "payment.paid");
        expect(paid, "exactly one payment.paid, for Y's amount").toHaveLength(1);
        expect(paid[0].amountHalalas, "the amount of Y's renewal").toBe(Number(yRenewal[0].total_halalas));
        expect(await renewalsOf(db, "kx"), "X: no renewal row").toEqual([]);
        expect(await invoiceCount(db, "kx"), "X: no invoice for E").toBe(xInvoices);
        expect(await renewalAttempts(db, "ky"), "Y's token, never removed, was paid in the pass").toMatchObject([{ status: "succeeded" }]);

        // Proof at the provider: X's old token comes back, X is active again and due,
        // and the fake has deleted that token, so the charge is declined unknown_token.
        await db.query(`INSERT INTO subscription_cards SELECT * FROM jsonb_populate_record(NULL::subscription_cards, $1::jsonb)`, [JSON.stringify(cardX)]);
        await db.query(`INSERT INTO subscription_card_tokens SELECT * FROM jsonb_populate_record(NULL::subscription_card_tokens, $1::jsonb)`, [
          JSON.stringify(tokenRowX),
        ]);
        expect(await tokenOf(db, "kx"), "X's old token is back").toBe(tokenX);
        await founder(db, "kx", `status = 'active', current_period_start = '${S}', current_period_end = '${E}'`);
        await pass(server, { past_due: 1 }, "the pass with X's old token");
        expect(await renewalAttempts(db, "kx"), "X's new attempt failed with unknown_token").toMatchObject([
          { status: "failed", failure_code: "unknown_token" },
        ]);
      }),
    TIMEOUT,
  );

  it(
    "T15: a provider failure keeps the card rows, writes no card_removed row and logs one line naming only the clinic, and the next pass retries and removes the card",
    () =>
      withCleanup(async (defer) => {
        // Fails if the rows go before the provider succeeds, or a failure isn't
        // retried. On main the simulate call answers 400.
        const env = await boot(defer, true);
        const { db, server } = env;
        const x = await readyClinic(env, "kx");
        await setClock(db, T0);
        await cancel(env, "kx", x);
        await queueRemovals(env, x.cookie, ["fail"]);
        const before = await cardRows(db, "kx");
        expect(before, "X has a card row and a token row").toHaveLength(2);

        await setClock(db, E);
        await pass(server, { cards_failed: 1 }, "the pass with a failing provider");
        expect(await cardRows(db, "kx"), "X: the rows are kept").toEqual(before);
        expect(await removedRows(db), "no card_removed row").toEqual([]);
        expect(await waitForCount(server, "[payments] card removal failed: kx", 1), "one log line for X").toBe(1);

        await pass(server, { cards_removed: 1 }, "the next pass");
        expect(await cardRows(db, "kx"), "X: the rows are gone").toEqual([]);
        expect(await removedRows(db), "one card_removed row").toEqual([{ clinic_id: "kx", end_ms: Date.parse(E), requested_by: null }]);
      }),
    TIMEOUT,
  );

  it(
    "T16: the simulate action card_removal_outcomes takes 1 to 20 of succeed or fail (200 ok), answers 400 invalid_request to anything else and queues none of it, and is 401 signed out, 403 for a therapist and 404 with no provider",
    () =>
      withCleanup(async (defer) => {
        // Fails if bad input is queued. The proof of "queues none of it" is the
        // pass at the end: a card removal that would fail if any "fail" had been
        // queued by a bad call. On main the valid call answers 400.
        const env = await boot(defer, true);
        const { db, server } = env;
        const x = await readyClinic(env, "kx");
        const therapist = await signIn(server.base, db, { clinicId: "kx", role: "therapist" });
        const none = await boot(defer, false);
        const outsider = await addClinic(none, "kn");
        await setClock(db, T0);
        await cancel(env, "kx", x);

        const invalid = { error: "invalid_request" };
        const wrong: string[] = [];
        const send = (outcomes: unknown, withOutcomes = true) =>
          simulateCall(server, x.cookie, withOutcomes ? { action: "card_removal_outcomes", outcomes } : { action: "card_removal_outcomes" });
        want(wrong, "outcomes: []", await send([]), 400, invalid);
        want(wrong, "outcomes: 21 items", await send(Array.from({ length: 21 }, () => "fail")), 400, invalid);
        want(wrong, 'outcomes: ["x"]', await send(["x"]), 400, invalid);
        want(wrong, 'outcomes: ["fail", "x"]', await send(["fail", "x"]), 400, invalid);
        want(wrong, "outcomes: a string", await send("fail"), 400, invalid);
        want(wrong, "outcomes: missing", await send(undefined, false), 400, invalid);
        expect(wrong, "the bad input").toEqual([]);

        const anon = await simulateCall(server, null, { action: "card_removal_outcomes", outcomes: ["fail"] });
        expect(anon.status, "signed out").toBe(401);
        const th = await simulateCall(server, therapist.cookie, { action: "card_removal_outcomes", outcomes: ["fail"] });
        expect(th.status, "a therapist").toBe(403);
        const np = await simulateCall(none.server, outsider.cookie, { action: "card_removal_outcomes", outcomes: ["fail"] });
        expect({ status: np.status, json: np.json }, "no provider").toEqual({ status: 404, json: { error: "not_found" } });

        // Nothing was queued by any of that: the first removal succeeds.
        await setClock(db, E);
        await pass(server, { cards_removed: 1 }, "the pass after the bad input");

        // 1 to 20 valid outcomes are accepted.
        const ok = await simulateCall(server, x.cookie, { action: "card_removal_outcomes", outcomes: ["fail"] });
        expect({ status: ok.status, json: ok.json }, '["fail"]').toEqual({ status: 200, json: { ok: true } });
        const twenty = await simulateCall(server, x.cookie, { action: "card_removal_outcomes", outcomes: Array.from({ length: 20 }, () => "succeed") });
        expect({ status: twenty.status, json: twenty.json }, "20 items").toEqual({ status: 200, json: { ok: true } });
      }),
    TIMEOUT,
  );

  it(
    "T17: a card is removed once and quietly: after a failed pass and a retry, later passes (also after the job moves the clinic to read_only) do nothing, and no token or provider message reaches the log or a response",
    () =>
      withCleanup(async (defer) => {
        // Fails if a card is removed twice or a token is logged. On main the
        // simulate call answers 400.
        const env = await boot(defer, true);
        const { db, server } = env;
        const x = await readyClinic(env, "kx");
        await setClock(db, T0);
        await cancel(env, "kx", x);
        const tokenX = await tokenOf(db, "kx");
        await queueRemovals(env, x.cookie, ["fail"]);

        const bodies: string[] = [];
        await setClock(db, E);
        bodies.push(await pass(server, { cards_failed: 1 }, "the pass with a failing provider"));
        bodies.push(await pass(server, { cards_removed: 1 }, "the retry"));
        expect(await removedRows(db), "one card_removed row").toEqual([{ clinic_id: "kx", end_ms: Date.parse(E), requested_by: null }]);

        await setClock(db, E_PLUS_1D);
        bodies.push(await pass(server, {}, "a pass a day later"));

        // The job moves X to read_only; the next pass finds nothing to do.
        const job = (await import(JOB_URL)) as Job;
        const reported: unknown[] = [];
        const ran = await job.runSubscriptionJob({
          connectionString: db.ownerUrl,
          now: new Date(E),
          report: (e) => {
            reported.push(e);
          },
        });
        expect({ reported: reported.length, failed: ran.failed }, "the job ran clean").toEqual({ reported: 0, failed: [] });
        expect(ran.changed, "the job moved X to read_only").toContainEqual({ clinicId: "kx", from: "cancelled", to: "read_only" });
        bodies.push(await pass(server, {}, "a pass after the job"));
        expect(await removedRows(db), "still one card_removed row").toEqual([{ clinic_id: "kx", end_ms: Date.parse(E), requested_by: null }]);

        // One log line for the one failure, and nothing else of the provider's.
        const line = "[payments] card removal failed: kx";
        expect(await waitForCount(server, line, 1), "exactly one failure line").toBe(1);
        const log = server.log();
        const TOKEN = /tok_/;
        expect(TOKEN.test("tok_fake_abcdefgh_1"), "the scan's control").toBe(true);
        expect(TOKEN.test(log), "no token in the log").toBe(false);
        expect(log.includes(tokenX), "X's own token isn't in the log").toBe(false);
        for (const body of bodies) {
          expect(TOKEN.test(body), `no token in a pass body: ${body}`).toBe(false);
          expect(body.includes(tokenX), `X's own token isn't in a pass body: ${body}`).toBe(false);
          expect(body.includes("card removal failed"), `no provider message in a pass body: ${body}`).toBe(false);
        }
        expect(log.split(line).join("").includes("card removal failed"), "no provider message in the log, past the one line").toBe(false);
      }),
    TIMEOUT,
  );
});
