import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// T27 of #140 (Failed payments: retries, grace and recovery), part 140c-0,
// written before the implementation, in a separate session, from the approved
// spec (v3.1). PR 140c-0 ships it with no app code, so it is red on main by
// design, until 140c merges. No database and no server.
//
// What it does on main, where lib/subscription.ts has no `graceDaysLeft`,
// `pastDueText` or the new constants: the first call of `graceDaysLeft` throws
// "is not a function" (T27's days), and the copy test compares `undefined` with
// the exact strings.
//
// The module is imported by a computed path, so `tsc` doesn't resolve the new
// names and typecheck stays green on main. The Arabic strings are copied from
// the spec byte for byte, as literal characters.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MODULE = path.join(ROOT, "lib", "subscription.ts");

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** E: 00:00 Riyadh on 2026-03-01, which is 2026-02-28T21:00:00Z. */
const E = Date.parse("2026-02-28T21:00:00Z");

type PastDue = {
  graceDaysLeft: (end: Date, now: Date) => number;
  pastDueText: (n: number) => string;
  PAST_DUE_ENDED: string;
  PAST_DUE_OWNER: string;
  PAY_DUE_TITLE: string;
  PAY_DUE_NOTE: string;
  PAY_DUE_IN_PROGRESS: string;
  PAY_DUE_ERROR: Record<string, string>;
  payDueButtonText: (h: number) => string;
  GRACE_DAYS: number;
  CHECKOUT_ERROR: Record<string, string>;
};

async function load(): Promise<PastDue> {
  return (await import(/* @vite-ignore */ MODULE)) as PastDue;
}

/** [label, now as epoch ms, the count]. The first four are the spec's; the rest are the boundaries around them. */
const CASES: [string, number, number][] = [
  ["E + 1 h", E + HOUR, 14],
  ["E + 13 d 23 h", E + 13 * DAY + 23 * HOUR, 1],
  ["E + 14 d", E + 14 * DAY, 0],
  ["E + 15 d", E + 15 * DAY, -1],
  ["E", E, 14],
  ["E - 1 ms", E - 1, 15],
  ["E + 14 d - 1 ms", E + 14 * DAY - 1, 1],
];

/** The counts for every case, by the module's function. */
const counts = (m: PastDue) => Object.fromEntries(CASES.map(([label, now]) => [label, m.graceDaysLeft(new Date(E), new Date(now))]));
const WANTED = Object.fromEntries(CASES.map(([label, , n]) => [label, n]));

describe("the past-due banner's days left and its copy (#140)", () => {
  it("T27: graceDaysLeft counts Riyadh calendar dates to the end plus 14 days (14 an hour after the end, 1 the day before the cutoff, 0 at it, -1 after) whatever the process time zone, and pastDueText and the new constants are the exact Arabic strings", async () => {
    // Done-when 1.
    const m = await load();

    expect(counts(m), "graceDaysLeft(E, now) with the process's own time zone").toEqual(WANTED);

    const original = process.env.TZ;
    try {
      for (const tz of ["UTC", "Asia/Riyadh", "America/New_York"]) {
        process.env.TZ = tz;
        expect(counts(m), `graceDaysLeft(E, now) with process.env.TZ = ${tz}`).toEqual(WANTED);
      }
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }

    expect(
      {
        GRACE_DAYS: m.GRACE_DAYS,
        "pastDueText(14)": m.pastDueText(14),
        "pastDueText(1)": m.pastDueText(1),
        "pastDueText(0)": m.pastDueText(0),
        "pastDueText(-3)": m.pastDueText(-3),
        PAST_DUE_ENDED: m.PAST_DUE_ENDED,
        PAST_DUE_OWNER: m.PAST_DUE_OWNER,
        PAY_DUE_TITLE: m.PAY_DUE_TITLE,
        PAY_DUE_NOTE: m.PAY_DUE_NOTE,
        "payDueButtonText(29900)": m.payDueButtonText(29900),
        PAY_DUE_IN_PROGRESS: m.PAY_DUE_IN_PROGRESS,
        "PAY_DUE_ERROR keys": Object.keys(m.PAY_DUE_ERROR ?? {}).sort(),
        "PAY_DUE_ERROR.nothing_due": m.PAY_DUE_ERROR?.nothing_due,
        "PAY_DUE_ERROR.payment_in_progress": m.PAY_DUE_ERROR?.payment_in_progress,
        "PAY_DUE_ERROR.payments_unavailable": m.PAY_DUE_ERROR?.payments_unavailable,
        "PAY_DUE_ERROR.other": m.PAY_DUE_ERROR?.other,
      },
      "the copy",
    ).toEqual({
      GRACE_DAYS: 14,
      "pastDueText(14)": "لم يكتمل دفع اشتراك العيادة. الأيام المتبقية قبل وضع القراءة فقط: ١٤.",
      "pastDueText(1)": "لم يكتمل دفع اشتراك العيادة. الأيام المتبقية قبل وضع القراءة فقط: ١.",
      "pastDueText(0)": "لم يكتمل دفع اشتراك العيادة وانتهت مهلة السداد. ستصبح العيادة في وضع القراءة فقط.",
      "pastDueText(-3)": "لم يكتمل دفع اشتراك العيادة وانتهت مهلة السداد. ستصبح العيادة في وضع القراءة فقط.",
      PAST_DUE_ENDED: "لم يكتمل دفع اشتراك العيادة وانتهت مهلة السداد. ستصبح العيادة في وضع القراءة فقط.",
      PAST_DUE_OWNER: "لسداد المبلغ المستحق أو تغيير البطاقة:",
      PAY_DUE_TITLE: "سداد المبلغ المستحق",
      PAY_DUE_NOTE: "تدفع في صفحة مزوّد الدفع، وتُحفظ البطاقة التي تدفع بها بدلاً من البطاقة الحالية لتجديد الاشتراك القادم.",
      "payDueButtonText(29900)": "ادفع ٢٩٩.٠٠ ر.س",
      PAY_DUE_IN_PROGRESS: "جارٍ تحصيل دفعة من البطاقة المحفوظة. حدّث الصفحة بعد دقائق.",
      "PAY_DUE_ERROR keys": ["nothing_due", "other", "payment_in_progress", "payments_unavailable"],
      "PAY_DUE_ERROR.nothing_due": "لا يوجد مبلغ مستحق يمكن دفعه الآن. حدّث الصفحة.",
      "PAY_DUE_ERROR.payment_in_progress": "جارٍ تحصيل دفعة من البطاقة المحفوظة. حدّث الصفحة بعد دقائق.",
      "PAY_DUE_ERROR.payments_unavailable": m.CHECKOUT_ERROR.payments_unavailable,
      "PAY_DUE_ERROR.other": m.CHECKOUT_ERROR.other,
    });
  });
});
