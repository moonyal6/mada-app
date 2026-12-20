import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// T22 of #142 (Cancel a subscription), part 142c-0, written before the
// implementation, in a separate session, from the approved spec (v2). PR 142c-0
// ships it with no app code, so it is red on main by design, until 142c merges.
// No database and no server.
//
// What it does on main, where lib/subscription.ts has no CANCEL_* or
// UNDO_CANCEL_* constants and no `cancelText` or `undoCancelText`: every
// constant is `undefined` against its exact string (the first comparison
// fails), and the first call of `cancelText` throws "is not a function".
//
// The module is imported by a computed path, so `tsc` doesn't resolve the new
// names and typecheck stays green on main. The Arabic strings are copied from
// D12 of the spec as literal characters, and compared literally.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MODULE = path.join(ROOT, "lib", "subscription.ts");

/** E: 2026-03-31T21:00:00Z, which is 1 April in Riyadh. */
const E = "2026-03-31T21:00:00Z";
const E_TEXT = "١ أبريل ٢٠٢٦";

type CancelCopy = {
  CANCEL_TITLE: string;
  CANCEL_BUTTON: string;
  CANCEL_CONFIRM: string;
  CANCEL_BACK: string;
  UNDO_CANCEL_TITLE: string;
  UNDO_CANCEL_BUTTON: string;
  CANCEL_ERROR: Record<string, string>;
  cancelText: (end: string) => string;
  undoCancelText: (end: string) => string;
  riyadhDateText: (iso: string) => string;
};

describe("the cancel copy of lib/subscription.ts (#142)", () => {
  it("T22: every D12 string, and cancelText and undoCancelText at E, equal the spec's text character for character", async () => {
    // On main none of these exists.
    const m = (await import(/* @vite-ignore */ MODULE)) as CancelCopy;

    const strings = {
      CANCEL_TITLE: m.CANCEL_TITLE,
      CANCEL_BUTTON: m.CANCEL_BUTTON,
      CANCEL_CONFIRM: m.CANCEL_CONFIRM,
      CANCEL_BACK: m.CANCEL_BACK,
      UNDO_CANCEL_TITLE: m.UNDO_CANCEL_TITLE,
      UNDO_CANCEL_BUTTON: m.UNDO_CANCEL_BUTTON,
    };
    expect(strings, "the fixed strings").toEqual({
      CANCEL_TITLE: "إلغاء الاشتراك",
      CANCEL_BUTTON: "إلغاء الاشتراك",
      CANCEL_CONFIRM: "تأكيد إلغاء الاشتراك",
      CANCEL_BACK: "رجوع",
      UNDO_CANCEL_TITLE: "التراجع عن الإلغاء",
      UNDO_CANCEL_BUTTON: "التراجع عن الإلغاء",
    });

    expect(m.CANCEL_ERROR, "CANCEL_ERROR").toEqual({
      cancel_not_allowed: "لا يمكن إلغاء الاشتراك في حالته الحالية. حدّث الصفحة.",
      payment_in_progress: "لم تكتمل عملية دفع بدأتها لتغيير الخطة أو المقاعد. أكملها أو انتظر ربع ساعة ثم حاول مرة أخرى.",
      undo_not_allowed: "لا يمكن التراجع عن الإلغاء الآن. حدّث الصفحة.",
      payments_unavailable: "الدفع الإلكتروني غير متاح حالياً. تواصل مع فريق مدى.",
      other: "تعذّر بدء الدفع. حاول مرة أخرى.",
    });

    expect(m.riyadhDateText(E), "the date helper the two functions use").toBe(E_TEXT);
    expect(m.cancelText(E), "cancelText(E)").toBe(
      "تعمل العيادة كالمعتاد حتى نهاية الفترة المدفوعة، وابتداءً من ١ أبريل ٢٠٢٦ تصبح في وضع القراءة فقط. لا يُحذف شيء، وتبقى كل البيانات متاحة للاطلاع والتصدير. لا تُخصم أي دفعة بعد ذلك، ولا يُسترد مبلغ عن الأيام المتبقية من الفترة الحالية. تُحذف البطاقة المحفوظة عند انتهاء الفترة، ويمكنك التراجع عن الإلغاء قبل ١ أبريل ٢٠٢٦.",
    );
    expect(m.undoCancelText(E), "undoCancelText(E)").toBe("يمكنك التراجع عن الإلغاء قبل ١ أبريل ٢٠٢٦، فيعود الاشتراك نشطاً ويُجدَّد تلقائياً في ١ أبريل ٢٠٢٦.");
  });
});
