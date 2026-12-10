import { ApiError } from "@/lib/api";

/**
 * What the patient and session screens say when the server refused to open a
 * patient's data because the open could not be recorded (#111). The patient
 * may well exist, so the screens must not say "not found".
 */
export const OPEN_REFUSED = "تعذّر فتح بيانات المريض الآن. حاول مرة أخرى بعد قليل.";

/** The server's refusal of an open it could not record: 503 access_not_recorded. */
export function isOpenRefused(e: unknown): boolean {
  return e instanceof ApiError && e.status === 503 && e.code === "access_not_recorded";
}
