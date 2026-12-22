/**
 * The owner's subscription view (#137): its types, its exact Arabic copy and
 * the downloadable invoice file. No directive and no server-only, so the page,
 * the component, the route, db.ts and a unit test can all use it. It imports
 * only toAr.
 */
import { toAr } from "@/lib/arabic";

export type SubscriptionStatus = "trialing" | "comped" | "active" | "past_due" | "read_only" | "cancelled";
export type InvoiceStatus = "open" | "paid" | "void";

export type BillingInvoice = {
  number: number;
  issuedAt: string;
  periodStart: string;
  periodEnd: string;
  totalHalalas: number;
  status: InvoiceStatus;
};

export type BillingView = {
  status: SubscriptionStatus;
  planName: string | null;
  unitPriceHalalas: number | null;
  seats: number;
  seatsUsed: number;
  periodEnd: string | null;
  invoices: BillingInvoice[];
  card: SavedCard | null;
  reports: ReportUsage | null;
};

/** Reports counted this period against the plan's allowance; null when unlimited (#144). */
export type ReportUsage = { used: number; allowed: number };

export const REPORTS_TITLE = "التقارير";
export const REPORTS_LABEL = "التقارير المولدة في هذه الفترة";

export function reportsUsedText(used: number, allowed: number): string {
  return `${toAr(used)} من ${toAr(allowed)}`;
}

export type SavedCard = {
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
};

/** An active public plan the owner can start (#138). */
export type CheckoutPlan = {
  code: string;
  nameAr: string;
  pricePerSeatHalalas: number;
  minSeats: number;
  maxSeats: number;
};

export type CheckoutOutcome = "paid" | "declined" | "pending" | "not_applied" | "unknown";

export type InvoiceLine = {
  lineNo: number;
  description: string;
  quantity: number;
  unitPriceHalalas: number;
  amountHalalas: number;
};

export type InvoiceDoc = {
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

export const SUBSCRIPTION_PATH = "/subscription";

export function invoicePath(n: number): string {
  return `/api/subscription/invoices/${n}`;
}

/** A canonical positive 32-bit integer, or null. */
export function parseInvoiceNumber(s: string): number | null {
  if (!/^[1-9][0-9]{0,9}$/.test(s)) return null;
  const n = Number(s);
  return n <= 2147483647 ? n : null;
}

const MONTH = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"];

// Riyadh is UTC+3 with no DST, so a fixed offset gives its calendar day.
const RIYADH_OFFSET_MS = 3 * 3_600_000;
const DAY_MS = 24 * 3_600_000;

function instantMs(iso: string): number {
  const ms = new Date(iso).getTime();
  if (Number.isNaN(ms)) throw new Error(`Not a date: ${iso}`);
  return ms;
}

function riyadhDateOfMs(ms: number): string {
  const t = new Date(ms + RIYADH_OFFSET_MS);
  return `${toAr(t.getUTCDate())} ${MONTH[t.getUTCMonth()]} ${toAr(t.getUTCFullYear())}`;
}

/** The Riyadh calendar date of an instant, in Arabic, with no Intl. */
export function riyadhDateText(iso: string): string {
  return riyadhDateOfMs(instantMs(iso));
}

/** Halalas as riyals text, by integer arithmetic only. */
export function halalasText(h: number): string {
  if (!Number.isSafeInteger(h) || h < 0) throw new Error(`Not an amount in halalas: ${h}`);
  return `${toAr(Math.trunc(h / 100))}.${toAr(String(h % 100).padStart(2, "0"))} ر.س`;
}

export const STATUS_LABEL: Record<SubscriptionStatus, string> = {
  trialing: "فترة تجريبية",
  comped: "مجاني",
  active: "نشط",
  past_due: "متأخر السداد",
  read_only: "قراءة فقط",
  cancelled: "ملغى",
};

export const INVOICE_STATUS_LABEL: Record<InvoiceStatus, string> = {
  open: "غير مدفوعة",
  paid: "مدفوعة",
  void: "ملغاة",
};

export const NO_PLAN = "بدون خطة مدفوعة";
export const NO_CHARGE = "لا توجد دفعة مجدولة.";
export const NO_CARD = "لا توجد بطاقة محفوظة.";
export const NO_INVOICES = "لا توجد فواتير بعد.";
export const CONTACT = "لتغيير الخطة أو عدد المقاعد أو للدفع تواصل مع فريق مدى.";
export const SUBSCRIPTION_LINK = "عرض الاشتراك والفواتير";
export const NO_SEAT_PRICE = "—";

const READ_ONLY_MEANING =
  "العيادة في وضع القراءة فقط. كل البيانات متاحة للاطلاع والتصدير، لكن لا يمكن إضافة مرضى أو جلسات أو معالجين جدد ولا استخدام الذكاء الاصطناعي.";

/** What a status means to the owner. past_due's end is end + 14 days, the job's grace period. */
export function statusMeaning(status: SubscriptionStatus, periodEnd: string | null): string {
  const d = periodEnd === null ? null : riyadhDateText(periodEnd);
  switch (status) {
    case "trialing":
      return d === null
        ? "الفترة التجريبية مجانية."
        : `الفترة التجريبية مجانية. ابتداءً من ${d} تصبح العيادة في وضع القراءة فقط إلى أن تشترك في خطة مدفوعة.`;
    case "comped":
      return d === null
        ? "اشتراك العيادة مقدم من فريق مدى دون رسوم."
        : `اشتراك العيادة مقدم من فريق مدى دون رسوم. ابتداءً من ${d} تصبح العيادة في وضع القراءة فقط.`;
    case "active":
      return "الاشتراك نشط وكل مزايا الخطة متاحة.";
    case "past_due":
      return periodEnd === null
        ? "لم يكتمل دفع الاشتراك."
        : `لم يكتمل دفع الاشتراك. تعمل العيادة كالمعتاد، وابتداءً من ${riyadhDateOfMs(instantMs(periodEnd) + 14 * DAY_MS)} تصبح في وضع القراءة فقط إن لم يدفع المبلغ المستحق.`;
    case "read_only":
      return READ_ONLY_MEANING;
    case "cancelled":
      return d === null
        ? "الاشتراك ملغى."
        : `الاشتراك ملغى. تعمل العيادة كالمعتاد، وابتداءً من ${d} تصبح في وضع القراءة فقط.`;
  }
}

/** Seats times the seat price, no VAT (0022 holds the rate at 0), only when a charge is due. */
export function nextChargeText(v: Pick<BillingView, "status" | "seats" | "unitPriceHalalas" | "periodEnd">): string {
  if (v.status !== "active" && v.status !== "past_due") return NO_CHARGE;
  if (v.unitPriceHalalas === null) throw new Error(`A ${v.status} subscription has no seat price`);
  const amount = v.seats * v.unitPriceHalalas;
  if (!Number.isSafeInteger(amount)) throw new Error("The next charge is not a safe integer");
  const text = halalasText(amount);
  if (v.status === "active") return v.periodEnd === null ? NO_CHARGE : `${text} في ${riyadhDateText(v.periodEnd)}`;
  return v.periodEnd === null ? `${text} مستحقة` : `${text} مستحقة منذ ${riyadhDateText(v.periodEnd)}`;
}

const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

function rateText(bp: number): string {
  return bp % 100 === 0 ? toAr(bp / 100) : `${toAr(Math.trunc(bp / 100))}.${toAr(String(bp % 100).padStart(2, "0"))}`;
}

const INVOICE_STYLE =
  "body{font-family:system-ui,sans-serif;max-width:720px;margin:24px auto;padding:0 16px;color:#111}" +
  "h1{font-size:22px}p{margin:6px 0}" +
  "table{width:100%;border-collapse:collapse;margin:16px 0}" +
  "th,td{border:1px solid #999;padding:6px 8px;text-align:right}" +
  "@media print{body{margin:0}}";

/** The invoice as one self-contained Arabic HTML file: no script, no resource, no link. Every database string is escaped. */
export function invoiceHtml(doc: InvoiceDoc): string {
  const d = riyadhDateText;
  const h = halalasText;
  const field = (name: string, text: string) => `<p data-invoice="${name}">${text}</p>`;
  const fields = [
    field("seller", "البائع: مدى"),
    field("number", `رقم الفاتورة: ${toAr(doc.number)}`),
    field("issued", `تاريخ الإصدار: ${d(doc.issuedAt)}`),
    field("clinic", `العيادة: ${esc(doc.clinicName)}`),
    field("period", `الفترة: من ${d(doc.periodStart)} إلى ${d(doc.periodEnd)}`),
  ];
  const rows = doc.lines.map(
    (l) =>
      `<tr data-invoice-line="${l.lineNo}"><td>${esc(l.description)}</td><td>${toAr(l.quantity)}</td><td>${h(l.unitPriceHalalas)}</td><td>${h(l.amountHalalas)}</td></tr>`,
  );
  const totals = [
    field("subtotal", `المجموع قبل الضريبة: ${h(doc.subtotalHalalas)}`),
    field("vat", `ضريبة القيمة المضافة (${rateText(doc.vatRateBasisPoints)}٪): ${h(doc.vatHalalas)}`),
    field("total", `الإجمالي: ${h(doc.totalHalalas)}`),
    field("status", `الحالة: ${INVOICE_STATUS_LABEL[doc.status]}`),
  ];
  if (doc.status === "paid" && doc.paidAt !== null) totals.push(field("paid", `تاريخ الدفع: ${d(doc.paidAt)}`));
  return (
    `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8">` +
    `<title>فاتورة اشتراك مدى رقم ${toAr(doc.number)}</title><style>${INVOICE_STYLE}</style></head><body>` +
    `<h1>فاتورة اشتراك مدى</h1>${fields.join("")}` +
    `<table><thead><tr><th>الوصف</th><th>الكمية</th><th>سعر الوحدة</th><th>المبلغ</th></tr></thead><tbody>${rows.join("")}</tbody></table>` +
    `${totals.join("")}</body></html>`
  );
}

/* ─── Start a paid plan (#138) ───────────────────────────────────────── */

export const CHECKOUT_TITLE = "اختر خطتك";
export const SEATS_LABEL = "عدد المقاعد";
export const PAY_BUTTON = "ادفع وابدأ الاشتراك";

export const CHECKOUT_ERROR = {
  checkout_not_allowed: "لا يمكن بدء خطة مدفوعة في حالة الاشتراك الحالية.",
  payments_unavailable: "الدفع الإلكتروني غير متاح حالياً. تواصل مع فريق مدى.",
  invalid_plan: "هذه الخطة لم تعد متاحة. حدّث الصفحة واختر خطة.",
  other: "تعذّر بدء الدفع. حاول مرة أخرى.",
} as const;

export const CHECKOUT_OUTCOME: Record<CheckoutOutcome, string> = {
  paid: "تم الدفع وأصبح الاشتراك نشطاً.",
  declined: "لم يكتمل الدفع: رُفضت البطاقة. لم يتغير شيء في اشتراكك، ويمكنك المحاولة مرة أخرى.",
  pending: "لم يكتمل الدفع بعد.",
  not_applied: "استلمنا الدفع لكن تعذّر تفعيل الاشتراك تلقائياً. سيتواصل معك فريق مدى.",
  unknown: "لم نجد عملية الدفع هذه.",
};

export const SIMULATOR_TITLE = "محاكاة صفحة الدفع (بيئة الاختبار)";
export const SIMULATE_SUCCEED = "دفع ناجح";
export const SIMULATE_DECLINE = "رفض البطاقة";

/** True only for the five outcome keys (own keys, so `constructor` and the like fail). */
export function isCheckoutOutcome(s: string): s is CheckoutOutcome {
  return Object.hasOwn(CHECKOUT_OUTCOME, s);
}

const BRAND_AR: Record<string, string> = {
  visa: "فيزا",
  mastercard: "ماستركارد",
  mada: "مدى",
  amex: "أمريكان إكسبريس",
};
const BRAND_OTHER = "بطاقة";

/** The saved card as one Arabic line, in Arabic-Indic digits. */
export function cardText(card: SavedCard): string {
  const key = card.brand.trim().toLowerCase();
  const brand = Object.hasOwn(BRAND_AR, key) ? BRAND_AR[key] : BRAND_OTHER;
  const month = toAr(String(card.expMonth).padStart(2, "0"));
  return `${brand} تنتهي بـ ${toAr(card.last4)}، صالحة حتى ${month}/${toAr(card.expYear)}`;
}

export function planOptionText(p: CheckoutPlan): string {
  return `${p.nameAr}، ${halalasText(p.pricePerSeatHalalas)} للمقعد شهرياً`;
}

export function seatsRangeText(min: number, max: number): string {
  return `عدد المقاعد لهذه الخطة من ${toAr(min)} إلى ${toAr(max)}.`;
}

export function monthlyTotalText(h: number): string {
  return `المبلغ الشهري: ${halalasText(h)}`;
}

/* ─── Pay what is due (#140) ─────────────────────────────────────────── */

/** past_due's grace period, in days: the job's own end + 14 days. */
export const GRACE_DAYS = 14;

/**
 * Whole Riyadh calendar days from `now` to the end of the grace period
 * (`end` + 14 days); can be 0 or negative. Same fixed-offset rule as trialDaysLeft.
 */
export function graceDaysLeft(end: Date, now: Date): number {
  const day = (ms: number): number => Math.floor((ms + RIYADH_OFFSET_MS) / DAY_MS);
  return day(end.getTime() + GRACE_DAYS * DAY_MS) - day(now.getTime());
}

export const PAST_DUE_ENDED = "لم يكتمل دفع اشتراك العيادة وانتهت مهلة السداد. ستصبح العيادة في وضع القراءة فقط.";

export function pastDueText(n: number): string {
  return n >= 1 ? `لم يكتمل دفع اشتراك العيادة. الأيام المتبقية قبل وضع القراءة فقط: ${toAr(n)}.` : PAST_DUE_ENDED;
}

export const PAST_DUE_OWNER = "لسداد المبلغ المستحق أو تغيير البطاقة:";
export const PAY_DUE_TITLE = "سداد المبلغ المستحق";
export const PAY_DUE_NOTE =
  "تدفع في صفحة مزوّد الدفع، وتُحفظ البطاقة التي تدفع بها بدلاً من البطاقة الحالية لتجديد الاشتراك القادم.";

export function payDueButtonText(h: number): string {
  return `ادفع ${halalasText(h)}`;
}

export const PAY_DUE_IN_PROGRESS = "جارٍ تحصيل دفعة من البطاقة المحفوظة. حدّث الصفحة بعد دقائق.";

export const PAY_DUE_ERROR = {
  nothing_due: "لا يوجد مبلغ مستحق يمكن دفعه الآن. حدّث الصفحة.",
  payment_in_progress: PAY_DUE_IN_PROGRESS,
  payments_unavailable: CHECKOUT_ERROR.payments_unavailable,
  other: CHECKOUT_ERROR.other,
} as const;

/* ─── Change seats or plan (#141) ────────────────────────────────────── */

export type ChangeOption = CheckoutPlan & { version: number; current: boolean };

export type ScheduledChange = {
  planCode: string;
  planVersion: number;
  nameAr: string;
  seats: number;
  unitPriceHalalas: number;
};

export type PlanChangeView = {
  seats: number;
  periodEnd: string;
  daysLeft: number;
  periodDays: number;
  options: ChangeOption[];
  scheduled: ScheduledChange | null;
};

/**
 * What the owner owes now for the rest of the period (D3): the rise in the
 * monthly amount times the Riyadh days left, over the days in the period,
 * rounded up to the next halala. Throws on anything that is not a whole,
 * in-range, safe number.
 */
export function prorationHalalas(deltaHalalas: number, daysLeft: number, periodDays: number): number {
  if (!Number.isSafeInteger(deltaHalalas) || !Number.isSafeInteger(daysLeft) || !Number.isSafeInteger(periodDays)) {
    throw new Error("The proration inputs are not safe integers");
  }
  if (deltaHalalas < 1 || daysLeft < 1 || daysLeft > periodDays) throw new Error("The proration inputs are out of range");
  const a = deltaHalalas * daysLeft;
  if (!Number.isSafeInteger(a)) throw new Error("The proration product is not a safe integer");
  return a % periodDays === 0 ? a / periodDays : Math.floor(a / periodDays) + 1;
}

/** D2: a seat rise that costs more takes effect now; every other change waits for the renewal. */
export function planChangeKind(
  current: { code: string; seats: number; unitPriceHalalas: number },
  option: ChangeOption,
  seats: number,
): "same" | "now" | "later" {
  if (option.code === current.code && seats === current.seats) return "same";
  const delta = option.pricePerSeatHalalas * seats - current.unitPriceHalalas * current.seats;
  return seats > current.seats && delta > 0 ? "now" : "later";
}

export const CHANGE_TITLE = "تغيير الخطة أو عدد المقاعد";

export function currentPlanOptionText(p: CheckoutPlan): string {
  return `${planOptionText(p)} (خطتك الحالية)`;
}

export const CHANGE_NOW_BUTTON = "ادفع وطبّق التغيير الآن";
export const CHANGE_LATER_BUTTON = "جدولة التغيير عند التجديد";
export const NO_CHANGE = "هذه خطتك وعدد مقاعدك الحاليان.";

export function changeNowText(amountHalalas: number, daysLeft: number, periodDays: number): string {
  return `يُطبَّق التغيير فور نجاح الدفع. المبلغ المستحق الآن عن بقية الفترة الحالية (الأيام المتبقية: ${toAr(daysLeft)} من ${toAr(periodDays)}): ${halalasText(amountHalalas)}`;
}

export function changeLaterText(end: string): string {
  return `يُطبَّق التغيير عند تجديد الاشتراك في ${riyadhDateText(end)}، وتبقى خطتك ومقاعدك الحالية حتى ذلك الحين.`;
}

export function scheduledText(s: ScheduledChange, end: string): string {
  return `تغيير مجدول: ابتداءً من ${riyadhDateText(end)} تصبح الخطة ${s.nameAr} وعدد المقاعد ${toAr(s.seats)}.`;
}

export const UNDO_BUTTON = "إلغاء التغيير المجدول";
export const SCHEDULED_WILL_GO = "أي تغيير جديد يلغي التغيير المجدول الحالي.";

export function seatsOverText(used: number, seats: number): string {
  return `عدد الحسابات النشطة (${toAr(used)}) أكبر من عدد المقاعد الجديد (${toAr(seats)}). لن يُوقَف أي حساب، لكن لن تتمكن من إضافة معالج أو إعادة تفعيل حساب حتى توقف الحسابات الزائدة.`;
}

export const CHANGE_ERROR = {
  change_not_allowed: "لا يمكن تغيير الخطة أو المقاعد في حالة الاشتراك الحالية. حدّث الصفحة.",
  invalid_plan: CHECKOUT_ERROR.invalid_plan,
  seats_out_of_range: "عدد المقاعد خارج حدود هذه الخطة.",
  no_change: NO_CHANGE,
  change_changed: "تغيّر المبلغ أو الخطة منذ فتح الصفحة. حدّث الصفحة وحاول مرة أخرى.",
  nothing_scheduled: "لا يوجد تغيير مجدول. حدّث الصفحة.",
  payments_unavailable: CHECKOUT_ERROR.payments_unavailable,
  other: CHECKOUT_ERROR.other,
} as const;

/* ─── Cancel a subscription (#142) ───────────────────────────────────── */

export type CancelView = { state: "cancellable" | "cancelled"; periodEnd: string };

export const CANCEL_TITLE = "إلغاء الاشتراك";
export const CANCEL_BUTTON = "إلغاء الاشتراك";
export const CANCEL_CONFIRM = "تأكيد إلغاء الاشتراك";
export const CANCEL_BACK = "رجوع";

export function cancelText(end: string): string {
  const d = riyadhDateText;
  return `تعمل العيادة كالمعتاد حتى نهاية الفترة المدفوعة، وابتداءً من ${d(end)} تصبح في وضع القراءة فقط. لا يُحذف شيء، وتبقى كل البيانات متاحة للاطلاع والتصدير. لا تُخصم أي دفعة بعد ذلك، ولا يُسترد مبلغ عن الأيام المتبقية من الفترة الحالية. تُحذف البطاقة المحفوظة عند انتهاء الفترة، ويمكنك التراجع عن الإلغاء قبل ${d(end)}.`;
}

export const UNDO_CANCEL_TITLE = "التراجع عن الإلغاء";
export const UNDO_CANCEL_BUTTON = "التراجع عن الإلغاء";

export function undoCancelText(end: string): string {
  const d = riyadhDateText;
  return `يمكنك التراجع عن الإلغاء قبل ${d(end)}، فيعود الاشتراك نشطاً ويُجدَّد تلقائياً في ${d(end)}.`;
}

export const CANCEL_ERROR = {
  cancel_not_allowed: "لا يمكن إلغاء الاشتراك في حالته الحالية. حدّث الصفحة.",
  payment_in_progress: "لم تكتمل عملية دفع بدأتها لتغيير الخطة أو المقاعد. أكملها أو انتظر ربع ساعة ثم حاول مرة أخرى.",
  undo_not_allowed: "لا يمكن التراجع عن الإلغاء الآن. حدّث الصفحة.",
  payments_unavailable: CHECKOUT_ERROR.payments_unavailable,
  other: CHECKOUT_ERROR.other,
} as const;
