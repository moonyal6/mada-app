import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, migrate, request, signIn, withServerOnFreshDb, type Server, type TestDb } from "./pg/harness.mjs";

// T12–T15 of #137 (the owner's billing page), in a real browser against `next
// start` on a fresh database, written before the implementation, in a
// separate session, from the approved spec (v2). PR 137-0 ships them with no
// app code, so every one is red on main by design, until 137a merges.
//
// What each does on main, where there is no /subscription page, no nav item
// and no banner link (the page answers 404 and has none of the markers):
//  - T12: `[data-billing="no-invoices"]` is missing: its text is null, not
//    `لا توجد فواتير بعد.`.
//  - T13: R1's `[data-billing="plan"]` and the six after it are missing.
//  - T14: the read-only banner's owner line is OWNER alone with no link, and
//    the owner's nav has no `a.nav-item[href="/subscription"]`.
//  - T15: the first viewport's `[data-billing]` boxes are missing, and the
//    page isn't `.view`-wide RTL Arabic content but the 404 page.
//
// The test starts one server on a fresh database (the harness's
// `withServerOnFreshDb`). Accounts are signed in with SQL (`signIn`), their
// tokens handed to the browser as the mada_session cookie. Every change to the
// subscription is the founder's hand edit, as admin, in one transaction, with
// a reason; every edit that sets a period end also sets
// `current_period_start` to 2026-01-01T00:00:00Z in the same statement, so
// `subscriptions_period_check` holds at any date. The seats are set before any
// account is signed in (0013 counts memberships).
//
// The expected dates are computed by this file's own Riyadh formatter (fixed
// +3 h, the spec's month list), never by the app's. The Arabic strings are
// copied from D5 and D6 as literal characters. The browser (pg-signed-out-
// client's D10): playwright's bundled Chromium headless shell, else the
// installed Google Chrome, else the test fails with both errors and the fix.
// It is never skipped.

const TIMEOUT = SERVER_START_MS + 180_000;

const REASON = "اختبار";
const START = "2026-01-01T00:00:00Z";
const E1 = "2027-01-17T21:00:00Z"; // ١٨ يناير ٢٠٢٧; + 14 d = ١ فبراير ٢٠٢٧
const E2 = "2027-02-14T21:00:00Z"; // ١٥ فبراير ٢٠٢٧
const E3 = "2027-03-01T09:00:00Z"; // ١ مارس ٢٠٢٧
const E4 = "2027-01-17T20:59:59Z"; // ١٧ يناير ٢٠٢٧

const PLAN_NAME = "خطة اختبار ١٣٧";
const CREATED_AT = "2026-12-01T09:00:00.000Z";
const VOID_REASON = "سبب داخلي ١٣٧";

const NO_PLAN = "بدون خطة مدفوعة";
const NO_CHARGE = "لا توجد دفعة مجدولة.";
const NO_CARD = "لا توجد بطاقة محفوظة.";
const NO_INVOICES = "لا توجد فواتير بعد.";
const CONTACT = "لتغيير الخطة أو عدد المقاعد أو للدفع تواصل مع فريق مدى.";
const SUBSCRIPTION_LINK = "عرض الاشتراك والفواتير";
const OWNER = "لإعادة تفعيل الاشتراك تواصل مع فريق مدى.";
const TRIAL_OWNER = "للاشتراك في خطة مدفوعة تواصل مع فريق مدى.";
const DASH = "—";

const ARABIC_DIGITS = "٠١٢٣٤٥٦٧٨٩";
const toAr = (n: number | string) => String(n).replace(/\d/g, (d) => ARABIC_DIGITS[Number(d)]);
const MONTHS = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"];
/** The Riyadh calendar date of an instant (epoch ms): +3 h, no Intl. */
function riyadhDate(ms: number): string {
  const t = new Date(ms + 3 * 3_600_000);
  return `${toAr(t.getUTCDate())} ${MONTHS[t.getUTCMonth()]} ${toAr(t.getUTCFullYear())}`;
}
function halalasText(h: number): string {
  return `${toAr(Math.trunc(h / 100))}.${toAr(String(h % 100).padStart(2, "0"))} ر.س`;
}

/** The six status labels and the invoice labels, D6. */
const STATUS = {
  trialing: "فترة تجريبية",
  comped: "مجاني",
  active: "نشط",
  past_due: "متأخر السداد",
  read_only: "قراءة فقط",
  cancelled: "ملغى",
} as const;
const INVOICE_STATUS = { open: "غير مدفوعة", paid: "مدفوعة", void: "ملغاة" } as const;

const READ_ONLY_MEANING =
  "العيادة في وضع القراءة فقط. كل البيانات متاحة للاطلاع والتصدير، لكن لا يمكن إضافة مرضى أو جلسات أو معالجين جدد ولا استخدام الذكاء الاصطناعي.";

type Ctx = { db: TestDb; server: Server; defer: (cleanup: () => unknown) => void };
type LineSpec = { kind: "seats" | "proration"; description: string; quantity: number; unit: number; amount: number };

const C1_LINES: LineSpec[] = [
  { kind: "seats", description: "مقاعد العيادة", quantity: 4, unit: 15000, amount: 60000 },
  { kind: "proration", description: "تعديل المقاعد", quantity: 1, unit: 1234, amount: 1234 },
];

/** Launches Chromium per D10. */
async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #137 test.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

/** A browser page with the session token as the mada_session cookie, at `width` x `height`. The browser is closed in a deferred cleanup. */
async function openPage(
  { server, defer }: Ctx,
  token: string,
  opts: { browser?: Browser; width?: number; height?: number } = {},
): Promise<{ page: Page; browser: Browser; ctx: BrowserContext }> {
  const b = opts.browser ?? (await launchBrowser());
  if (opts.browser === undefined) defer(() => b.close());
  const ctx = await b.newContext({ viewport: { width: opts.width ?? 1280, height: opts.height ?? 900 }, acceptDownloads: true });
  await ctx.addCookies([{ name: "mada_session", value: token, url: server.base }]);
  return { page: await ctx.newPage(), browser: b, ctx };
}

const where = (...pages: Page[]) => pages.map((p) => `current URL ${p.url()}`).join("; ");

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

/** The founder's hand edit, as admin, in one transaction, with a reason: `set` is the SET list after the reason. */
async function founder(db: TestDb, clinicId: string, set: string) {
  await adminTx(db, async (client) => {
    await client.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
    await client.query(`UPDATE subscriptions SET reason = $1, ${set} WHERE clinic_id = $2`, [REASON, clinicId]);
  });
}

/** A full subscription state for c1, every column spelled out; the fixed start goes with the end. */
function state(status: keyof typeof STATUS, o: { plan: boolean; override?: number; seats: number; end: string | null }): string {
  return (
    `status = '${status}', plan_code = ${o.plan ? "'clinic'" : "NULL"}, plan_version = ${o.plan ? "1" : "NULL"}, ` +
    `price_per_seat_override_halalas = ${o.override ?? "NULL"}, seats = ${o.seats}, ` +
    `current_period_start = '${START}', current_period_end = ${o.end === null ? "NULL" : `'${o.end}'`}`
  );
}

async function insertPlan(db: TestDb) {
  await db.query(
    `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats,
                       report_allowance_per_seat, features, active, public, created_at)
     VALUES ('clinic', 1, $1, 'Clinic', 15000, 2, 50, NULL, ARRAY['impact_dashboard']::text[], true, true, $2)`,
    [PLAN_NAME, CREATED_AT],
  );
}

async function issueInvoice(db: TestDb, clinic: string, lines: LineSpec[]): Promise<number> {
  const subtotal = lines.reduce((s, l) => s + l.amount, 0);
  return adminTx(db, async (client) => {
    const n = Number(
      (
        await client.query(
          `INSERT INTO subscription_invoices(clinic_id, period_start, period_end, subtotal_halalas, vat_rate_basis_points, vat_halalas, total_halalas, status)
           VALUES ($1, '2027-01-17T21:00:00Z', '2027-02-14T21:00:00Z', $2, 0, 0, $2, 'open') RETURNING number`,
          [clinic, subtotal],
        )
      ).rows[0].number,
    );
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      await client.query(
        `INSERT INTO subscription_invoice_lines(invoice_number, clinic_id, line_no, kind, description, quantity, unit_price_halalas, amount_halalas)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [n, clinic, i + 1, l.kind, l.description, l.quantity, l.unit, l.amount],
      );
    }
    return n;
  });
}

async function payInvoice(db: TestDb, clinic: string, n: number, amount: number) {
  await db.query(
    `INSERT INTO subscription_invoice_attempts(invoice_number, clinic_id, method, reference, amount_halalas, status, failure_code, started_at, finished_at)
     VALUES ($1, $2, 'card', 'pay_137', $3, 'succeeded', NULL, now(), now())`,
    [n, clinic, amount],
  );
  await db.query(`UPDATE subscription_invoices SET status = 'paid', paid_at = now() WHERE number = $1`, [n]);
}

async function voidInvoice(db: TestDb, n: number) {
  await db.query(`UPDATE subscription_invoices SET status = 'void', voided_at = now(), void_reason = $2 WHERE number = $1`, [n, VOID_REASON]);
}

/** Issues I1 (open), I2 (paid) and I3 (void, with an internal reason) for c1. */
async function issueThree(db: TestDb) {
  const i1 = await issueInvoice(db, "c1", C1_LINES);
  const i2 = await issueInvoice(db, "c1", C1_LINES);
  const i3 = await issueInvoice(db, "c1", C1_LINES);
  await payInvoice(db, "c1", i2, 61234);
  await voidInvoice(db, i3);
  return { i1, i2, i3 };
}

async function instantsOf(db: TestDb, n: number) {
  const r = (
    await db.query(
      `SELECT floor(extract(epoch FROM issued_at) * 1000)::float8 AS issued,
              floor(extract(epoch FROM period_start) * 1000)::float8 AS ps,
              floor(extract(epoch FROM period_end) * 1000)::float8 AS pe
       FROM subscription_invoices WHERE number = $1`,
      [n],
    )
  )[0];
  return { issued: r.issued as number, ps: r.ps as number, pe: r.pe as number };
}

/* ─── Reading the page ─────────────────────────────────────────────────── */

/** The exact textContent of the first element matching `selector`, or null when there is none (no waiting). */
async function textOf(page: Page, selector: string): Promise<string | null> {
  const loc = page.locator(selector);
  return (await loc.count()) > 0 ? await loc.first().textContent() : null;
}

const BILLING_KEYS = ["plan", "seat-price", "status", "meaning", "seats-paid", "seats-used", "next-charge"] as const;

/** The seven `[data-billing]` values of the page, by key. */
async function billingOf(page: Page): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const k of BILLING_KEYS) out[k] = await textOf(page, `[data-billing="${k}"]`);
  return out;
}

/** The path of an element's href, or null when there is no such element. */
async function hrefPath(page: Page, selector: string): Promise<string | null> {
  const loc = page.locator(selector);
  if ((await loc.count()) === 0) return null;
  const href = await loc.first().getAttribute("href");
  return href === null ? null : new URL(href, page.url()).pathname;
}

describe("the owner's subscription page in the browser (#137)", () => {
  it(
    "T12: a clinic with no invoices shows the no-invoices line, no invoice rows, the no-card line and the contact line",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const { db, server } = ctx;
        await migrate(server.base);
        const o1 = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
        const { page } = await openPage(ctx, o1.token);

        await page.goto(`${server.base}/subscription`);
        const seen = {
          "no-invoices": await textOf(page, '[data-billing="no-invoices"]'),
          "invoice rows": await page.locator("[data-billing-invoice]").count(),
          card: await textOf(page, '[data-billing="card"]'),
          contact: await textOf(page, '[data-billing="contact"]'),
        };
        expect(seen, where(page)).toEqual({ "no-invoices": NO_INVOICES, "invoice rows": 0, card: NO_CARD, contact: CONTACT });
      }),
    TIMEOUT,
  );

  it(
    "T13: every status shows its exact plan, seat price, label, meaning, seats paid, seats used (a deactivated therapist is not counted) and next charge, and the invoice rows come newest first with exact fields and download links, without the void reason",
    () =>
      withServerOnFreshDb(async (ctx) => {
        // Done-when 1.
        const { db, server } = ctx;
        await migrate(server.base);
        await insertPlan(db);
        // The seats first: 0013 counts memberships.
        await founder(db, "c1", state("trialing", { plan: false, seats: 3, end: E1 }));
        const o1 = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
        await signIn(server.base, db, { clinicId: "c1", role: "therapist" });
        const t2 = await signIn(server.base, db, { clinicId: "c1", role: "therapist" });
        const deactivated = await request(server.base, "POST", `/api/staff/${t2.staffId}/deactivate`, { cookie: o1.cookie });
        expect(deactivated.status, `deactivating t2: ${JSON.stringify(deactivated.body)}`).toBe(200);
        const { page } = await openPage(ctx, o1.token);

        type Row = { name: string; set: string; plan: string; price: string; status: keyof typeof STATUS; meaning: string; seats: number; charge: string };
        const rows: Row[] = [
          {
            name: "R1",
            set: state("trialing", { plan: false, seats: 3, end: E1 }),
            plan: NO_PLAN,
            price: DASH,
            status: "trialing",
            meaning: "الفترة التجريبية مجانية. ابتداءً من ١٨ يناير ٢٠٢٧ تصبح العيادة في وضع القراءة فقط إلى أن تشترك في خطة مدفوعة.",
            seats: 3,
            charge: NO_CHARGE,
          },
          {
            name: "R2",
            set: state("comped", { plan: false, seats: 5, end: null }),
            plan: NO_PLAN,
            price: DASH,
            status: "comped",
            meaning: "اشتراك العيادة مقدم من فريق مدى دون رسوم.",
            seats: 5,
            charge: NO_CHARGE,
          },
          {
            name: "R3",
            set: state("comped", { plan: false, seats: 5, end: E3 }),
            plan: NO_PLAN,
            price: DASH,
            status: "comped",
            meaning: "اشتراك العيادة مقدم من فريق مدى دون رسوم. ابتداءً من ١ مارس ٢٠٢٧ تصبح العيادة في وضع القراءة فقط.",
            seats: 5,
            charge: NO_CHARGE,
          },
          {
            name: "R4",
            set: state("active", { plan: true, seats: 4, end: E2 }),
            plan: PLAN_NAME,
            price: "١٥٠.٠٠ ر.س",
            status: "active",
            meaning: "الاشتراك نشط وكل مزايا الخطة متاحة.",
            seats: 4,
            charge: "٦٠٠.٠٠ ر.س في ١٥ فبراير ٢٠٢٧",
          },
          {
            name: "R5",
            set: state("active", { plan: true, override: 12345, seats: 3, end: E2 }),
            plan: PLAN_NAME,
            price: "١٢٣.٤٥ ر.س",
            status: "active",
            meaning: "الاشتراك نشط وكل مزايا الخطة متاحة.",
            seats: 3,
            charge: "٣٧٠.٣٥ ر.س في ١٥ فبراير ٢٠٢٧",
          },
          {
            name: "R6",
            set: state("past_due", { plan: true, seats: 4, end: E1 }),
            plan: PLAN_NAME,
            price: "١٥٠.٠٠ ر.س",
            status: "past_due",
            meaning: "لم يكتمل دفع الاشتراك. تعمل العيادة كالمعتاد، وابتداءً من ١ فبراير ٢٠٢٧ تصبح في وضع القراءة فقط إن لم يدفع المبلغ المستحق.",
            seats: 4,
            charge: "٦٠٠.٠٠ ر.س مستحقة منذ ١٨ يناير ٢٠٢٧",
          },
          {
            name: "R7",
            set: state("read_only", { plan: true, seats: 4, end: E1 }),
            plan: PLAN_NAME,
            price: "١٥٠.٠٠ ر.س",
            status: "read_only",
            meaning: READ_ONLY_MEANING,
            seats: 4,
            charge: NO_CHARGE,
          },
          {
            name: "R8",
            set: state("cancelled", { plan: true, seats: 4, end: E3 }),
            plan: PLAN_NAME,
            price: "١٥٠.٠٠ ر.س",
            status: "cancelled",
            meaning: "الاشتراك ملغى. تعمل العيادة كالمعتاد، وابتداءً من ١ مارس ٢٠٢٧ تصبح في وضع القراءة فقط.",
            seats: 4,
            charge: NO_CHARGE,
          },
          {
            name: "R9",
            set: state("trialing", { plan: true, seats: 4, end: E4 }),
            plan: PLAN_NAME,
            price: "١٥٠.٠٠ ر.س",
            status: "trialing",
            meaning: "الفترة التجريبية مجانية. ابتداءً من ١٧ يناير ٢٠٢٧ تصبح العيادة في وضع القراءة فقط إلى أن تشترك في خطة مدفوعة.",
            seats: 4,
            charge: NO_CHARGE,
          },
        ];

        const seen: Record<string, unknown> = {};
        const want: Record<string, unknown> = {};
        for (const r of rows) {
          await founder(db, "c1", r.set);
          await page.goto(`${server.base}/subscription`);
          seen[r.name] = await billingOf(page);
          want[r.name] = {
            plan: r.plan,
            "seat-price": r.price,
            status: STATUS[r.status],
            meaning: r.meaning,
            "seats-paid": toAr(r.seats),
            "seats-used": "٢",
            "next-charge": r.charge,
          };
        }

        // The invoices: I1 open, I2 paid, I3 void with an internal reason.
        const { i1, i2, i3 } = await issueThree(db);
        await page.goto(`${server.base}/subscription`);
        seen["invoice order"] = await page.locator("[data-billing-invoice]").evaluateAll((els) => els.map((e) => e.getAttribute("data-billing-invoice")));
        want["invoice order"] = [i3, i2, i1].map(String);
        for (const [label, n, status] of [
          ["I3", i3, "void"],
          ["I2", i2, "paid"],
          ["I1", i1, "open"],
        ] as const) {
          const t = await instantsOf(db, n);
          const row = `[data-billing-invoice="${n}"]`;
          seen[`${label} fields`] = {
            number: await textOf(page, `${row} [data-field="number"]`),
            issued: await textOf(page, `${row} [data-field="issued"]`),
            period: await textOf(page, `${row} [data-field="period"]`),
            total: await textOf(page, `${row} [data-field="total"]`),
            status: await textOf(page, `${row} [data-field="status"]`),
            "download text": await textOf(page, `${row} a[data-download]`),
            "download href": await page.locator(`${row} a[data-download]`).count() > 0 ? await page.locator(`${row} a[data-download]`).first().getAttribute("href") : null,
          };
          want[`${label} fields`] = {
            number: `فاتورة رقم ${toAr(n)}`,
            issued: riyadhDate(t.issued),
            period: `من ${riyadhDate(t.ps)} إلى ${riyadhDate(t.pe)}`,
            total: halalasText(61234),
            status: INVOICE_STATUS[status],
            "download text": "تنزيل الفاتورة",
            "download href": `/api/subscription/invoices/${n}`,
          };
        }
        seen["the void reason is in the page"] = (await page.content()).includes(VOID_REASON);
        want["the void reason is in the page"] = false;
        // The no-invoices line goes away once there are invoices.
        seen["no-invoices line"] = await page.locator('[data-billing="no-invoices"]').count();
        want["no-invoices line"] = 0;

        expect(seen, where(page)).toEqual(want);
      }),
    TIMEOUT,
  );

  it(
    "T14: the read-only and trial banners link the owner (only) to /subscription, never to /billing, and the owner's nav has the subscription item",
    () =>
      withServerOnFreshDb(async (ctx) => {
        // Done-when "banner links".
        const { db, server } = ctx;
        await migrate(server.base);
        await insertPlan(db);
        await founder(db, "c1", state("read_only", { plan: true, seats: 4, end: E1 }));
        const o1 = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
        const t1 = await signIn(server.base, db, { clinicId: "c1", role: "therapist" });
        const owner = await openPage(ctx, o1.token);
        const therapist = await openPage(ctx, t1.token, { browser: owner.browser });

        const seen: Record<string, unknown> = {};
        const want: Record<string, unknown> = {};
        const note = (label: string, got: unknown, expected: unknown) => {
          seen[label] = got;
          want[label] = expected;
        };
        /** Every href path of every link in either banner. */
        const bannerHrefs = (page: Page) =>
          page
            .locator("[data-read-only-banner] a, [data-trial-banner] a")
            .evaluateAll((els) => els.map((e) => new URL((e as HTMLAnchorElement).href).pathname));

        // read_only.
        await owner.page.goto(`${server.base}/dashboard`);
        note("read_only: the owner line", await textOf(owner.page, "[data-read-only-owner]"), `${OWNER} ${SUBSCRIPTION_LINK}`);
        note("read_only: links in the banner", await owner.page.locator("[data-read-only-banner] a").count(), 1);
        note("read_only: the link's path", await hrefPath(owner.page, "[data-read-only-banner] a"), "/subscription");
        note("read_only: no banner link goes to /billing (owner)", (await bannerHrefs(owner.page)).includes("/billing"), false);
        const nav = owner.page.locator('a.nav-item[href="/subscription"]');
        note("owner nav: the subscription item", { count: await nav.count(), text: (await nav.count()) > 0 ? ((await nav.first().textContent()) ?? "").trim() : null }, {
          count: 1,
          text: "اشتراك العيادة",
        });
        await therapist.page.goto(`${server.base}/dashboard`);
        note("read_only: the therapist's banner has an owner line", await therapist.page.locator("[data-read-only-owner]").count(), 0);
        note("read_only: the therapist's banner has a link", await therapist.page.locator("[data-read-only-banner] a").count(), 0);
        note("read_only: no banner link goes to /billing (therapist)", (await bannerHrefs(therapist.page)).includes("/billing"), false);
        note("therapist nav: the subscription item", await therapist.page.locator('a.nav-item[href="/subscription"]').count(), 0);

        // Clicking the link lands on the page, which says read-only.
        await owner.page.goto(`${server.base}/dashboard`);
        const link = owner.page.locator("[data-read-only-banner] a");
        if ((await link.count()) > 0) {
          await Promise.all([owner.page.waitForURL(/\/subscription$/, { timeout: 15_000 }).catch(() => {}), link.first().click()]);
        }
        note("after the click: the path", new URL(owner.page.url()).pathname, "/subscription");
        note("after the click: the status", await textOf(owner.page, '[data-billing="status"]'), STATUS.read_only);

        // trialing.
        await founder(db, "c1", state("trialing", { plan: false, seats: 4, end: E1 }));
        await owner.page.goto(`${server.base}/dashboard`);
        note("trialing: the owner line", await textOf(owner.page, "[data-trial-owner]"), `${TRIAL_OWNER} ${SUBSCRIPTION_LINK}`);
        note("trialing: links in the banner", await owner.page.locator("[data-trial-banner] a").count(), 1);
        note("trialing: the link's path", await hrefPath(owner.page, "[data-trial-banner] a"), "/subscription");
        note("trialing: no banner link goes to /billing (owner)", (await bannerHrefs(owner.page)).includes("/billing"), false);
        await therapist.page.goto(`${server.base}/dashboard`);
        note("trialing: the therapist's banner has an owner line", await therapist.page.locator("[data-trial-owner]").count(), 0);
        note("trialing: the therapist's banner has a link", await therapist.page.locator("[data-trial-banner] a").count(), 0);
        note("trialing: no banner link goes to /billing (therapist)", (await bannerHrefs(therapist.page)).includes("/billing"), false);

        expect(seen, where(owner.page, therapist.page)).toEqual(want);
      }),
    TIMEOUT,
  );

  it(
    "T15: at 390, 320 and 1440 px the page has no sideways scroll, every value and download link lies inside the screen, the document is Arabic RTL with no Latin text, and the download saves mada-invoice-<n>.html",
    () =>
      withServerOnFreshDb(async (ctx) => {
        // Done-when 4.
        const { db, server } = ctx;
        await migrate(server.base);
        await insertPlan(db);
        await founder(db, "c1", state("active", { plan: true, seats: 4, end: E2 }));
        const o1 = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
        const { i2 } = await issueThree(db);

        type Measure = {
          scrollWidth: number;
          clientWidth: number;
          innerWidth: number;
          dir: string | null;
          lang: string | null;
          downloads: number;
          billing: number;
          fields: number;
          outside: string[];
          latin: string[] | null;
        };
        const measure = (page: Page): Promise<Measure> =>
          page.evaluate(() => {
            const w = window.innerWidth;
            const outside: string[] = [];
            const check = (sel: string) => {
              const els = [...document.querySelectorAll(sel)];
              for (const e of els) {
                const r = e.getBoundingClientRect();
                if (r.left < 0 || r.right > w) outside.push(`${sel} ${JSON.stringify((e.textContent ?? "").trim().slice(0, 40))} left ${r.left} right ${r.right}`);
              }
              return els.length;
            };
            const downloads = check("a[data-download]");
            const billing = check("[data-billing]");
            const fields = check("[data-billing-invoice] [data-field]");
            const view = document.querySelector(".view");
            return {
              scrollWidth: document.documentElement.scrollWidth,
              clientWidth: document.documentElement.clientWidth,
              innerWidth: w,
              dir: document.documentElement.getAttribute("dir"),
              lang: document.documentElement.getAttribute("lang"),
              downloads,
              billing,
              fields,
              outside,
              latin: view === null ? null : (view.textContent ?? "").match(/[A-Za-z]+/g) ?? [],
            };
          });

        const seen: Record<string, unknown> = {};
        const want: Record<string, unknown> = {};
        const first = await openPage(ctx, o1.token, { width: 1440, height: 900 });
        let opened: { page: Page; browser: Browser } = first;
        for (const [width, height] of [
          [1440, 900],
          [390, 844],
          [320, 640],
        ] as const) {
          // The viewport is set before navigating.
          if (width !== 1440) opened = await openPage(ctx, o1.token, { browser: first.browser, width, height });
          await opened.page.goto(`${server.base}/subscription`);
          const m = await measure(opened.page);
          seen[`${width}: no sideways scroll`] = m.scrollWidth <= m.clientWidth;
          want[`${width}: no sideways scroll`] = true;
          seen[`${width}: what was measured`] = { downloads: m.downloads, "billing values >= 9": m.billing >= 9, "invoice fields >= 15": m.fields >= 15 };
          want[`${width}: what was measured`] = { downloads: 3, "billing values >= 9": true, "invoice fields >= 15": true };
          seen[`${width}: boxes outside [0, innerWidth]`] = m.outside;
          want[`${width}: boxes outside [0, innerWidth]`] = [];
          seen[`${width}: html dir and lang`] = { dir: m.dir, lang: m.lang };
          want[`${width}: html dir and lang`] = { dir: "rtl", lang: "ar" };
          seen[`${width}: Latin text in .view`] = m.latin;
          want[`${width}: Latin text in .view`] = [];

          if (width === 390) {
            const link = opened.page.locator(`a[data-download][href="/api/subscription/invoices/${i2}"]`);
            const saveDir = mkdtempSync(path.join(tmpdir(), "mada-137-"));
            try {
              let name: string | null = null;
              if ((await link.count()) > 0) {
                const [d] = await Promise.all([opened.page.waitForEvent("download", { timeout: 15_000 }), link.first().click({ timeout: 10_000 })]);
                name = d.suggestedFilename();
                await d.saveAs(path.join(saveDir, name));
              }
              seen["390: the download's file name"] = name;
              want["390: the download's file name"] = `mada-invoice-${i2}.html`;
            } finally {
              rmSync(saveDir, { recursive: true, force: true });
            }
          }
        }

        expect(seen, where(opened.page)).toEqual(want);
      }),
    TIMEOUT,
  );
});
