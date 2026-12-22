/**
 * Report allowance (#144): the code, the sentence and the check shared by the
 * server answer and the report screen. No imports and no directive, so both
 * sides can use it.
 */
export const REPORT_ALLOWANCE_CODE = "report_allowance_used";

export const REPORT_ALLOWANCE_USED = "نفد عدد التقارير المتاح في خطة العيادة لهذه الفترة. يبدأ العد من جديد مع الفترة القادمة، ويمكن لمالك العيادة تغيير الخطة من صفحة الاشتراك.";

/** True for an API error that is the report-allowance refusal (403 with its code). */
export function isReportAllowanceUsed(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const x = e as { status?: unknown; code?: unknown };
  return x.status === 403 && x.code === REPORT_ALLOWANCE_CODE;
}
