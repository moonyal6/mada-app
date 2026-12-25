/**
 * The sign-up screens' rules (#273): the draft kept for the tab, the step and
 * the messages. No server-only import. The code and the terms tick are never
 * stored.
 */
import { normalizeClinicName } from "@/lib/clinicInput";
import { normalizeOwnerName, normalizeSignUpEmail } from "@/lib/signUpInput";

export const SIGN_UP_STORAGE_KEY = "mada_signup";
export const SIGN_UP_CODE_HASH = "#code";

export type SignUpDraft = { email: string; clinicName: string; ownerName: string };

export const EMPTY_DRAFT: SignUpDraft = { email: "", clinicName: "", ownerName: "" };

/** Never throws. Null, bad JSON or a non-object is EMPTY_DRAFT; a non-string field is ""; other keys are dropped. */
export function parseDraft(raw: string | null): SignUpDraft {
  if (raw === null) return EMPTY_DRAFT;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return EMPTY_DRAFT;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return EMPTY_DRAFT;
  const { email, clinicName, ownerName } = value as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  return { email: text(email), clinicName: text(clinicName), ownerName: text(ownerName) };
}

export function detailsError(d: SignUpDraft): "invalid_email" | "invalid_clinic_name" | "invalid_owner_name" | null {
  if (normalizeSignUpEmail(d.email) === null) return "invalid_email";
  if (normalizeClinicName(d.clinicName) === null) return "invalid_clinic_name";
  if (normalizeOwnerName(d.ownerName) === null) return "invalid_owner_name";
  return null;
}

/** "code" only with #code in the URL and details that pass; otherwise "details". */
export function stepFor(hash: string, d: SignUpDraft): "details" | "code" {
  return hash === SIGN_UP_CODE_HASH && detailsError(d) === null ? "code" : "details";
}

const MESSAGES = new Map<string, string>([
  ["invalid_email", "اكتب بريداً إلكترونياً صحيحاً. لا يمكن التسجيل برقم الجوال."],
  ["invalid_clinic_name", "اكتب اسم العيادة، على ألا يزيد على ١٠٠ حرف."],
  ["invalid_owner_name", "اكتب اسمك، على ألا يزيد على ١٠٠ حرف."],
  ["terms_not_accepted", "للمتابعة، وافق على شروط الاستخدام وسياسة الخصوصية."],
  ["invalid_code_format", "الرمز ٨ أرقام. تحقّق منه وأعد المحاولة."],
  ["invalid_code", "الرمز غير صحيح أو انتهت صلاحيته. تحقّق منه أو أرسل رمزاً جديداً. وإن كان لديك حساب بهذا البريد، فسجّل الدخول."],
  ["too_many_attempts", "محاولات خاطئة كثيرة. انتظر ربع ساعة، ثم أرسل رمزاً جديداً."],
  ["terms_outdated", "تغيّرت شروط الاستخدام أو سياسة الخصوصية. حدّث الصفحة، ثم اقرأهما ووافق عليهما."],
  ["too_many_requests", "طلبت رموزاً كثيرة. انتظر ربع ساعة ثم أعد المحاولة."],
  ["sender_unavailable", "تعذّر إرسال الرمز حالياً. حاول لاحقاً."],
]);

const NETWORK = "تعذّر الاتصال. تحقّق من الشبكة وأعد المحاولة.";
const GENERIC = "حدث خطأ. أعد المحاولة.";

/** `error` is the server's code, "terms_not_accepted", or null for a network failure. */
export function signUpMessage(error: string | null): string {
  if (error === null) return NETWORK;
  return MESSAGES.get(error) ?? GENERIC;
}

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** The draft in memory, mirrored to `storage` when it can be. No storage error gets out. */
export function createDraftStore(storage: () => DraftStorage) {
  let cache: SignUpDraft | null = null;
  const listeners = new Set<() => void>();
  return {
    /** The same object until a write or clear. */
    read(): SignUpDraft {
      if (cache === null) {
        let raw: string | null = null;
        try {
          raw = storage().getItem(SIGN_UP_STORAGE_KEY);
        } catch {
          /* blocked storage: memory only */
        }
        cache = parseDraft(raw);
      }
      return cache;
    },
    write(next: SignUpDraft): void {
      cache = { email: next.email, clinicName: next.clinicName, ownerName: next.ownerName };
      try {
        storage().setItem(SIGN_UP_STORAGE_KEY, JSON.stringify(cache));
      } catch {
        /* memory only */
      }
      listeners.forEach((l) => l());
    },
    /** Doesn't notify: a form that is about to leave must not change step. */
    clear(): void {
      cache = EMPTY_DRAFT;
      try {
        storage().removeItem(SIGN_UP_STORAGE_KEY);
      } catch {
        /* nothing stored that can be reached */
      }
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const signUpDraft = createDraftStore(() => window.sessionStorage);
