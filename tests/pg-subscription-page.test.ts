import pg from "pg";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, UNKNOWN_SESSION_COOKIE, migrate, signIn, withServerOnFreshDb, type Server, type TestDb } from "./pg/harness.mjs";

// T6–T11 of #137 (the owner's billing page), through `next start` on a fresh
// database, written before the implementation, in a separate session, from the
// approved spec (v2). PR 137-0 ships them with no app code, so every one is
// red on main by design, until 137a merges.
//
// What each does on main, where there is no /subscription page and no
// GET /api/subscription/invoices/[number] route (both answer 404):
//  - T6: the owner's GET /subscription is 404, not 200.
//  - T7: the therapist's GET /subscription is 404, not 307 to /dashboard.
//  - T8: the signed-out GET /subscription is 404, not 307 to /signin.
//  - T9: o1's control GET of c1's invoice is 404, not 200 (the first
//    assertion; the other-clinic 404 is the same status on main, so the
//    control is what is red).
//  - T10: the first download is 404, not 200.
//  - T11: the owner's GET /subscription while active is 404, not 200.
//
// Each test starts one server on its own fresh database. Every account is
// signed in with the harness's `signIn` (SQL, through the real
// auth_session_create) and its cookie is sent as it is. Every later change to
// the subscription, the clinic or the invoices is as admin (the harness's
// owner URL), in one transaction; a subscription edit is the founder's hand
// edit (cause `founder`, with a reason). Every edit that sets a period end
// also sets `current_period_start` to 2026-01-01T00:00:00Z in the same
// statement, so `subscriptions_period_check` holds at any date.
//
// The seats are set before any account is signed in, because 0013 counts
// memberships. The expected dates are computed here, by a Riyadh formatter of
// this file (fixed +3 h, the spec's month list), not by lib/subscription.ts.
// The Arabic strings are copied from D5 and D6 as literal characters.
//
// The tests import no app code: everything goes through HTTP or SQL. The
// helpers are copied from the earlier Postgres tests; nothing is shared.

const TIMEOUT = SERVER_START_MS + 120_000;

const REASON = "اختبار";
const START = "2026-01-01T00:00:00Z";

/** The spec's fixed instants. */
const E2 = "2027-02-14T21:00:00Z"; // ١٥ فبراير ٢٠٢٧

const PLAN_NAME = "خطة اختبار ١٣٧";
const C2_NAME = "عيادة الاختبار الثانية";
const CREATED_AT = "2026-12-01T09:00:00.000Z";
const VOID_REASON = "سبب داخلي ١٣٧";

const ARABIC_DIGITS = "٠١٢٣٤٥٦٧٨٩";
const toAr = (n: number | string) => String(n).replace(/\d/g, (d) => ARABIC_DIGITS[Number(d)]);
const MONTHS = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"];
/** The Riyadh calendar date of an instant (epoch ms), the spec's way: +3 h, no Intl. */
function riyadhDate(ms: number): string {
  const t = new Date(ms + 3 * 3_600_000);
  return `${toAr(t.getUTCDate())} ${MONTHS[t.getUTCMonth()]} ${toAr(t.getUTCFullYear())}`;
}
/** Halalas as text, with integer arithmetic only. */
function halalasText(h: number): string {
  return `${toAr(Math.trunc(h / 100))}.${toAr(String(h % 100).padStart(2, "0"))} ر.س`;
}

const CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'";
const NOT_FOUND_BODY = '{"error":"not_found"}';
const FORBIDDEN_BODY = '{"error":"forbidden"}';
const SIGNED_OUT_BODY = '{"error":"signed_out"}';

/** c1's standard invoice: 4 seats of 150.00 and a proration of 12.34. Its total is unique to c1. */
const C1_LINES: LineSpec[] = [
  { kind: "seats", description: "مقاعد العيادة", quantity: 4, unit: 15000, amount: 60000 },
  { kind: "proration", description: "تعديل المقاعد", quantity: 1, unit: 1234, amount: 1234 },
];
const C1_TOTAL = 61234;
const C1_TOTAL_TEXT = "٦١٢.٣٤ ر.س";
/** c2's invoice: 2 seats of 150.00. */
const C2_LINES: LineSpec[] = [{ kind: "seats", description: "مقاعد العيادة الثانية", quantity: 2, unit: 15000, amount: 30000 }];
const C2_TOTAL_TEXT = "٣٠٠.٠٠ ر.س";

const UNUSED = 987654;

type LineSpec = { kind: "seats" | "proration"; description: string; quantity: number; unit: number; amount: number };
type Ctx = { db: TestDb; server: Server; defer: (cleanup: () => unknown) => void };

/* ─── Database ─────────────────────────────────────────────────────────── */

/** One admin transaction on its own connection. */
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
async function founder(db: TestDb, clinicId: string, set: string, params: unknown[] = []) {
  await adminTx(db, async (client) => {
    await client.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
    await client.query(`UPDATE subscriptions SET reason = $1, ${set} WHERE clinic_id = $2`, [REASON, clinicId, ...params]);
  });
}

/** c1 on plan P, active, 4 seats, ending at E2 (the fixed start goes in the same statement). */
const ACTIVE = `status = 'active', plan_code = 'clinic', plan_version = 1, seats = 4, price_per_seat_override_halalas = NULL,
                current_period_start = '${START}', current_period_end = '${E2}'`;

/** Plan P, inserted as admin. */
async function insertPlan(db: TestDb) {
  await db.query(
    `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats,
                       report_allowance_per_seat, features, active, public, created_at)
     VALUES ('clinic', 1, $1, 'Clinic', 15000, 2, 50, NULL, ARRAY['impact_dashboard']::text[], true, true, $2)`,
    [PLAN_NAME, CREATED_AT],
  );
}

/** Issues an invoice for `clinic` as admin in one READ COMMITTED transaction (the invoice, then its lines) and returns its number. */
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

/** Marks an invoice paid the way #136 allows: a succeeded card attempt first, then the status. */
async function payInvoice(db: TestDb, clinic: string, n: number, amount: number) {
  await db.query(
    `INSERT INTO subscription_invoice_attempts(invoice_number, clinic_id, method, reference, amount_halalas, status, failure_code, started_at, finished_at)
     VALUES ($1, $2, 'card', 'pay_137', $3, 'succeeded', NULL, now(), now())`,
    [n, clinic, amount],
  );
  await db.query(`UPDATE subscription_invoices SET status = 'paid', paid_at = now() WHERE number = $1`, [n]);
}

/** Voids an invoice with an internal reason. */
async function voidInvoice(db: TestDb, n: number) {
  await db.query(`UPDATE subscription_invoices SET status = 'void', voided_at = now(), void_reason = $2 WHERE number = $1`, [n, VOID_REASON]);
}

/** An invoice's instants, as epoch milliseconds. */
async function instantsOf(db: TestDb, n: number) {
  const r = (
    await db.query(
      `SELECT floor(extract(epoch FROM issued_at) * 1000)::float8 AS issued,
              floor(extract(epoch FROM period_start) * 1000)::float8 AS ps,
              floor(extract(epoch FROM period_end) * 1000)::float8 AS pe,
              floor(extract(epoch FROM paid_at) * 1000)::float8 AS paid
       FROM subscription_invoices WHERE number = $1`,
      [n],
    )
  )[0];
  return { issued: r.issued as number, ps: r.ps as number, pe: r.pe as number, paid: r.paid as number | null };
}

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** Every public table's rows, as text, sorted: "no write" compares this before and after. */
async function snapshotRows(db: TestDb): Promise<Record<string, string[]>> {
  const tables = await db.query(
    `SELECT table_name AS name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`,
  );
  const out: Record<string, string[]> = {};
  for (const { name } of tables) {
    out[name as string] = (await db.query(`SELECT t::text AS r FROM ${quoteIdent(name as string)} t ORDER BY 1`)).map((r) => r.r as string);
  }
  return out;
}

/* ─── HTTP ─────────────────────────────────────────────────────────────── */

type Answer = {
  status: number;
  text: string;
  headers: Headers;
  /** The Location header's path, or null. */
  locationPath: string | null;
};

/** One request, never following a redirect. `cookie` is sent as the Cookie header; `headers` are added. */
async function call(server: Server, urlPath: string, cookie: string | null, headers: Record<string, string> = {}): Promise<Answer> {
  const all: Record<string, string> = { ...headers };
  if (cookie !== null) all.cookie = cookie;
  let res: Response;
  try {
    res = await fetch(server.base + urlPath, { method: "GET", headers: all, redirect: "manual", signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    throw new Error(`GET ${urlPath} got no response within 20000 ms: ${(e as Error).message}`);
  }
  const text = await res.text();
  const location = res.headers.get("location");
  return { status: res.status, text, headers: res.headers, locationPath: location === null ? null : new URL(location, server.base).pathname };
}

const PAGE = "/subscription";
const download = (n: number | string) => `/api/subscription/invoices/${n}`;

/** What a refusal or a miss is made of: status, body, content type and cache control. */
const shape = (a: Answer) => ({
  status: a.status,
  body: a.text,
  "content-type": a.headers.get("content-type"),
  "cache-control": a.headers.get("cache-control"),
});
const noStore = (a: Answer) => (a.headers.get("cache-control") ?? "").includes("no-store");
const redirectOf = (a: Answer) => ({ status: a.status, "Location path": a.locationPath });

/** An answer's headers a 200 download must have, exactly. */
const downloadHeaders = (a: Answer) => ({
  status: a.status,
  "content-type": a.headers.get("content-type"),
  "content-disposition": a.headers.get("content-disposition"),
  "cache-control": a.headers.get("cache-control"),
  "x-content-type-options": a.headers.get("x-content-type-options"),
  "content-security-policy": a.headers.get("content-security-policy"),
});
const DOWNLOAD_OK = (n: number) => ({
  status: 200,
  "content-type": "text/html; charset=utf-8",
  "content-disposition": `attachment; filename="mada-invoice-${n}.html"`,
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "content-security-policy": CSP,
});

/** The inner text of each `data-invoice="<field>"` element, by field. */
function fieldsOf(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of html.matchAll(/<([a-z0-9]+)\b[^>]*\bdata-invoice="([a-z-]+)"[^>]*>([\s\S]*?)<\/\1>/g)) out[m[2]] = m[3];
  return out;
}

/** Each `<tr data-invoice-line="n">`: its number and the inner text of its `<td>`s. */
function linesOf(html: string): [string, string[]][] {
  return [...html.matchAll(/<tr\b[^>]*\bdata-invoice-line="(\d+)"[^>]*>([\s\S]*?)<\/tr>/g)].map((m) => [
    m[1],
    [...m[2].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((c) => c[1]),
  ]);
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** D5's file for an invoice of `clinicName` with `lines`, computed here. */
async function expectedFile(db: TestDb, n: number, clinicName: string, lines: LineSpec[], status: "open" | "paid" | "void") {
  const t = await instantsOf(db, n);
  const total = lines.reduce((s, l) => s + l.amount, 0);
  const fields: Record<string, string> = {
    seller: "البائع: مدى",
    number: `رقم الفاتورة: ${toAr(n)}`,
    issued: `تاريخ الإصدار: ${riyadhDate(t.issued)}`,
    clinic: `العيادة: ${esc(clinicName)}`,
    period: `الفترة: من ${riyadhDate(t.ps)} إلى ${riyadhDate(t.pe)}`,
    subtotal: `المجموع قبل الضريبة: ${halalasText(total)}`,
    vat: `ضريبة القيمة المضافة (٠٪): ${halalasText(0)}`,
    total: `الإجمالي: ${halalasText(total)}`,
    status: `الحالة: ${{ open: "غير مدفوعة", paid: "مدفوعة", void: "ملغاة" }[status]}`,
  };
  if (status === "paid") fields.paid = `تاريخ الدفع: ${riyadhDate(t.paid as number)}`;
  const rows: [string, string[]][] = lines.map((l, i) => [
    String(i + 1),
    [esc(l.description), toAr(l.quantity), halalasText(l.unit), halalasText(l.amount)],
  ]);
  return { fields, rows };
}

/* ─── Fixtures ─────────────────────────────────────────────────────────── */

/** Migrates, inserts plan P, makes c1 active with 4 seats ending at E2, then signs the owner and a therapist in. */
async function baseline({ db, server }: Ctx) {
  await migrate(server.base);
  await insertPlan(db);
  await founder(db, "c1", ACTIVE);
  const o1 = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
  const t1 = await signIn(server.base, db, { clinicId: "c1", role: "therapist" });
  return { o1, t1 };
}

describe("the owner's subscription page and invoice download, through next start (#137)", () => {
  it(
    "T6: the owner of a clinic on a plan sees the plan, the invoice row and its total on /subscription",
    () =>
      withServerOnFreshDb(async (ctx) => {
        // Control for T7 and T9: the markers show when an owner asks.
        const { db, server } = ctx;
        const { o1 } = await baseline(ctx);
        const n = await issueInvoice(db, "c1", C1_LINES);

        const a = await call(server, PAGE, o1.cookie);
        expect({
          status: a.status,
          "content-type is html": (a.headers.get("content-type") ?? "").includes("text/html"),
          "has the plan name": a.text.includes(PLAN_NAME),
          "has the invoice row": a.text.includes(`data-billing-invoice="${n}"`),
          "has the invoice total": a.text.includes(C1_TOTAL_TEXT),
        }).toEqual({
          status: 200,
          "content-type is html": true,
          "has the plan name": true,
          "has the invoice row": true,
          "has the invoice total": true,
        });
      }),
    TIMEOUT,
  );

  it(
    "T7: a therapist, and an owner demoted by admin, are refused the page (307 to /dashboard) and the download (403 for any number), and no plan or invoice marker reaches them",
    () =>
      withServerOnFreshDb(async (ctx) => {
        // Done-when 2.
        const { db, server } = ctx;
        const { o1, t1 } = await baseline(ctx);
        const n = await issueInvoice(db, "c1", C1_LINES);
        const o1b = await signIn(server.base, db, { clinicId: "c1", role: "owner" });

        const seen: Record<string, unknown> = {};
        const want: Record<string, unknown> = {};
        const note = (label: string, got: unknown, expected: unknown) => {
          seen[label] = got;
          want[label] = expected;
        };
        const REFUSED_PAGE = { status: 307, "Location path": "/dashboard" };
        const FORBIDDEN = { status: 403, body: FORBIDDEN_BODY, "no-store": true };
        const forbiddenShape = (a: Answer) => ({ status: a.status, body: a.text, "no-store": noStore(a) });
        const leaks = (a: Answer) => ({
          "plan marker": a.text.includes(PLAN_NAME),
          "invoice total": a.text.includes(C1_TOTAL_TEXT),
          "data-billing": a.text.includes("data-billing"),
        });
        const NO_LEAK = { "plan marker": false, "invoice total": false, "data-billing": false };

        // The control: the owner is let in.
        note("o1 GET /subscription", (await call(server, PAGE, o1.cookie)).status, 200);

        const page = await call(server, PAGE, t1.cookie);
        note("t1 GET /subscription", redirectOf(page), REFUSED_PAGE);
        const rsc = await call(server, PAGE, t1.cookie, { RSC: "1" });
        note("t1 GET /subscription with RSC: 1, what it holds", leaks(rsc), NO_LEAK);
        note("t1 GET /subscription with RSC: 1, not a 200", rsc.status === 200 && rsc.text.includes(PLAN_NAME), false);

        const file = await call(server, download(n), t1.cookie);
        note("t1 GET the download", forbiddenShape(file), FORBIDDEN);
        note("t1 GET the download, what it holds", leaks(file), NO_LEAK);
        // The role check comes before the parameter is read: a therapist can't tell which numbers exist.
        note("t1 GET the download of `abc`", forbiddenShape(await call(server, download("abc"), t1.cookie)), FORBIDDEN);
        note("t1 GET the download of an unused number", forbiddenShape(await call(server, download(UNUSED), t1.cookie)), FORBIDDEN);

        // An owner demoted by admin is refused on the very next request.
        note("o1b GET /subscription before the demotion", (await call(server, PAGE, o1b.cookie)).status, 200);
        note("o1b GET the download before the demotion", (await call(server, download(n), o1b.cookie)).status, 200);
        await db.query(`UPDATE memberships SET role = 'therapist' WHERE staff_id = $1`, [o1b.staffId]);
        note("o1b GET /subscription after the demotion", redirectOf(await call(server, PAGE, o1b.cookie)), REFUSED_PAGE);
        const demoted = await call(server, download(n), o1b.cookie);
        note("o1b GET the download after the demotion", forbiddenShape(demoted), FORBIDDEN);
        note("o1b GET the download after the demotion, what it holds", leaks(demoted), NO_LEAK);

        expect(seen).toEqual(want);
      }),
    TIMEOUT,
  );

  it(
    "T8: signed out, with no cookie or an unknown session, the download answers 401 signed_out (no-store) and the page redirects to /signin",
    () =>
      withServerOnFreshDb(async (ctx) => {
        // Done-when 2.
        const { db, server } = ctx;
        await baseline(ctx);
        const n = await issueInvoice(db, "c1", C1_LINES);

        const seen: Record<string, unknown> = {};
        const want: Record<string, unknown> = {};
        for (const [label, cookie] of [
          ["no cookie", null],
          ["an unknown session", UNKNOWN_SESSION_COOKIE],
        ] as const) {
          const file = await call(server, download(n), cookie);
          seen[`${label}: the download`] = { status: file.status, body: file.text, "no-store": noStore(file) };
          want[`${label}: the download`] = { status: 401, body: SIGNED_OUT_BODY, "no-store": true };
          seen[`${label}: the page`] = redirectOf(await call(server, PAGE, cookie));
          want[`${label}: the page`] = { status: 307, "Location path": "/signin" };
        }
        expect(seen).toEqual(want);
      }),
    TIMEOUT,
  );

  it(
    "T9: another clinic's invoice is a 404 byte-identical to an unused number's, and the page lists only the caller's invoices, with row-level security on and with it off",
    () =>
      withServerOnFreshDb(async (ctx) => {
        // Done-when 2. Its own database: the last step turns row-level security off.
        const { db, server } = ctx;
        const { o1 } = await baseline(ctx);
        await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('c2', $1, $2)`, [C2_NAME, CREATED_AT]);
        const o2 = await signIn(server.base, db, { clinicId: "c2", role: "owner" });
        const n1 = await issueInvoice(db, "c1", C1_LINES);
        const n2 = await issueInvoice(db, "c2", C2_LINES);

        const seen: Record<string, unknown> = {};
        const want: Record<string, unknown> = {};
        const note = (label: string, got: unknown, expected: unknown) => {
          seen[label] = got;
          want[label] = expected;
        };

        // The control: the owner of c1 gets c1's invoice.
        const own = await call(server, download(n1), o1.cookie);
        expect(own.status, "o1's control request for c1's invoice").toBe(200);
        note("control: o1's download of c1's invoice has its total", own.text.includes(C1_TOTAL_TEXT), true);

        /** o2's view of c1's invoice number, then of an unused number, and o2's page. */
        const checkO2 = async (half: string) => {
          const other = await call(server, download(n1), o2.cookie);
          const unused = await call(server, download(UNUSED), o2.cookie);
          note(`${half}: o2's download of c1's invoice`, { status: other.status, body: other.text, "no-store": noStore(other) }, {
            status: 404,
            body: NOT_FOUND_BODY,
            "no-store": true,
          });
          note(`${half}: that 404 is byte-identical to the 404 of an unused number`, shape(other), shape(unused));
          note(`${half}: o2's download has no c1 total and no c1 line`, {
            total: other.text.includes("٦١٢.٣٤"),
            line: other.text.includes(C1_LINES[0].description) || other.text.includes(C1_LINES[1].description),
          }, { total: false, line: false });
          const page = await call(server, PAGE, o2.cookie);
          note(`${half}: o2's page`, {
            status: page.status,
            "has c2's invoice": page.text.includes(`data-billing-invoice="${n2}"`),
            "has c2's total": page.text.includes(C2_TOTAL_TEXT),
            "has c1's total": page.text.includes("٦١٢.٣٤ ر.س"),
            "has c1's invoice": page.text.includes(`data-billing-invoice="${n1}"`),
          }, { status: 200, "has c2's invoice": true, "has c2's total": true, "has c1's total": false, "has c1's invoice": false });
        };

        await checkO2("row-level security on");

        try {
          await db.query(`ALTER TABLE subscription_invoices DISABLE ROW LEVEL SECURITY`);
          await db.query(`ALTER TABLE subscription_invoice_lines DISABLE ROW LEVEL SECURITY`);
          await checkO2("row-level security off");
        } finally {
          await db.query(`ALTER TABLE subscription_invoices ENABLE ROW LEVEL SECURITY`);
          await db.query(`ALTER TABLE subscription_invoice_lines ENABLE ROW LEVEL SECURITY`);
        }

        expect(seen).toEqual(want);
      }),
    TIMEOUT,
  );

  it(
    "T10: an owner downloads an open, a paid and a void invoice as exact Arabic HTML files with the attachment and hardening headers, the clinic name escaped and no void reason; every bad number is the same 404",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const { db, server } = ctx;
        const { o1 } = await baseline(ctx);
        const clinicName = `عيادة <b>&"'</b>`;
        await db.query(`UPDATE clinics SET name = $1 WHERE id = 'c1'`, [clinicName]);
        const i1 = await issueInvoice(db, "c1", C1_LINES);
        const i2 = await issueInvoice(db, "c1", C1_LINES);
        const i3 = await issueInvoice(db, "c1", C1_LINES);
        await payInvoice(db, "c1", i2, C1_TOTAL);
        await voidInvoice(db, i3);

        const seen: Record<string, unknown> = {};
        const want: Record<string, unknown> = {};
        const note = (label: string, got: unknown, expected: unknown) => {
          seen[label] = got;
          want[label] = expected;
        };

        for (const [label, n, status] of [
          ["I1 open", i1, "open"],
          ["I2 paid", i2, "paid"],
          ["I3 void", i3, "void"],
        ] as const) {
          const a = await call(server, download(n), o1.cookie);
          note(`${label}: headers`, downloadHeaders(a), DOWNLOAD_OK(n));
          const file = await expectedFile(db, n, clinicName, C1_LINES, status);
          note(`${label}: the labelled fields`, fieldsOf(a.text), file.fields);
          note(`${label}: the lines`, linesOf(a.text), file.rows);
          note(`${label}: starts as D5 says`, a.text.startsWith('<!DOCTYPE html><html lang="ar" dir="rtl">'), true);
          note(`${label}: markup`, { script: a.text.includes("<script"), "raw clinic markup": a.text.includes("<b>"), "void reason": a.text.includes(VOID_REASON) }, {
            script: false,
            "raw clinic markup": false,
            "void reason": false,
          });
          note(`${label}: the paid field is there only when paid`, "paid" in fieldsOf(a.text), status === "paid");
        }

        // Every bad number, and an unused one, is the same 404 in every byte that matters.
        const bad = ["0", "-1", "abc", "1.5", "01", "2147483648", String(UNUSED)];
        const answers = await Promise.all(bad.map((s) => call(server, download(s), o1.cookie)));
        note("bad numbers: the first is a 404 not_found with no-store", { status: answers[0].status, body: answers[0].text, "no-store": noStore(answers[0]) }, {
          status: 404,
          body: NOT_FOUND_BODY,
          "no-store": true,
        });
        note(
          "bad numbers: each answer, as status, body, content type and cache control",
          answers.map(shape),
          answers.map(() => shape(answers[0])),
        );

        expect(seen).toEqual(want);
      }),
    TIMEOUT,
  );

  it(
    "T11: the page and the download work in every status, read-only and cancelled included, the file is the same bytes in each, and no request writes a row",
    () =>
      withServerOnFreshDb(async (ctx) => {
        // Done-when 3.
        const { db, server } = ctx;
        const { o1, t1 } = await baseline(ctx);
        const n = await issueInvoice(db, "c1", C1_LINES);

        const seen: Record<string, unknown> = {};
        const want: Record<string, unknown> = {};
        const note = (label: string, got: unknown, expected: unknown) => {
          seen[label] = got;
          want[label] = expected;
        };

        const active = await call(server, download(n), o1.cookie);
        expect(active.status, "the download while active").toBe(200);
        const activePage = await call(server, PAGE, o1.cookie);
        expect(activePage.status, "the page while active").toBe(200);

        for (const status of ["read_only", "cancelled"] as const) {
          await founder(db, "c1", `status = '${status}'`);
          const before = await snapshotRows(db);

          const page = await call(server, PAGE, o1.cookie);
          note(`${status}: the owner's page`, { status: page.status, "has the markers": page.text.includes('data-billing="status"') && page.text.includes(`data-billing-invoice="${n}"`) }, {
            status: 200,
            "has the markers": true,
          });
          const file = await call(server, download(n), o1.cookie);
          note(`${status}: the owner's download`, downloadHeaders(file), DOWNLOAD_OK(n));
          note(`${status}: the file is byte-identical to the one fetched while active`, file.text === active.text, true);
          note(`${status}: the therapist's page`, redirectOf(await call(server, PAGE, t1.cookie)), { status: 307, "Location path": "/dashboard" });
          const refused = await call(server, download(n), t1.cookie);
          note(`${status}: the therapist's download`, { status: refused.status, body: refused.text }, { status: 403, body: FORBIDDEN_BODY });

          const after = await snapshotRows(db);
          note(`${status}: every table after the requests is as it was before them`, after, before);
        }

        expect(seen).toEqual(want);
      }),
    TIMEOUT,
  );
});
