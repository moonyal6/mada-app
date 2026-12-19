import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// T1–T5 of #137 (the owner's billing page), written before the
// implementation, in a separate session, from the approved spec (v2). PR
// 137-0 ships them with no app code, so every one is red on main by design,
// until 137a merges. No database and no server.
//
// What each does on main, where lib/subscription.ts doesn't exist: the
// dynamic import of the module rejects, so the first line of each test that
// needs it throws (T1 to T5 alike).
//
// The module is imported by a computed path, so `tsc` doesn't resolve it and
// typecheck stays green on main. The Arabic strings are copied from D5, D6
// and the test list byte for byte, as literal characters.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MODULE = path.join(ROOT, "lib", "subscription.ts");

type Status = "trialing" | "comped" | "active" | "past_due" | "read_only" | "cancelled";
type InvoiceStatus = "open" | "paid" | "void";
type InvoiceLine = { lineNo: number; description: string; quantity: number; unitPriceHalalas: number; amountHalalas: number };
type InvoiceDoc = {
  number: number;
  clinicName: string;
  issuedAt: string;
  periodStart: string;
  periodEnd: string;
  lines: InvoiceLine[];
  subtotalHalalas: number;
  vatRateBasisPoints: number;
  vatHalalas: number;
  totalHalalas: number;
  status: InvoiceStatus;
  paidAt: string | null;
};

type Sub = {
  riyadhDateText: (iso: string) => string;
  halalasText: (h: number) => string;
  parseInvoiceNumber: (s: string) => number | null;
  STATUS_LABEL: Record<Status, string>;
  INVOICE_STATUS_LABEL: Record<InvoiceStatus, string>;
  statusMeaning: (status: Status, periodEnd: string | null) => string;
  nextChargeText: (v: { status: Status; seats: number; unitPriceHalalas: number | null; periodEnd: string | null }) => string;
  invoiceHtml: (doc: InvoiceDoc) => string;
};

// #138 (PR 138c-0): the checkout form's copy and helpers. Red on main until
// 138c merges: lib/subscription.ts has none of them.
type SavedCard = { brand: string; last4: string; expMonth: number; expYear: number };
type CheckoutPlan = { code: string; nameAr: string; pricePerSeatHalalas: number; minSeats: number; maxSeats: number };
type Checkout = {
  cardText: (card: SavedCard) => string;
  planOptionText: (p: CheckoutPlan) => string;
  seatsRangeText: (min: number, max: number) => string;
  monthlyTotalText: (h: number) => string;
  CHECKOUT_TITLE: string;
  SEATS_LABEL: string;
  PAY_BUTTON: string;
  CHECKOUT_ERROR: Record<string, string>;
  CHECKOUT_OUTCOME: Record<string, string>;
  SIMULATOR_TITLE: string;
  SIMULATE_SUCCEED: string;
  SIMULATE_DECLINE: string;
  NO_CARD: string;
  CONTACT: string;
};

async function loadCheckout(): Promise<Checkout> {
  return (await import(/* @vite-ignore */ MODULE)) as Checkout;
}

async function load(): Promise<Sub> {
  return (await import(/* @vite-ignore */ MODULE)) as Sub;
}

const E1 = "2027-01-17T21:00:00Z"; // ١٨ يناير ٢٠٢٧; + 14 d = ١ فبراير ٢٠٢٧
const E2 = "2027-02-14T21:00:00Z"; // ١٥ فبراير ٢٠٢٧
const E3 = "2027-03-01T09:00:00Z"; // ١ مارس ٢٠٢٧
const E4 = "2027-01-17T20:59:59Z"; // ١٧ يناير ٢٠٢٧

const NO_CHARGE = "لا توجد دفعة مجدولة.";

/** Runs `fn` and gives the thrown error's message, or null when it doesn't throw. */
function thrown(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

describe("the subscription view's pure module (#137)", () => {
  it("T1: riyadhDateText is the Riyadh calendar date of the instant (+3 h, no Intl), with Arabic digits, no leading zero and the exact month names; an invalid date throws", async () => {
    const m = await load();
    expect(
      {
        E1: m.riyadhDateText(E1),
        E4: m.riyadhDateText(E4),
        "2026-12-31T21:00:00Z": m.riyadhDateText("2026-12-31T21:00:00Z"),
        E2: m.riyadhDateText(E2),
        E3: m.riyadhDateText(E3),
      },
      "the day crosses at 21:00 UTC",
    ).toEqual({
      E1: "١٨ يناير ٢٠٢٧",
      E4: "١٧ يناير ٢٠٢٧",
      "2026-12-31T21:00:00Z": "١ يناير ٢٠٢٧",
      E2: "١٥ فبراير ٢٠٢٧",
      E3: "١ مارس ٢٠٢٧",
    });

    // One instant in each month, at noon UTC (15:00 Riyadh), on day 15.
    const months = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"];
    const got = months.map((_, i) => m.riyadhDateText(`2027-${String(i + 1).padStart(2, "0")}-15T12:00:00Z`));
    expect(got, "each of the 12 months").toEqual(months.map((name) => `١٥ ${name} ٢٠٢٧`));

    expect(thrown(() => m.riyadhDateText("not a date")), "an invalid ISO string throws").not.toBeNull();
  });

  it("T2: halalasText is integer-only (two digits of halalas, Arabic digits, ر.س) and throws on a negative, fractional or NaN amount; parseInvoiceNumber accepts only a canonical positive 32-bit integer", async () => {
    const m = await load();
    expect({
      0: m.halalasText(0),
      5: m.halalasText(5),
      60000: m.halalasText(60000),
      37035: m.halalasText(37035),
      1234567: m.halalasText(1234567),
    }).toEqual({
      0: "٠.٠٠ ر.س",
      5: "٠.٠٥ ر.س",
      60000: "٦٠٠.٠٠ ر.س",
      37035: "٣٧٠.٣٥ ر.س",
      1234567: "١٢٣٤٥.٦٧ ر.س",
    });
    expect({
      "-1 throws": thrown(() => m.halalasText(-1)) !== null,
      "1.5 throws": thrown(() => m.halalasText(1.5)) !== null,
      "NaN throws": thrown(() => m.halalasText(Number.NaN)) !== null,
    }).toEqual({ "-1 throws": true, "1.5 throws": true, "NaN throws": true });

    const cases = ["1", "2147483647", "0", "-1", "01", "1.5", "1e3", "abc", "", "2147483648", " 1"];
    expect(Object.fromEntries(cases.map((s) => [JSON.stringify(s), m.parseInvoiceNumber(s)]))).toEqual({
      '"1"': 1,
      '"2147483647"': 2147483647,
      '"0"': null,
      '"-1"': null,
      '"01"': null,
      '"1.5"': null,
      '"1e3"': null,
      '"abc"': null,
      '""': null,
      '"2147483648"': null,
      '" 1"': null,
    });
  });

  it("T3: STATUS_LABEL, INVOICE_STATUS_LABEL and statusMeaning are the exact D6 strings for every status, with and without a period end (past_due adds 14 days)", async () => {
    const m = await load();
    expect(m.STATUS_LABEL).toEqual({
      trialing: "فترة تجريبية",
      comped: "مجاني",
      active: "نشط",
      past_due: "متأخر السداد",
      read_only: "قراءة فقط",
      cancelled: "ملغى",
    });
    expect(m.INVOICE_STATUS_LABEL).toEqual({ open: "غير مدفوعة", paid: "مدفوعة", void: "ملغاة" });

    const READ_ONLY =
      "العيادة في وضع القراءة فقط. كل البيانات متاحة للاطلاع والتصدير، لكن لا يمكن إضافة مرضى أو جلسات أو معالجين جدد ولا استخدام الذكاء الاصطناعي.";
    const meanings = {
      "trialing, E1": m.statusMeaning("trialing", E1),
      "trialing, null": m.statusMeaning("trialing", null),
      "comped, E3": m.statusMeaning("comped", E3),
      "comped, null": m.statusMeaning("comped", null),
      "active, E1": m.statusMeaning("active", E1),
      "active, null": m.statusMeaning("active", null),
      "past_due, E1": m.statusMeaning("past_due", E1),
      "past_due, null": m.statusMeaning("past_due", null),
      "read_only, E1": m.statusMeaning("read_only", E1),
      "read_only, null": m.statusMeaning("read_only", null),
      "cancelled, E3": m.statusMeaning("cancelled", E3),
      "cancelled, null": m.statusMeaning("cancelled", null),
    };
    expect(meanings).toEqual({
      "trialing, E1": "الفترة التجريبية مجانية. ابتداءً من ١٨ يناير ٢٠٢٧ تصبح العيادة في وضع القراءة فقط إلى أن تشترك في خطة مدفوعة.",
      "trialing, null": "الفترة التجريبية مجانية.",
      "comped, E3": "اشتراك العيادة مقدم من فريق مدى دون رسوم. ابتداءً من ١ مارس ٢٠٢٧ تصبح العيادة في وضع القراءة فقط.",
      "comped, null": "اشتراك العيادة مقدم من فريق مدى دون رسوم.",
      "active, E1": "الاشتراك نشط وكل مزايا الخطة متاحة.",
      "active, null": "الاشتراك نشط وكل مزايا الخطة متاحة.",
      "past_due, E1":
        "لم يكتمل دفع الاشتراك. تعمل العيادة كالمعتاد، وابتداءً من ١ فبراير ٢٠٢٧ تصبح في وضع القراءة فقط إن لم يدفع المبلغ المستحق.",
      "past_due, null": "لم يكتمل دفع الاشتراك.",
      "read_only, E1": READ_ONLY,
      "read_only, null": READ_ONLY,
      "cancelled, E3": "الاشتراك ملغى. تعمل العيادة كالمعتاد، وابتداءً من ١ مارس ٢٠٢٧ تصبح في وضع القراءة فقط.",
      "cancelled, null": "الاشتراك ملغى.",
    });
  });

  it("T4: nextChargeText is seats times the seat price, without VAT, only for active (at the end) and past_due (since the end); every other status says there is no scheduled charge; an active row with no price throws", async () => {
    const m = await load();
    const v = (status: Status, seats: number, unitPriceHalalas: number | null, periodEnd: string | null) => ({
      status,
      seats,
      unitPriceHalalas,
      periodEnd,
    });
    const got = {
      "active 4 x 15000, E2": m.nextChargeText(v("active", 4, 15000, E2)),
      "active 3 x 12345, E2": m.nextChargeText(v("active", 3, 12345, E2)),
      "active, null end": m.nextChargeText(v("active", 4, 15000, null)),
      "past_due 4 x 15000, E1": m.nextChargeText(v("past_due", 4, 15000, E1)),
      "past_due, null end": m.nextChargeText(v("past_due", 4, 15000, null)),
      "trialing with a plan": m.nextChargeText(v("trialing", 4, 15000, E2)),
      "comped with a plan": m.nextChargeText(v("comped", 4, 15000, E2)),
      "read_only with a plan": m.nextChargeText(v("read_only", 4, 15000, E2)),
      "cancelled with a plan": m.nextChargeText(v("cancelled", 4, 15000, E2)),
    };
    expect(got).toEqual({
      "active 4 x 15000, E2": "٦٠٠.٠٠ ر.س في ١٥ فبراير ٢٠٢٧",
      "active 3 x 12345, E2": "٣٧٠.٣٥ ر.س في ١٥ فبراير ٢٠٢٧",
      "active, null end": NO_CHARGE,
      "past_due 4 x 15000, E1": "٦٠٠.٠٠ ر.س مستحقة منذ ١٨ يناير ٢٠٢٧",
      "past_due, null end": "٦٠٠.٠٠ ر.س مستحقة",
      "trialing with a plan": NO_CHARGE,
      "comped with a plan": NO_CHARGE,
      "read_only with a plan": NO_CHARGE,
      "cancelled with a plan": NO_CHARGE,
    });
    expect(thrown(() => m.nextChargeText(v("active", 4, null, E2))), "active with a null unit price throws").not.toBeNull();
  });

  describe("T5: invoiceHtml", () => {
    const base = (over: Partial<InvoiceDoc> = {}): InvoiceDoc => ({
      number: 12,
      clinicName: `عيادة <b>"س"</b> & 'ص'`,
      issuedAt: E1,
      periodStart: E1,
      periodEnd: E2,
      lines: [
        { lineNo: 1, description: "مقاعد العيادة", quantity: 2, unitPriceHalalas: 15000, amountHalalas: 30000 },
        { lineNo: 2, description: "وصف <script>x</script>", quantity: 1, unitPriceHalalas: 7500, amountHalalas: 7500 },
      ],
      subtotalHalalas: 37500,
      vatRateBasisPoints: 0,
      vatHalalas: 0,
      totalHalalas: 37500,
      status: "paid",
      paidAt: E2,
      ...over,
    });

    /** The inner text of each `data-invoice="<field>"` element, by field. */
    function fieldsOf(html: string): Record<string, string[]> {
      const out: Record<string, string[]> = {};
      for (const match of html.matchAll(/<([a-z0-9]+)\b[^>]*\bdata-invoice="([a-z-]+)"[^>]*>([\s\S]*?)<\/\1>/g)) {
        (out[match[2]] ??= []).push(match[3]);
      }
      return out;
    }

    /** Each `<tr data-invoice-line="n">`: its number and the inner text of its `<td>`s. */
    function linesOf(html: string): [string, string[]][] {
      return [...html.matchAll(/<tr\b[^>]*\bdata-invoice-line="(\d+)"[^>]*>([\s\S]*?)<\/tr>/g)].map((m) => [
        m[1],
        [...m[2].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((c) => c[1]),
      ]);
    }

    it("is a self-contained Arabic RTL document whose labelled fields, lines and escaping are exactly D5's", async () => {
      const m = await load();
      const html = m.invoiceHtml(base());

      expect(html.startsWith('<!DOCTYPE html><html lang="ar" dir="rtl">'), "the document starts as D5 says").toBe(true);
      expect(html.includes('<meta charset="utf-8">'), "it declares utf-8").toBe(true);
      expect(html.includes("<title>فاتورة اشتراك مدى رقم ١٢</title>"), "its title").toBe(true);
      expect(html.includes("<h1>فاتورة اشتراك مدى</h1>"), "its heading").toBe(true);

      const fields = fieldsOf(html);
      expect(
        Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.length === 1 ? v[0] : v])),
        "every data-invoice field, once each, with its exact text",
      ).toEqual({
        seller: "البائع: مدى",
        number: "رقم الفاتورة: ١٢",
        issued: "تاريخ الإصدار: ١٨ يناير ٢٠٢٧",
        clinic: "العيادة: عيادة &lt;b&gt;&quot;س&quot;&lt;/b&gt; &amp; &#39;ص&#39;",
        period: "الفترة: من ١٨ يناير ٢٠٢٧ إلى ١٥ فبراير ٢٠٢٧",
        subtotal: "المجموع قبل الضريبة: ٣٧٥.٠٠ ر.س",
        vat: "ضريبة القيمة المضافة (٠٪): ٠.٠٠ ر.س",
        total: "الإجمالي: ٣٧٥.٠٠ ر.س",
        status: "الحالة: مدفوعة",
        paid: "تاريخ الدفع: ١٥ فبراير ٢٠٢٧",
      });

      expect(
        /<th\b[^>]*>الوصف<\/th>\s*<th\b[^>]*>الكمية<\/th>\s*<th\b[^>]*>سعر الوحدة<\/th>\s*<th\b[^>]*>المبلغ<\/th>/.test(html),
        "the table's four header cells, in order",
      ).toBe(true);
      expect(linesOf(html), "the lines in order, each with four cells").toEqual([
        ["1", ["مقاعد العيادة", "٢", "١٥٠.٠٠ ر.س", "٣٠٠.٠٠ ر.س"]],
        ["2", ["وصف &lt;script&gt;x&lt;/script&gt;", "١", "٧٥.٠٠ ر.س", "٧٥.٠٠ ر.س"]],
      ]);
    });

    it("has no script, no external resource and no link anywhere (the style block included), and escapes the database strings", async () => {
      const m = await load();
      const html = m.invoiceHtml(base());
      expect(html.includes("<script"), "no <script").toBe(false);
      expect(html.includes("&lt;script&gt;"), "the escaped script text is shown").toBe(true);
      expect(html.includes("<b>"), "the clinic's markup is escaped").toBe(false);
      const found = ["<a ", "<link", "<img", "src=", "href=", "url("].filter((s) => html.includes(s));
      expect(found, "forbidden substrings found in the output").toEqual([]);
      expect((html.match(/<style>/g) ?? []).length, "one inline style block").toBe(1);
    });

    it("shows the paid-on field for a paid invoice only, and the VAT rate in Arabic digits (0, and 15 for the formatter)", async () => {
      const m = await load();
      const has = (html: string) => Object.keys(fieldsOf(html)).includes("paid");
      expect({
        paid: has(m.invoiceHtml(base({ status: "paid" }))),
        open: has(m.invoiceHtml(base({ status: "open", paidAt: null }))),
        void: has(m.invoiceHtml(base({ status: "void", paidAt: null }))),
      }).toEqual({ paid: true, open: false, void: false });

      const vat = (doc: InvoiceDoc) => fieldsOf(m.invoiceHtml(doc)).vat;
      expect(vat(base())).toEqual(["ضريبة القيمة المضافة (٠٪): ٠.٠٠ ر.س"]);
      expect(vat(base({ vatRateBasisPoints: 1500, vatHalalas: 5625, totalHalalas: 43125 }))).toEqual([
        "ضريبة القيمة المضافة (١٥٪): ٥٦.٢٥ ر.س",
      ]);
    });

    it("holds no Latin letter in its text when the data is Arabic only", async () => {
      const m = await load();
      const html = m.invoiceHtml(
        base({
          clinicName: "عيادة النور",
          lines: [{ lineNo: 1, description: "مقاعد العيادة", quantity: 2, unitPriceHalalas: 15000, amountHalalas: 30000 }],
          subtotalHalalas: 30000,
          totalHalalas: 30000,
        }),
      );
      const text = html.replace(/<style>[\s\S]*?<\/style>/g, "").replace(/<[^>]*>/g, " ");
      expect(text.match(/[A-Za-z]+/g) ?? [], "Latin letters in the visible text").toEqual([]);
    });
  });
});

describe("the checkout form's pure module (#138)", () => {
  const LATIN = /[A-Za-z]/;

  it("T24: cardText maps the brand (trimmed, lower case) to its Arabic name and writes the last four and the zero-padded month in Arabic-Indic digits", async () => {
    const m = await loadCheckout();
    const card = (brand: string, expMonth = 3): SavedCard => ({ brand, last4: "0123", expMonth, expYear: 2030 });
    expect({
      visa: m.cardText(card("visa")),
      " VISA ": m.cardText(card(" VISA ")),
      mastercard: m.cardText(card("mastercard")),
      mada: m.cardText(card("mada")),
      amex: m.cardText(card("amex")),
      discover: m.cardText(card("discover")),
      unknown: m.cardText(card("unknown")),
      "month 12": m.cardText(card("visa", 12)),
      "month 1": m.cardText(card("visa", 1)),
    }).toEqual({
      visa: "فيزا تنتهي بـ ٠١٢٣، صالحة حتى ٠٣/٢٠٣٠",
      " VISA ": "فيزا تنتهي بـ ٠١٢٣، صالحة حتى ٠٣/٢٠٣٠",
      mastercard: "ماستركارد تنتهي بـ ٠١٢٣، صالحة حتى ٠٣/٢٠٣٠",
      mada: "مدى تنتهي بـ ٠١٢٣، صالحة حتى ٠٣/٢٠٣٠",
      amex: "أمريكان إكسبريس تنتهي بـ ٠١٢٣، صالحة حتى ٠٣/٢٠٣٠",
      discover: "بطاقة تنتهي بـ ٠١٢٣، صالحة حتى ٠٣/٢٠٣٠",
      unknown: "بطاقة تنتهي بـ ٠١٢٣، صالحة حتى ٠٣/٢٠٣٠",
      "month 12": "فيزا تنتهي بـ ٠١٢٣، صالحة حتى ١٢/٢٠٣٠",
      "month 1": "فيزا تنتهي بـ ٠١٢٣، صالحة حتى ٠١/٢٠٣٠",
    });
  });

  it("T24: every new constant and helper is the spec's exact text", async () => {
    const m = await loadCheckout();
    expect({
      CHECKOUT_TITLE: m.CHECKOUT_TITLE,
      SEATS_LABEL: m.SEATS_LABEL,
      PAY_BUTTON: m.PAY_BUTTON,
      SIMULATOR_TITLE: m.SIMULATOR_TITLE,
      SIMULATE_SUCCEED: m.SIMULATE_SUCCEED,
      SIMULATE_DECLINE: m.SIMULATE_DECLINE,
      NO_CARD: m.NO_CARD,
      CONTACT: m.CONTACT,
    }).toEqual({
      CHECKOUT_TITLE: "اختر خطتك",
      SEATS_LABEL: "عدد المقاعد",
      PAY_BUTTON: "ادفع وابدأ الاشتراك",
      SIMULATOR_TITLE: "محاكاة صفحة الدفع (بيئة الاختبار)",
      SIMULATE_SUCCEED: "دفع ناجح",
      SIMULATE_DECLINE: "رفض البطاقة",
      NO_CARD: "لا توجد بطاقة محفوظة.",
      CONTACT: "لتغيير الخطة أو عدد المقاعد أو للدفع تواصل مع فريق مدى.",
    });
    expect(m.CHECKOUT_ERROR).toEqual({
      checkout_not_allowed: "لا يمكن بدء خطة مدفوعة في حالة الاشتراك الحالية.",
      payments_unavailable: "الدفع الإلكتروني غير متاح حالياً. تواصل مع فريق مدى.",
      invalid_plan: "هذه الخطة لم تعد متاحة. حدّث الصفحة واختر خطة.",
      other: "تعذّر بدء الدفع. حاول مرة أخرى.",
    });
    expect(m.CHECKOUT_OUTCOME).toEqual({
      paid: "تم الدفع وأصبح الاشتراك نشطاً.",
      declined: "لم يكتمل الدفع: رُفضت البطاقة. لم يتغير شيء في اشتراكك، ويمكنك المحاولة مرة أخرى.",
      pending: "لم يكتمل الدفع بعد.",
      not_applied: "استلمنا الدفع لكن تعذّر تفعيل الاشتراك تلقائياً. سيتواصل معك فريق مدى.",
      unknown: "لم نجد عملية الدفع هذه.",
    });

    const plan: CheckoutPlan = { code: "clinic", nameAr: "العيادة", pricePerSeatHalalas: 15000, minSeats: 2, maxSeats: 10 };
    expect({
      planOptionText: m.planOptionText(plan),
      "planOptionText, 12345": m.planOptionText({ ...plan, nameAr: "الفردي", pricePerSeatHalalas: 12345 }),
      seatsRangeText: m.seatsRangeText(2, 10),
      "seatsRangeText, 1 to 1": m.seatsRangeText(1, 1),
      monthlyTotalText: m.monthlyTotalText(45000),
      "monthlyTotalText, 0": m.monthlyTotalText(0),
    }).toEqual({
      planOptionText: "العيادة، ١٥٠.٠٠ ر.س للمقعد شهرياً",
      "planOptionText, 12345": "الفردي، ١٢٣.٤٥ ر.س للمقعد شهرياً",
      seatsRangeText: "عدد المقاعد لهذه الخطة من ٢ إلى ١٠.",
      "seatsRangeText, 1 to 1": "عدد المقاعد لهذه الخطة من ١ إلى ١.",
      monthlyTotalText: "المبلغ الشهري: ٤٥٠.٠٠ ر.س",
      "monthlyTotalText, 0": "المبلغ الشهري: ٠.٠٠ ر.س",
    });
  });

  it("T24: no output of the new helpers or constants holds a Latin letter", async () => {
    const m = await loadCheckout();
    const plan: CheckoutPlan = { code: "clinic", nameAr: "العيادة", pricePerSeatHalalas: 15000, minSeats: 2, maxSeats: 10 };
    const outputs: string[] = [
      ...["visa", " VISA ", "mastercard", "mada", "amex", "discover", "unknown", ""].map((brand) =>
        m.cardText({ brand, last4: "1111", expMonth: 12, expYear: 2030 }),
      ),
      m.planOptionText(plan),
      m.seatsRangeText(2, 10),
      m.monthlyTotalText(45000),
      m.CHECKOUT_TITLE,
      m.SEATS_LABEL,
      m.PAY_BUTTON,
      ...Object.values(m.CHECKOUT_ERROR),
      ...Object.values(m.CHECKOUT_OUTCOME),
      m.SIMULATOR_TITLE,
      m.SIMULATE_SUCCEED,
      m.SIMULATE_DECLINE,
    ];
    expect(outputs.length, "something was checked").toBeGreaterThan(20);
    expect(outputs.filter((o) => LATIN.test(o)), "outputs with a Latin letter").toEqual([]);
  });
});
