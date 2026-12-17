/**
 * Read-only mode (#131): the code, the sentences and the check shared by the
 * server gate and the screens. No imports and no directive, so both sides can
 * use it.
 */
export const READ_ONLY_CODE = "clinic_read_only";

export const REFUSED = "لا يمكن تنفيذ هذا الإجراء لأن العيادة في وضع القراءة فقط.";

export const BANNER =
  "العيادة في وضع القراءة فقط لأن اشتراكها غير نشط. كل البيانات متاحة للاطلاع ويمكن إكمال الجلسات المفتوحة، لكن لا يمكن إضافة مرضى أو جلسات أو معالجين جدد ولا استخدام الذكاء الاصطناعي.";

export const OWNER = "لإعادة تفعيل الاشتراك تواصل مع فريق مدى.";

/** True for an API error that is the read-only refusal (403 with its code). */
export function isReadOnlyRefused(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const x = e as { status?: unknown; code?: unknown };
  return x.status === 403 && x.code === READ_ONLY_CODE;
}
