import { rmSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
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

// T20 of #143 (Enterprise invoices paid by bank transfer), part 143b-0: the
// HTTP half of "an enterprise clinic is never charged by card", through `next
// start` against the fake provider, written before the implementation, in a
// separate session, from the approved spec (v2). PR 143b-0 ships it with no
// migration, so it is red on main by design, until 143b merges
// migrations/0032_enterprise_no_card.sql.
//
// What it does on main, where renewal_due lists an enterprise clinic and
// renewal_begin charges its saved card at the override price: every seeding
// step (checkout, return, simulate, the admin edits) uses routes that exist, so
// the test reaches its first renewals call. That POST answers 200 with a
// payment for kc (renewed 1) AND one for ke: the fake provider doesn't know ke's
// token, so ke's charge is declined (declined 1). The counts are not
// `{renewed: 1}`, so the first assertion (the pass's counts) fails there.
//
// One `next start` with MADA_PAYMENTS "fake" and the renewals secret ("s" x 40
// plus a newline, as in pg-renewals-api; callers send `Bearer ` + "s" x 40).
// Plans are seeded as admin: individual v1, clinic v1 retired plus clinic v2
// active (2-10 seats), enterprise v1 (active, not public). ke is an enterprise
// clinic: active, enterprise v1, 2 seats at an override of 14000, due today at
// Riyadh midnight, with a saved-card token row inserted by admin. kc pays
// through checkout (the fake provider saves its real token), and is then made
// due the same way. The helpers are copied from pg-renewals-api.test.ts;
// nothing is shared. No app code is imported: everything goes through HTTP or
// SQL.

const TIMEOUT = 2 * SERVER_START_MS + 180_000;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const REASON = "تعديل المؤسس للاختبار";
const CLINIC_PRICE = 15000;
const ENTERPRISE_OVERRIDE = 14000;
const SECRET = "s".repeat(40);
const ENV_SECRET = SECRET + "\n";

/** Today at midnight in Riyadh, in SQL. */
const MIDNIGHT = `((now() AT TIME ZONE 'Asia/Riyadh')::date::timestamp AT TIME ZONE 'Asia/Riyadh')`;
const DUE_SET = `current_period_end = ${MIDNIGHT}, current_period_start = ${MIDNIGHT} - interval '1 month'`;

const ZERO = { renewed: 0, past_due: 0, declined: 0, no_card: 0, pending: 0, not_applied: 0, skipped: 0, failed: 0, cards_removed: 0, cards_failed: 0 };
const counts = (some: Partial<typeof ZERO>) => ({ ...ZERO, ...some });

type Defer = (cleanup: () => unknown) => void;
type Env = { db: TestDb; server: Server };
type Row = Record<string, unknown>;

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
    env: {
      DATABASE_URL: db.url,
      MADA_PAYMENTS: "fake",
      RAILWAY_ENVIRONMENT_NAME: "",
      MADA_RENEWALS_SECRET: ENV_SECRET,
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

/** What the database holds about one clinic, as one comparable value. */
async function clinicState(db: TestDb, clinic: string): Promise<Row> {
  return {
    subscription: (await db.query(`SELECT x::text AS r FROM subscriptions x WHERE clinic_id = $1`, [clinic]))[0].r,
    events: await count(db, `SELECT count(*)::int AS n FROM subscription_events WHERE clinic_id = $1`, [clinic]),
    invoices: await count(db, `SELECT count(*)::int AS n FROM subscription_invoices WHERE clinic_id = $1`, [clinic]),
    lines: await count(db, `SELECT count(*)::int AS n FROM subscription_invoice_lines WHERE clinic_id = $1`, [clinic]),
    attempts: await count(db, `SELECT count(*)::int AS n FROM subscription_invoice_attempts WHERE clinic_id = $1`, [clinic]),
    renewals: await count(db, `SELECT count(*)::int AS n FROM subscription_renewals WHERE clinic_id = $1`, [clinic]),
    tokens: (await db.query(`SELECT x::text AS r FROM subscription_card_tokens x WHERE clinic_id = $1`, [clinic])).map((r) => String(r.r)),
  };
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
  const location = res.headers.get("location");
  const parsed = location === null ? null : new URL(location, server.base);
  return { status: res.status, text, json, headers: res.headers, location: parsed === null ? null : parsed.pathname + parsed.search };
}

const noStore = (a: Answer) => (a.headers.get("cache-control") ?? "").includes("no-store");

/** A POST to the renewals route with the right bearer that must answer 200 with exactly `expected` counts. */
async function pass(server: Server, expected: Partial<typeof ZERO>, label: string): Promise<void> {
  const a = await call(server, "POST", "/api/payments/renewals", { headers: { authorization: `Bearer ${SECRET}` } });
  const want = { ok: true, counts: counts(expected) };
  const ok = a.status === 200 && a.json !== null && isDeepStrictEqual(a.json, want) && noStore(a);
  expect(ok ? "as wanted" : `got ${a.status} ${a.text.slice(0, 160)} (no-store: ${noStore(a)}), want 200 ${JSON.stringify(want)} with no-store`, label).toBe("as wanted");
}

const simulateCall = (server: Server, cookie: string | null, body: unknown) => call(server, "POST", "/api/payments/simulate", { cookie, body });
const returnCall = (server: Server, id: string) => call(server, "GET", `/api/subscription/checkout/return?id=${encodeURIComponent(id)}`);

/** A clinic that pays for clinic, `seats` seats, through checkout; its checkout deliveries are drained. */
async function payClinic(env: Env, id: string, seats = 3): Promise<string> {
  const cookie = await addClinic(env, id);
  const started = await call(env.server, "POST", "/api/subscription/checkout", { cookie, body: { planCode: "clinic", seats } });
  expect({ status: started.status, "has redirectUrl": typeof (started.json as { redirectUrl?: unknown } | null)?.redirectUrl }, `${id}: start: ${started.text.slice(0, 120)}`).toEqual({
    status: 200,
    "has redirectUrl": "string",
  });
  const payId = new URL((started.json as { redirectUrl: string }).redirectUrl).searchParams.get("id") ?? "";
  const done = await simulateCall(env.server, cookie, { action: "complete", paymentId: payId, outcome: "succeed" });
  expect({ status: done.status, json: done.json }, `${id}: complete ${payId}`).toEqual({ status: 200, json: { ok: true } });
  const r = await returnCall(env.server, payId);
  expect({ status: r.status, to: r.location }, `${id}: the return`).toEqual({ status: 303, to: "/subscription?checkout=paid" });
  const drained = await simulateCall(env.server, cookie, { action: "webhooks" });
  expect(drained.status, `${id}: webhooks: ${drained.text.slice(0, 120)}`).toBe(200);
  return cookie;
}

/* ─── The test ─────────────────────────────────────────────────────────── */

describe("an enterprise clinic is never charged by card, through next start (#143, 143b-0)", () => {
  it(
    "T20: a renewals pass over a due enterprise clinic with a saved card and a due card clinic renews only the card clinic: the counts are one renewal, and the enterprise clinic has no renewal row, no invoice and no attempt",
    () =>
      withCleanup(async (defer) => {
        // One server. On main the pass charges ke too (the fake provider
        // declines its unknown token), so the counts are {renewed: 1,
        // declined: 1}, not {renewed: 1}.
        const env = await boot(defer);
        const { db, server } = env;

        await addClinic(env, "ke");
        await founder(
          db,
          "ke",
          `status = 'active', plan_code = 'enterprise', plan_version = 1, seats = 2, price_per_seat_override_halalas = ${ENTERPRISE_OVERRIDE}, ${DUE_SET}`,
        );
        await db.query(`INSERT INTO subscription_card_tokens(clinic_id, token, saved_at) VALUES ('ke', 'tok_fake_ke', now())`);
        await payClinic(env, "kc");
        await founder(db, "kc", DUE_SET);

        // Controls: both clinics are due and have a saved card.
        expect(
          await db.query(`SELECT clinic_id, status, plan_code, price_per_seat_override_halalas AS override, current_period_end <= now() AS due FROM subscriptions WHERE clinic_id IN ('ke', 'kc') ORDER BY 1`),
          "control: kc is a due card clinic and ke a due enterprise clinic",
        ).toEqual([
          { clinic_id: "kc", status: "active", plan_code: "clinic", override: null, due: true },
          { clinic_id: "ke", status: "active", plan_code: "enterprise", override: ENTERPRISE_OVERRIDE, due: true },
        ]);
        expect(await count(db, `SELECT count(*)::int AS n FROM subscription_card_tokens WHERE clinic_id IN ('ke', 'kc')`), "control: both have a saved card token").toBe(2);
        const keBefore = await clinicState(db, "ke");
        const kcBefore = await clinicState(db, "kc");

        // The pass: one renewal, and it is kc's.
        await pass(server, { renewed: 1 }, "the pass: the counts sum to 1");

        expect(await clinicState(db, "ke"), "ke: nothing is written, with no renewal row, invoice or attempt").toEqual(keBefore);
        expect(
          { renewals: await count(db, `SELECT count(*)::int AS n FROM subscription_renewals WHERE clinic_id = 'ke'`), attempts: await count(db, `SELECT count(*)::int AS n FROM subscription_invoice_attempts WHERE clinic_id = 'ke'`) },
          "ke: no renewal row and no attempt",
        ).toEqual({ renewals: 0, attempts: 0 });

        const kcAfter = await clinicState(db, "kc");
        expect(
          { renewals: kcAfter.renewals, attempts: Number(kcAfter.attempts) - Number(kcBefore.attempts), payment: await count(db, `SELECT count(*)::int AS n FROM subscription_invoice_attempts a JOIN subscription_renewals r ON r.invoice_number = a.invoice_number AND r.clinic_id = a.clinic_id WHERE a.clinic_id = 'kc' AND a.status = 'succeeded'`) },
          "kc: one renewal row, one new attempt, and it succeeded",
        ).toEqual({ renewals: 1, attempts: 1, payment: 1 });
      }),
    TIMEOUT,
  );
});
