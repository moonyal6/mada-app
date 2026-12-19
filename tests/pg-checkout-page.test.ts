import { rmSync } from "node:fs";
import pg from "pg";
import { describe, expect, it } from "vitest";
import {
  SERVER_START_MS,
  createTestDb,
  makeDataDir,
  migrate,
  request,
  signIn,
  startServer,
  withCleanup,
  type Server,
  type TestDb,
} from "./pg/harness.mjs";

// T25 of #138 (Start a paid plan), the owner's page as HTML, through `next
// start` on a fresh database, written before the implementation, in a
// separate session, from the approved spec (v3). PR 138c-0 ships it with no
// app code. 138a (migration 0023) and 138b (the routes) are already on main,
// so the whole API path works; what is missing is the form, `cardText`, the
// outcome line and the simulator buttons on /subscription.
//
// Red on main, and why:
//  - T25 form: the trialing, comped and read_only owners' page has no
//    CHECKOUT_TITLE, no `data-plan` and no PAY_BUTTON, and still shows
//    CONTACT.
//  - T25 card line: after a paid checkout, `data-billing="card"` still says
//    NO_CARD, not `فيزا تنتهي بـ ١١١١، صالحة حتى ١٢/<year+3>`.
//  - T25 outcome: no `data-billing="checkout-outcome"` element exists.
//  - T25 simulator: no `data-simulate` buttons exist.
//  Green on main, as controls: active, past_due and cancelled owners see
//  CONTACT and no form; a trialing owner with no provider sees CONTACT and no
//  form; `checkout=x` shows no outcome.
//
// Servers: one with the fake provider (`MADA_PAYMENTS: "fake"`, with
// `RAILWAY_ENVIRONMENT_NAME: ""` so the https rule doesn't apply), one with
// `MADA_PAYMENTS: ""`. Each test has its own database. Accounts are signed in
// with the harness's `signIn`. Plans are seeded as admin: individual v1 (1 to
// 1 seats), clinic v1 retired and clinic v2 active (2 to 10 seats),
// enterprise v1 (not public). Status edits are the founder's hand edit, as
// admin, with cause `founder` and a reason. The Arabic strings are copied
// from the spec's table. Nothing is imported from the app.

const TIMEOUT = SERVER_START_MS + 120_000;

const REASON = "اختبار";
const START = "2026-01-01T00:00:00Z";
const E1 = "2027-01-17T21:00:00Z";
const CREATED_AT = "2026-12-01T09:00:00.000Z";

const CONTACT = "لتغيير الخطة أو عدد المقاعد أو للدفع تواصل مع فريق مدى.";
const NO_CARD = "لا توجد بطاقة محفوظة.";
const CHECKOUT_TITLE = "اختر خطتك";
const PAY_BUTTON = "ادفع وابدأ الاشتراك";
const SIMULATOR_TITLE = "محاكاة صفحة الدفع (بيئة الاختبار)";
const SIMULATE_SUCCEED = "دفع ناجح";
const SIMULATE_DECLINE = "رفض البطاقة";
const OUTCOME = {
  paid: "تم الدفع وأصبح الاشتراك نشطاً.",
  declined: "لم يكتمل الدفع: رُفضت البطاقة. لم يتغير شيء في اشتراكك، ويمكنك المحاولة مرة أخرى.",
  pending: "لم يكتمل الدفع بعد.",
  not_applied: "استلمنا الدفع لكن تعذّر تفعيل الاشتراك تلقائياً. سيتواصل معك فريق مدى.",
  unknown: "لم نجد عملية الدفع هذه.",
} as const;

const ARABIC_DIGITS = "٠١٢٣٤٥٦٧٨٩";
const toAr = (n: number | string) => String(n).replace(/\d/g, (d) => ARABIC_DIGITS[Number(d)]);
function halalasText(h: number): string {
  return `${toAr(Math.trunc(h / 100))}.${toAr(String(h % 100).padStart(2, "0"))} ر.س`;
}

/** The plans' names (unique to this file) and prices. */
const PLANS = {
  individual: { nameAr: "خطة فردية ١٣٨", price: 9000 },
  clinicOld: { nameAr: "خطة عيادة قديمة ١٣٨", price: 7000 },
  clinic: { nameAr: "خطة عيادة ١٣٨", price: 15000 },
  enterprise: { nameAr: "خطة مؤسسات ١٣٨", price: 20000 },
};
const optionText = (p: { nameAr: string; price: number }) => `${p.nameAr}، ${halalasText(p.price)} للمقعد شهرياً`;

type Status = "trialing" | "comped" | "active" | "past_due" | "read_only" | "cancelled";
type Ctx = { db: TestDb; server: Server };

/* ─── Database ─────────────────────────────────────────────────────────── */

async function adminTx<T>(db: TestDb, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/** The founder's hand edit, as admin, in one transaction, with a reason. */
async function founder(db: TestDb, clinicId: string, set: string) {
  await adminTx(db, async (client) => {
    await client.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
    await client.query(`UPDATE subscriptions SET reason = $1, ${set} WHERE clinic_id = $2`, [REASON, clinicId]);
  });
}

/** A full subscription state with every column spelled out. Paid statuses sit on the active clinic v2 (a subscription can't name a retired version). */
function stateOf(status: Status): string {
  const plan = status === "active" || status === "past_due" || status === "cancelled";
  // #141 (PR 141c-0): `active` alone carries a price override of 14000, so under D1 the
  // active owner keeps the contact line and no change form whatever the real date. Every
  // other status keeps NULL, and every expectation below is unchanged.
  const override = status === "active" ? "14000" : "NULL";
  return (
    `status = '${status}', plan_code = ${plan ? "'clinic'" : "NULL"}, plan_version = ${plan ? "2" : "NULL"}, ` +
    `price_per_seat_override_halalas = ${override}, seats = 3, current_period_start = '${START}', current_period_end = '${E1}'`
  );
}

async function seedPlans(db: TestDb) {
  const dashboard = ["impact_dashboard"];
  // code, version, name, price, min, max, allowance, features, active, public
  const rows: [string, number, string, number, number, number, number | null, string[], boolean, boolean][] = [
    ["individual", 1, PLANS.individual.nameAr, PLANS.individual.price, 1, 1, 50, [], true, true],
    ["clinic", 1, PLANS.clinicOld.nameAr, PLANS.clinicOld.price, 2, 10, null, dashboard, false, true],
    ["clinic", 2, PLANS.clinic.nameAr, PLANS.clinic.price, 2, 10, null, dashboard, true, true],
    ["enterprise", 1, PLANS.enterprise.nameAr, PLANS.enterprise.price, 2, 10, null, dashboard, true, false],
  ];
  for (const [code, version, name, price, min, max, allowance, features, active, isPublic] of rows) {
    await db.query(
      `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats,
                         report_allowance_per_seat, features, active, public, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[], $10, $11, $12)`,
      [code, version, name, `${code} ${version}`, price, min, max, allowance, features, active, isPublic, CREATED_AT],
    );
  }
}

async function addClinic(db: TestDb, id: string) {
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [id, `عيادة ${id}`, CREATED_AT]);
}

/* ─── Servers ──────────────────────────────────────────────────────────── */

/** A fresh database with the plans, and one server on it with the given MADA_PAYMENTS. */
function withServer(payments: "fake" | "", fn: (ctx: Ctx) => Promise<void>): Promise<void> {
  return withCleanup(async (defer) => {
    const db = await createTestDb();
    defer(db.drop);
    const dataDir = makeDataDir();
    defer(() => rmSync(dataDir, { recursive: true, force: true }));
    const env: Record<string, string> = { DATABASE_URL: db.url, MADA_PAYMENTS: payments };
    if (payments === "fake") env.RAILWAY_ENVIRONMENT_NAME = "";
    const server = await startServer({ dataDir, env });
    defer(server.stop);
    await migrate(server.base);
    await seedPlans(db);
    await fn({ db, server });
  });
}

/* ─── HTTP and HTML ────────────────────────────────────────────────────── */

type Answer = { status: number; html: string; location: string | null };

/** One GET, never following a redirect. React's text separators (`<!-- -->`) are removed from the HTML. */
async function get(server: Server, urlPath: string, cookie: string | null): Promise<Answer> {
  const headers: Record<string, string> = {};
  if (cookie !== null) headers.cookie = cookie;
  const res = await fetch(server.base + urlPath, { headers, redirect: "manual", signal: AbortSignal.timeout(20_000) });
  const html = (await res.text()).replace(/<!--[\s\S]*?-->/g, "");
  return { status: res.status, html, location: res.headers.get("location") };
}

/** The visible text of the first element carrying `attr="value"`, tags removed and trimmed, or null. */
function textOfMarker(html: string, attr: string, value: string): string | null {
  const m = new RegExp(`<([a-z0-9]+)\\b[^>]*\\b${attr}="${value}"[^>]*>([\\s\\S]*?)</\\1>`).exec(html);
  return m === null ? null : m[2].replace(/<[^>]*>/g, "").trim();
}

const countOf = (html: string, attr: string, value?: string) =>
  (html.match(new RegExp(`\\b${attr}${value === undefined ? "=" : `="${value}"`}`, "g")) ?? []).length;

/** What the checkout form is made of in a page. */
function formOf(html: string) {
  return {
    title: html.includes(CHECKOUT_TITLE),
    payButton: html.includes(PAY_BUTTON),
    plans: [...html.matchAll(/\bdata-plan="([^"]*)"/g)].map((m) => m[1]).sort(),
    contact: html.includes(CONTACT),
  };
}

/** Starts a checkout through the API as an owner and returns the payment id. */
async function startCheckout(server: Server, cookie: string, planCode: string, seats: number): Promise<string> {
  const res = await request(server.base, "POST", "/api/subscription/checkout", { body: { planCode, seats }, cookie });
  expect(res.status, `starting a checkout: ${JSON.stringify(res.body)}`).toBe(200);
  const id = new URL(res.body.redirectUrl).searchParams.get("id");
  expect(id, "the redirect carries the payment id").not.toBeNull();
  return id as string;
}

async function simulate(server: Server, cookie: string, paymentId: string, outcome: "succeed" | "decline") {
  const res = await request(server.base, "POST", "/api/payments/simulate", { body: { action: "complete", paymentId, outcome }, cookie });
  expect(res.status, `completing the payment: ${JSON.stringify(res.body)}`).toBe(200);
}

describe("the owner's checkout page as HTML, through next start (#138)", () => {
  it(
    "T25: with the fake provider, trialing, comped and read_only owners see the title, one option for each active public plan and the pay button, with no contact line; active, past_due and cancelled owners see the contact line and no form",
    () =>
      withServer("fake", async ({ db, server }) => {
        const statuses: Status[] = ["trialing", "comped", "read_only", "active", "past_due", "cancelled"];
        const cookies: Record<string, string> = {};
        for (const [i, status] of statuses.entries()) {
          const clinic = i === 0 ? "c1" : `cx${i}`;
          if (i > 0) await addClinic(db, clinic);
          // A clinic starts trialing; the founder moves it.
          if (status !== "trialing") await founder(db, clinic, stateOf(status));
          cookies[status] = (await signIn(server.base, db, { clinicId: clinic, role: "owner" })).cookie;
        }

        const seen: Record<string, unknown> = {};
        const want: Record<string, unknown> = {};
        for (const status of statuses) {
          const a = await get(server, "/subscription", cookies[status]);
          const open = status === "trialing" || status === "comped" || status === "read_only";
          seen[status] = { status: a.status, ...formOf(a.html) };
          want[status] = open
            ? { status: 200, title: true, payButton: true, plans: ["clinic", "individual"], contact: false }
            : { status: 200, title: false, payButton: false, plans: [], contact: true };
          if (open) {
            // One option for each active public plan, with its text, and none for the retired, private or enterprise ones.
            seen[`${status}: options`] = {
              individual: a.html.includes(optionText(PLANS.individual)),
              clinic: a.html.includes(optionText(PLANS.clinic)),
              "retired clinic v1": a.html.includes(PLANS.clinicOld.nameAr) || a.html.includes(halalasText(PLANS.clinicOld.price)),
              enterprise: a.html.includes(PLANS.enterprise.nameAr),
            };
            want[`${status}: options`] = { individual: true, clinic: true, "retired clinic v1": false, enterprise: false };
          }
        }
        expect(seen).toEqual(want);
      }),
    TIMEOUT,
  );

  it(
    "T25: with no provider, a trialing owner sees the contact line and no form",
    () =>
      withServer("", async ({ db, server }) => {
        const o1 = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
        const a = await get(server, "/subscription", o1.cookie);
        expect({ status: a.status, ...formOf(a.html) }).toEqual({ status: 200, title: false, payButton: false, plans: [], contact: true });
      }),
    TIMEOUT,
  );

  it(
    "T25: after a paid checkout the card line is exactly the visa card of the fake, ending 1111, valid to 12 of this year plus three; before it, the no-card line",
    () =>
      withServer("fake", async ({ db, server }) => {
        const o1 = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
        const before = await get(server, "/subscription", o1.cookie);
        expect(textOfMarker(before.html, "data-billing", "card"), "before paying").toBe(NO_CARD);

        const id = await startCheckout(server, o1.cookie, "clinic", 3);
        await simulate(server, o1.cookie, id, "succeed");
        const ret = await get(server, `/api/subscription/checkout/return?id=${encodeURIComponent(id)}`, null);
        expect(ret.location, "the return redirect").toContain("checkout=paid");

        const year = new Date().getUTCFullYear() + 3;
        const after = await get(server, "/subscription", o1.cookie);
        expect(textOfMarker(after.html, "data-billing", "card"), "after paying").toBe(`فيزا تنتهي بـ ١١١١، صالحة حتى ١٢/${toAr(year)}`);
      }),
    TIMEOUT,
  );

  it(
    "T25: each checkout= value shows its own outcome text and no other; an unknown value shows none",
    () =>
      withServer("fake", async ({ db, server }) => {
        const o1 = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
        const seen: Record<string, unknown> = {};
        const want: Record<string, unknown> = {};
        for (const key of Object.keys(OUTCOME) as (keyof typeof OUTCOME)[]) {
          const a = await get(server, `/subscription?checkout=${key}`, o1.cookie);
          seen[key] = { status: a.status, text: textOfMarker(a.html, "data-billing", "checkout-outcome") };
          want[key] = { status: 200, text: OUTCOME[key] };
        }
        for (const bad of ["x", "PAID", "", "paid%20"]) {
          const a = await get(server, `/subscription?checkout=${bad}`, o1.cookie);
          seen[`checkout=${bad}`] = { status: a.status, markers: countOf(a.html, "data-billing", "checkout-outcome") };
          want[`checkout=${bad}`] = { status: 200, markers: 0 };
        }
        const none = await get(server, "/subscription", o1.cookie);
        seen["no checkout param"] = { status: none.status, markers: countOf(none.html, "data-billing", "checkout-outcome") };
        want["no checkout param"] = { status: 200, markers: 0 };
        expect(seen).toEqual(want);
      }),
    TIMEOUT,
  );

  it(
    "T25: the simulator buttons appear only for checkout=pending with a payment, and only while the fake runs",
    () =>
      withServer("fake", async ({ db, server }) => {
        const o1 = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
        const id = await startCheckout(server, o1.cookie, "clinic", 3);
        const buttons = (html: string) => ({
          title: html.includes(SIMULATOR_TITLE),
          succeed: textOfMarker(html, "data-simulate", "succeed"),
          decline: textOfMarker(html, "data-simulate", "decline"),
        });
        const withId = `payment=${encodeURIComponent(id)}`;
        const seen: Record<string, unknown> = {};
        for (const [name, urlPath] of [
          ["pending with a payment", `/subscription?checkout=pending&${withId}`],
          ["pending without a payment", "/subscription?checkout=pending"],
          ["paid with a payment", `/subscription?checkout=paid&${withId}`],
          ["declined with a payment", `/subscription?checkout=declined&${withId}`],
          ["a payment alone", `/subscription?${withId}`],
        ] as const) {
          seen[name] = buttons((await get(server, urlPath, o1.cookie)).html);
        }
        const none = { title: false, succeed: null, decline: null };
        expect(seen).toEqual({
          "pending with a payment": { title: true, succeed: SIMULATE_SUCCEED, decline: SIMULATE_DECLINE },
          "pending without a payment": none,
          "paid with a payment": none,
          "declined with a payment": none,
          "a payment alone": none,
        });
      }),
    TIMEOUT,
  );

  it(
    "T25: with no provider, checkout=pending with a payment shows the outcome line and no simulator buttons",
    () =>
      withServer("", async ({ db, server }) => {
        const o1 = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
        const a = await get(server, "/subscription?checkout=pending&payment=pay_fake_abcdefgh_1", o1.cookie);
        expect({
          status: a.status,
          outcome: textOfMarker(a.html, "data-billing", "checkout-outcome"),
          title: a.html.includes(SIMULATOR_TITLE),
          buttons: countOf(a.html, "data-simulate"),
        }).toEqual({ status: 200, outcome: OUTCOME.pending, title: false, buttons: 0 });
      }),
    TIMEOUT,
  );
});
