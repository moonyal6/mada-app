import pg from "pg";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, migrate, signIn, withServerOnFreshDb, type Server, type TestDb } from "./pg/harness.mjs";

// T1-T6 of #276 (Impact dashboard screen), part 276-0: the plan gate on
// GET /api/impact and who gets the /impact page, through `next start` on a
// fresh database, written before the implementation, in a separate session,
// from the approved spec (v2). PR 276-0 ships them with no app code, so T1, T2,
// T4, T5 and T6 are red on main by design, until 276a merges: the route does
// not read the plan and there is no /impact page. T3 is green on main by
// design: it guards against refusing a clinic that should get its numbers.
//
// Each test starts its own server on a fresh database. Plans are inserted and
// subscriptions set as admin with SQL (cause `founder`). The tests import no
// app code: everything goes through HTTP or SQL.

const TIMEOUT = SERVER_START_MS + 120_000;

type Ctx = { db: TestDb; server: Server };

// The spec's strings, byte for byte.
const NOT_IN_PLAN_BODY = { error: "not_in_plan", message: "أرقام العيادة غير مشمولة في خطتك الحالية." };
const NOT_IN_PLAN_TITLE = "أرقام العيادة غير مشمولة في خطتك";
const FORBIDDEN_BODY = { error: "forbidden" };
const SIGNED_OUT_BODY = { error: "signed_out" };

const P = { from: "2026-03-01", to: "2026-03-10" };
const GOOD = `/api/impact?from=${P.from}&to=${P.to}`;
const BAD = `/api/impact?from=abc&to=${P.to}`;

const REFUSED = { status: 403, body: NOT_IN_PLAN_BODY, noStore: true };

/* ─── Requests ─────────────────────────────────────────────────────────── */

async function call(server: Server, path: string, cookie?: string) {
  const res = await fetch(server.base + path, {
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
    headers: cookie === undefined ? {} : { cookie },
  });
  const text = await res.text();
  const json = (res.headers.get("content-type") ?? "").includes("application/json");
  return {
    status: res.status,
    body: json ? JSON.parse(text) : null,
    text,
    noStore: (res.headers.get("cache-control") ?? "").includes("no-store"),
    location: res.headers.get("location"),
  };
}

/** The status, body and no-store of an API answer, for one comparison. */
async function told(server: Server, path: string, cookie?: string) {
  const a = await call(server, path, cookie);
  return { status: a.status, body: a.body, noStore: a.noStore };
}

/** The status of an API answer and, for a 200, the period it is about. */
async function included(server: Server, cookie: string) {
  const a = await call(server, GOOD, cookie);
  return { status: a.status, period: a.body?.period };
}

/* ─── Seeding, as admin ────────────────────────────────────────────────── */

type Plan = { code: "individual" | "clinic" | "enterprise"; version: number };

/** An active plan version. An individual one never has the feature; a clinic one always has it. */
async function addPlan(db: TestDb, plan: Plan, dashboard: boolean): Promise<Plan> {
  const shape = {
    individual: { min: 1, max: 1, allowance: 30, shown: true },
    clinic: { min: 2, max: 20, allowance: null, shown: true },
    enterprise: { min: 5, max: 100, allowance: null, shown: false },
  }[plan.code];
  await db.query(
    `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats,
       report_allowance_per_seat, features, active, public, created_at)
     VALUES ($1, $2, 'خطة', 'Plan', 10000, $3, $4, $5, $6, true, $7, now())`,
    [plan.code, plan.version, shape.min, shape.max, shape.allowance, dashboard ? ["impact_dashboard"] : [], shape.shown],
  );
  return plan;
}

const individualPlan = (db: TestDb) => addPlan(db, { code: "individual", version: 1 }, false);
const clinicPlan = (db: TestDb) => addPlan(db, { code: "clinic", version: 1 }, true);

/** The founder's hand edit: cause `founder`, a status and, when given, a plan, in one transaction as admin. */
async function subscribe(db: TestDb, clinicId: string, status: string, plan?: Plan): Promise<void> {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
    const r = plan
      ? await client.query(
          `UPDATE subscriptions SET status = $1, plan_code = $2, plan_version = $3, price_per_seat_override_halalas = $4, reason = 'اختبار'
           WHERE clinic_id = $5`,
          [status, plan.code, plan.version, plan.code === "enterprise" ? 9000 : null, clinicId],
        )
      : await client.query(`UPDATE subscriptions SET status = $1, reason = 'اختبار' WHERE clinic_id = $2`, [status, clinicId]);
    expect(r.rowCount, `subscription rows of ${clinicId}`).toBe(1);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/** A new clinic (a trigger adds its trial subscription, with no plan) and its signed-in owner's cookie. */
async function clinicAndOwner({ db, server }: Ctx, id: string): Promise<string> {
  await migrate(server.base);
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [id, `عيادة ${id}`, new Date().toISOString()]);
  return (await signIn(server.base, db, { clinicId: id, role: "owner" })).cookie;
}

const subscriptionOf = async (db: TestDb, clinicId: string) =>
  (await db.query(`SELECT status, plan_code, plan_version FROM subscriptions WHERE clinic_id = $1`, [clinicId]))[0];

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("#276 the plan gate and the /impact page (276-0)", () => {
  it(
    "T1: the owner of an active individual-plan clinic gets 403 not_in_plan with no-store",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const cookie = await clinicAndOwner(ctx, "t1");
        await subscribe(ctx.db, "t1", "active", await individualPlan(ctx.db));

        expect(await told(ctx.server, GOOD, cookie)).toStrictEqual(REFUSED);
      }),
    TIMEOUT,
  );

  it(
    "T2: the same 403 for an enterprise version without the feature, and for an individual plan past due, cancelled and read-only",
    () =>
      withServerOnFreshDb(async (ctx) => {
        // The first enterprise version has the feature and is then retired; the clinic under test is on the second.
        await clinicAndOwner(ctx, "t2other");
        const withFeature = await addPlan(ctx.db, { code: "enterprise", version: 1 }, true);
        await subscribe(ctx.db, "t2other", "active", withFeature);
        await ctx.db.query(`UPDATE plans SET active = false WHERE code = 'enterprise' AND version = 1`);
        const without = await addPlan(ctx.db, { code: "enterprise", version: 2 }, false);
        const individual = await individualPlan(ctx.db);

        const cases = [
          { id: "t2ent", status: "active", plan: without },
          { id: "t2due", status: "past_due", plan: individual },
          { id: "t2can", status: "cancelled", plan: individual },
          { id: "t2ro", status: "read_only", plan: individual },
        ];
        const got: Record<string, unknown> = {};
        const want: Record<string, unknown> = {};
        for (const c of cases) {
          const cookie = await clinicAndOwner(ctx, c.id);
          await subscribe(ctx.db, c.id, c.status, c.plan);
          expect(await subscriptionOf(ctx.db, c.id)).toEqual({ status: c.status, plan_code: c.plan.code, plan_version: c.plan.version });
          got[c.id] = await told(ctx.server, GOOD, cookie);
          want[c.id] = REFUSED;
        }
        expect(got).toStrictEqual(want);
      }),
    TIMEOUT,
  );

  it(
    "T3: 200 for a trial with or without a plan, a plan with the feature, and a clinic with no plan, whatever its status",
    () =>
      withServerOnFreshDb(async (ctx) => {
        await migrate(ctx.server.base);
        const individual = await individualPlan(ctx.db);
        const clinic = await clinicPlan(ctx.db);
        const enterprise = await addPlan(ctx.db, { code: "enterprise", version: 1 }, true);

        const cases: { id: string; status: string; plan?: Plan }[] = [
          { id: "t3trial", status: "trialing" },
          { id: "t3trialind", status: "trialing", plan: individual },
          { id: "t3active", status: "active", plan: clinic },
          { id: "t3ent", status: "active", plan: enterprise },
          { id: "t3comped", status: "comped" },
          { id: "t3ro", status: "read_only" },
          { id: "t3roclinic", status: "read_only", plan: clinic },
          { id: "t3cancel", status: "cancelled", plan: clinic },
        ];
        const got: Record<string, unknown> = {};
        const want: Record<string, unknown> = {};
        for (const c of cases) {
          const cookie = await clinicAndOwner(ctx, c.id);
          // A new clinic is already trialing with no plan.
          if (c.status !== "trialing" || c.plan) await subscribe(ctx.db, c.id, c.status, c.plan);
          expect(await subscriptionOf(ctx.db, c.id)).toEqual({
            status: c.status,
            plan_code: c.plan?.code ?? null,
            plan_version: c.plan?.version ?? null,
          });
          got[c.id] = await included(ctx.server, cookie);
          want[c.id] = { status: 200, period: P };
        }
        expect(got).toStrictEqual(want);
      }),
    TIMEOUT,
  );

  it(
    "T4: on a not-in-plan clinic a therapist gets forbidden, a bad period gets not_in_plan and signed out gets 401; a clinic with the feature still gets 200",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const cookie = await clinicAndOwner(ctx, "t4");
        const therapist = (await signIn(ctx.server.base, ctx.db, { clinicId: "t4", role: "therapist" })).cookie;
        await subscribe(ctx.db, "t4", "active", await individualPlan(ctx.db));
        const second = await clinicAndOwner(ctx, "t4b");
        await subscribe(ctx.db, "t4b", "active", await clinicPlan(ctx.db));

        expect({
          therapist: await told(ctx.server, GOOD, therapist),
          "therapist, bad period": await told(ctx.server, BAD, therapist),
          "owner, bad period": await told(ctx.server, BAD, cookie),
          "signed out": await told(ctx.server, GOOD),
          "signed out, bad period": await told(ctx.server, BAD),
          "second clinic": await included(ctx.server, second),
        }).toStrictEqual({
          therapist: { status: 403, body: FORBIDDEN_BODY, noStore: true },
          "therapist, bad period": { status: 403, body: FORBIDDEN_BODY, noStore: true },
          "owner, bad period": REFUSED,
          "signed out": { status: 401, body: SIGNED_OUT_BODY, noStore: true },
          "signed out, bad period": { status: 401, body: SIGNED_OUT_BODY, noStore: true },
          "second clinic": { status: 200, period: P },
        });
      }),
    TIMEOUT,
  );

  it(
    "T5: a plan changed by SQL takes effect on the very next request",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const cookie = await clinicAndOwner(ctx, "t5");
        const clinic = await clinicPlan(ctx.db);
        const individual = await individualPlan(ctx.db);
        const status = async () => (await call(ctx.server, GOOD, cookie)).status;

        const seen: number[] = [];
        for (const plan of [clinic, individual, clinic]) {
          await subscribe(ctx.db, "t5", "active", plan);
          seen.push(await status());
        }
        expect(seen).toEqual([200, 403, 200]);
      }),
    TIMEOUT,
  );

  it(
    "T6: GET /impact renders the loading screen for an included owner and the not-in-plan card otherwise, and redirects a therapist and a signed-out visitor",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const owner = await clinicAndOwner(ctx, "t6");
        const therapist = (await signIn(ctx.server.base, ctx.db, { clinicId: "t6", role: "therapist" })).cookie;
        const refused = await clinicAndOwner(ctx, "t6b");
        await subscribe(ctx.db, "t6b", "active", await individualPlan(ctx.db));

        /** The rendered markup, without the scripts that carry the page's data. */
        const markup = (html: string) => html.replace(/<script\b[\s\S]*?<\/script>/g, "");
        const title = new RegExp(`>\\s*${NOT_IN_PLAN_TITLE}\\s*<`);
        const redirected = async (cookie?: string) => {
          const a = await call(ctx.server, "/impact", cookie);
          return { status: a.status, to: a.location === null ? null : new URL(a.location, ctx.server.base).pathname };
        };

        const own = await call(ctx.server, "/impact", owner);
        const out = await call(ctx.server, "/impact", refused);
        expect({
          owner: {
            status: own.status,
            loading: markup(own.text).includes('data-impact-state="loading"'),
            "not-in-plan title": title.test(markup(own.text)),
          },
          "not-in-plan owner": {
            status: out.status,
            "not-in-plan title": title.test(markup(out.text)),
            cards: markup(out.text).includes("data-impact="),
          },
          therapist: await redirected(therapist),
          "signed out": await redirected(),
        }).toStrictEqual({
          owner: { status: 200, loading: true, "not-in-plan title": false },
          "not-in-plan owner": { status: 200, "not-in-plan title": true, cards: false },
          therapist: { status: 307, to: "/dashboard" },
          "signed out": { status: 307, to: "/signin" },
        });
      }),
    TIMEOUT,
  );
});
