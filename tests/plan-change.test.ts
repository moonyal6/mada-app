import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// T23 of #141 (Change seats or plan), part 141c-0, written before the
// implementation, in a separate session, from the approved spec (v3). PR 141c-0
// ships it with no app code, so it is red on main by design, until 141c merges.
// No database and no server.
//
// What it does on main, where lib/subscription.ts has no `prorationHalalas`,
// `planChangeKind`, `changeNowText` and the other D14 exports: the first call of
// `prorationHalalas` throws "is not a function", the kind table calls
// `planChangeKind` the same way, and the copy test compares `undefined` with the
// exact strings.
//
// The module is imported by a computed path, so `tsc` doesn't resolve the new
// names and typecheck stays green on main (as past-due.test.ts did for #140).
// The Arabic strings are copied from D14 and T21/T23 byte for byte, as literal
// characters.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MODULE = path.join(ROOT, "lib", "subscription.ts");

type Option = {
  code: string;
  version: number;
  nameAr: string;
  pricePerSeatHalalas: number;
  minSeats: number;
  maxSeats: number;
  current: boolean;
};
type Current = { code: string; seats: number; unitPriceHalalas: number };
type Scheduled = { planCode: string; planVersion: number; nameAr: string; seats: number; unitPriceHalalas: number };

type PlanChange = {
  prorationHalalas: (deltaHalalas: number, daysLeft: number, periodDays: number) => number;
  planChangeKind: (current: Current, option: Option, seats: number) => "same" | "now" | "later";
  CHANGE_TITLE: string;
  currentPlanOptionText: (p: Option) => string;
  CHANGE_NOW_BUTTON: string;
  CHANGE_LATER_BUTTON: string;
  NO_CHANGE: string;
  changeNowText: (amount: number, daysLeft: number, periodDays: number) => string;
  changeLaterText: (end: string) => string;
  scheduledText: (s: Scheduled, end: string) => string;
  UNDO_BUTTON: string;
  SCHEDULED_WILL_GO: string;
  seatsOverText: (used: number, seats: number) => string;
  CHANGE_ERROR: Record<string, string>;
  CHECKOUT_ERROR: Record<string, string>;
};

async function load(): Promise<PlanChange> {
  return (await import(/* @vite-ignore */ MODULE)) as PlanChange;
}

/** The spec's T3 values: [delta, days left, period days, halalas]. */
const GRID: [number, number, number, number][] = [
  [30000, 21, 31, 20323],
  [30000, 22, 31, 21291],
  [30000, 31, 31, 30000],
  [30000, 1, 31, 968],
  [25000, 21, 31, 16936],
  [12000, 21, 31, 8130],
  [30000, 14, 28, 15000],
  [2, 21, 31, 2],
  [1, 1, 31, 1],
  [2147483647, 31, 31, 2147483647],
  [2147483647, 30, 31, 2078209981],
];

/** [label, delta, days, period] for every input that must throw. */
const BAD: [string, number, number, number][] = [
  ["delta 0", 0, 21, 31],
  ["delta -1", -1, 21, 31],
  ["days 0", 30000, 0, 31],
  ["days above the period", 30000, 32, 31],
  ["period 0", 30000, 1, 0],
  ["delta 1.5", 1.5, 21, 31],
  ["days 1.5", 30000, 1.5, 31],
  ["period 31.5", 30000, 21, 31.5],
  ["delta NaN", Number.NaN, 21, 31],
  ["days NaN", 30000, Number.NaN, 31],
  ["period NaN", 30000, 21, Number.NaN],
  ["delta Infinity", Number.POSITIVE_INFINITY, 21, 31],
  ["an unsafe product", 9007199254740991, 2, 2],
];

const CLINIC_NAME = "العيادة";
const INDIVIDUAL_NAME = "الفردي";
const opt = (code: string, nameAr: string, price: number, min: number, max: number, current = false): Option => ({
  code,
  version: code === "clinic" ? 2 : 1,
  nameAr,
  pricePerSeatHalalas: price,
  minSeats: min,
  maxSeats: max,
  current,
});

/** E: 00:00 Riyadh on 1 April 2026. */
const E = "2026-03-31T21:00:00.000Z";

describe("the plan change's proration, kinds and copy (#141)", () => {
  it("T23: prorationHalalas rounds up on T3's values and throws on every bad input, planChangeKind follows D2, and every D14 string is exact, whatever the process time zone", async () => {
    // Done-when 1 and 3. On main lib/subscription.ts has none of these exports.
    const m = await load();

    // The rule, on the spec's values.
    expect(
      Object.fromEntries(GRID.map(([delta, d, D]) => [`${delta},${d},${D}`, m.prorationHalalas(delta, d, D)])),
      "prorationHalalas on T3's values",
    ).toEqual(Object.fromEntries(GRID.map(([delta, d, D, want]) => [`${delta},${d},${D}`, want])));

    // The refusals. Every one is collected, so a missing throw names itself.
    const noThrow: string[] = [];
    for (const [label, delta, d, D] of BAD) {
      try {
        const got = m.prorationHalalas(delta, d, D);
        noThrow.push(`${label}: returned ${String(got)}`);
      } catch {
        // wanted
      }
    }
    expect(noThrow, "the inputs prorationHalalas must throw on").toEqual([]);

    // D2, by the kind table.
    const clinicNow: Current = { code: "clinic", seats: 3, unitPriceHalalas: 15000 };
    const individualNow: Current = { code: "individual", seats: 1, unitPriceHalalas: 20000 };
    const kinds = {
      "same plan, same seats": m.planChangeKind(clinicNow, opt("clinic", CLINIC_NAME, 15000, 2, 10, true), 3),
      "seat add": m.planChangeKind(clinicNow, opt("clinic", CLINIC_NAME, 15000, 2, 10, true), 5),
      "seat add by one": m.planChangeKind(clinicNow, opt("clinic", CLINIC_NAME, 15000, 2, 10, true), 4),
      "seat remove": m.planChangeKind(clinicNow, opt("clinic", CLINIC_NAME, 15000, 2, 10, true), 2),
      "individual to clinic, delta above 0": m.planChangeKind(individualNow, opt("clinic", CLINIC_NAME, 15000, 2, 10), 3),
      "individual to clinic, delta 0": m.planChangeKind(individualNow, opt("clinic", CLINIC_NAME, 10000, 2, 10), 2),
      "individual to clinic, delta below 0": m.planChangeKind(individualNow, opt("clinic", CLINIC_NAME, 9000, 2, 10), 2),
      "clinic to individual, delta below 0": m.planChangeKind(clinicNow, opt("individual", INDIVIDUAL_NAME, 20000, 1, 1), 1),
      "clinic to individual, delta above 0": m.planChangeKind(
        { code: "clinic", seats: 2, unitPriceHalalas: 9000 },
        opt("individual", INDIVIDUAL_NAME, 20000, 1, 1),
        1,
      ),
      "individual, same plan, same seats": m.planChangeKind(individualNow, opt("individual", INDIVIDUAL_NAME, 20000, 1, 1, true), 1),
    };
    expect(kinds, "planChangeKind").toEqual({
      "same plan, same seats": "same",
      "seat add": "now",
      "seat add by one": "now",
      "seat remove": "later",
      "individual to clinic, delta above 0": "now",
      "individual to clinic, delta 0": "later",
      "individual to clinic, delta below 0": "later",
      "clinic to individual, delta below 0": "later",
      "clinic to individual, delta above 0": "later",
      "individual, same plan, same seats": "same",
    });

    // The copy, exactly (D14) and under three process time zones.
    const scheduled: Scheduled = { planCode: "clinic", planVersion: 2, nameAr: CLINIC_NAME, seats: 2, unitPriceHalalas: 15000 };
    const copy = () => ({
      CHANGE_TITLE: m.CHANGE_TITLE,
      "currentPlanOptionText(clinic v2)": m.currentPlanOptionText(opt("clinic", CLINIC_NAME, 15000, 2, 10, true)),
      CHANGE_NOW_BUTTON: m.CHANGE_NOW_BUTTON,
      CHANGE_LATER_BUTTON: m.CHANGE_LATER_BUTTON,
      NO_CHANGE: m.NO_CHANGE,
      "changeNowText(20323,21,31)": m.changeNowText(20323, 21, 31),
      "changeNowText(30000,31,31)": m.changeNowText(30000, 31, 31),
      "changeLaterText(E)": m.changeLaterText(E),
      "scheduledText(clinic 2, E)": m.scheduledText(scheduled, E),
      UNDO_BUTTON: m.UNDO_BUTTON,
      SCHEDULED_WILL_GO: m.SCHEDULED_WILL_GO,
      "seatsOverText(3,2)": m.seatsOverText(3, 2),
      "seatsOverText(12,10)": m.seatsOverText(12, 10),
    });
    const WANTED_COPY = {
      CHANGE_TITLE: "تغيير الخطة أو عدد المقاعد",
      "currentPlanOptionText(clinic v2)": "العيادة، ١٥٠.٠٠ ر.س للمقعد شهرياً (خطتك الحالية)",
      CHANGE_NOW_BUTTON: "ادفع وطبّق التغيير الآن",
      CHANGE_LATER_BUTTON: "جدولة التغيير عند التجديد",
      NO_CHANGE: "هذه خطتك وعدد مقاعدك الحاليان.",
      "changeNowText(20323,21,31)":
        "يُطبَّق التغيير فور نجاح الدفع. المبلغ المستحق الآن عن بقية الفترة الحالية (الأيام المتبقية: ٢١ من ٣١): ٢٠٣.٢٣ ر.س",
      "changeNowText(30000,31,31)":
        "يُطبَّق التغيير فور نجاح الدفع. المبلغ المستحق الآن عن بقية الفترة الحالية (الأيام المتبقية: ٣١ من ٣١): ٣٠٠.٠٠ ر.س",
      "changeLaterText(E)": "يُطبَّق التغيير عند تجديد الاشتراك في ١ أبريل ٢٠٢٦، وتبقى خطتك ومقاعدك الحالية حتى ذلك الحين.",
      "scheduledText(clinic 2, E)": "تغيير مجدول: ابتداءً من ١ أبريل ٢٠٢٦ تصبح الخطة العيادة وعدد المقاعد ٢.",
      UNDO_BUTTON: "إلغاء التغيير المجدول",
      SCHEDULED_WILL_GO: "أي تغيير جديد يلغي التغيير المجدول الحالي.",
      "seatsOverText(3,2)":
        "عدد الحسابات النشطة (٣) أكبر من عدد المقاعد الجديد (٢). لن يُوقَف أي حساب، لكن لن تتمكن من إضافة معالج أو إعادة تفعيل حساب حتى توقف الحسابات الزائدة.",
      "seatsOverText(12,10)":
        "عدد الحسابات النشطة (١٢) أكبر من عدد المقاعد الجديد (١٠). لن يُوقَف أي حساب، لكن لن تتمكن من إضافة معالج أو إعادة تفعيل حساب حتى توقف الحسابات الزائدة.",
    };
    expect(copy(), "the copy with the process's own time zone").toEqual(WANTED_COPY);

    const original = process.env.TZ;
    try {
      for (const tz of ["UTC", "Asia/Riyadh", "America/New_York"]) {
        process.env.TZ = tz;
        expect(copy(), `the copy with process.env.TZ = ${tz}`).toEqual(WANTED_COPY);
      }
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }

    // CHANGE_ERROR: the eight keys and their texts, the shared ones by reference to #138's.
    expect(Object.keys(m.CHANGE_ERROR ?? {}).sort(), "CHANGE_ERROR keys").toEqual(
      ["change_changed", "change_not_allowed", "invalid_plan", "no_change", "nothing_scheduled", "other", "payments_unavailable", "seats_out_of_range"].sort(),
    );
    expect(
      {
        change_not_allowed: m.CHANGE_ERROR?.change_not_allowed,
        invalid_plan: m.CHANGE_ERROR?.invalid_plan,
        seats_out_of_range: m.CHANGE_ERROR?.seats_out_of_range,
        no_change: m.CHANGE_ERROR?.no_change,
        change_changed: m.CHANGE_ERROR?.change_changed,
        nothing_scheduled: m.CHANGE_ERROR?.nothing_scheduled,
        payments_unavailable: m.CHANGE_ERROR?.payments_unavailable,
        other: m.CHANGE_ERROR?.other,
      },
      "CHANGE_ERROR texts",
    ).toEqual({
      change_not_allowed: "لا يمكن تغيير الخطة أو المقاعد في حالة الاشتراك الحالية. حدّث الصفحة.",
      invalid_plan: m.CHECKOUT_ERROR.invalid_plan,
      seats_out_of_range: "عدد المقاعد خارج حدود هذه الخطة.",
      no_change: "هذه خطتك وعدد مقاعدك الحاليان.",
      change_changed: "تغيّر المبلغ أو الخطة منذ فتح الصفحة. حدّث الصفحة وحاول مرة أخرى.",
      nothing_scheduled: "لا يوجد تغيير مجدول. حدّث الصفحة.",
      payments_unavailable: m.CHECKOUT_ERROR.payments_unavailable,
      other: m.CHECKOUT_ERROR.other,
    });
    expect(
      {
        invalid_plan: m.CHECKOUT_ERROR.invalid_plan,
        payments_unavailable: m.CHECKOUT_ERROR.payments_unavailable,
        other: m.CHECKOUT_ERROR.other,
      },
      "#138's texts the change copy reuses are unchanged",
    ).toEqual({
      invalid_plan: "هذه الخطة لم تعد متاحة. حدّث الصفحة واختر خطة.",
      payments_unavailable: "الدفع الإلكتروني غير متاح حالياً. تواصل مع فريق مدى.",
      other: "تعذّر بدء الدفع. حاول مرة أخرى.",
    });
  });
});
