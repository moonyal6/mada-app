"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { ApiError, apiSend } from "@/lib/api";
import { signUpDraft } from "@/lib/signUpFlow";
import { BrandMark } from "@/components/BrandMark";

/** The server's error codes, in Arabic (#46, D11). No client-side validation. */
const MESSAGES: Record<string, string> = {
  invalid_identifier: "تحقّق من الرقم أو البريد: اكتب رقم الجوال مع رمز الدولة، أو بريداً إلكترونياً صحيحاً.",
  invalid_code_format: "الرمز ٨ أرقام. تحقّق منه وأعد المحاولة.",
  invalid_code: "الرمز غير صحيح أو انتهت صلاحيته.",
  too_many_requests: "طلبات كثيرة. انتظر قليلاً ثم أعد المحاولة.",
  too_many_attempts: "محاولات خاطئة كثيرة. انتظر قليلاً ثم أعد المحاولة.",
  sender_unavailable: "تعذّر إرسال الرمز حالياً. حاول لاحقاً.",
};

const NETWORK = "تعذّر الاتصال. تحقّق من الشبكة وأعد المحاولة.";
const GENERIC = "حدث خطأ. أعد المحاولة.";

function messageFor(e: unknown): string {
  if (e instanceof ApiError) return MESSAGES[e.code] ?? GENERIC;
  return NETWORK;
}

const linkStyle = {
  background: "none",
  border: "none",
  padding: 0,
  color: "var(--brand)",
  fontSize: 13,
  fontWeight: 600,
  cursor: "pointer",
} as const;

const legalLinkStyle = { color: "var(--brand)", display: "inline-block", padding: "6px 4px" } as const;

/**
 * Sign-in in two steps held in client state (#46, D10): the identifier never
 * appears in a URL. On a correct code, a full navigation to the dashboard,
 * so server components read the new cookie.
 */
export function SignInForm() {
  const [step, setStep] = useState<"identifier" | "code">("identifier");
  const [identifier, setIdentifier] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const requestCode = async () => {
    setBusy(true);
    setError("");
    try {
      await apiSend("/api/auth/code", "POST", { identifier });
      setCode("");
      setStep("code");
    } catch (e) {
      setError(messageFor(e));
    } finally {
      setBusy(false);
    }
  };

  const checkCode = async () => {
    setBusy(true);
    setError("");
    try {
      await apiSend("/api/auth/code/check", "POST", { identifier, code });
    } catch (e) {
      setError(messageFor(e));
      setBusy(false);
      return;
    }
    signUpDraft.clear();
    window.location.assign("/dashboard");
  };

  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busy) return;
    if (step === "identifier") void requestCode();
    else void checkCode();
  };

  const changeIdentifier = () => {
    setError("");
    setCode("");
    setStep("identifier");
  };

  return (
    <div className="pt-wrap">
      <div className="pt-card" style={{ marginTop: 40 }}>
        <div style={{ display: "flex", justifyContent: "center", marginBottom: 10 }}>
          <BrandMark size={40} />
        </div>
        <h2>تسجيل الدخول</h2>
        <form method="post" onSubmit={onSubmit} noValidate>
          {step === "identifier" ? (
            <>
              <div className="field">
                <label htmlFor="signin-identifier">رقم الجوال أو البريد الإلكتروني</label>
                <input
                  id="signin-identifier"
                  type="text"
                  dir="ltr"
                  autoComplete="username"
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                />
              </div>
              <p className="sub">
                اكتب رقم الجوال مع رمز الدولة (يبدأ بـ <span dir="ltr">+966</span>) أو بريدك الإلكتروني.
              </p>
            </>
          ) : (
            <>
              <p className="sub">
                إن كان <span dir="ltr">{identifier}</span> مسجّلاً لدينا، فسيصلك رمز من ٨ أرقام.
              </p>
              <div className="field">
                <label htmlFor="signin-code">رمز الدخول</label>
                <input
                  id="signin-code"
                  type="text"
                  dir="ltr"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                />
              </div>
            </>
          )}
          {error && (
            <p role="alert" style={{ color: "var(--danger)", fontSize: 13, marginBottom: 10 }}>
              {error}
            </p>
          )}
          <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
            {step === "identifier" ? "إرسال الرمز" : "دخول"}
          </button>
        </form>
        {step === "code" && (
          <div style={{ display: "flex", justifyContent: "space-between", gap: 12, marginTop: 12 }}>
            <button type="button" style={linkStyle} onClick={() => void requestCode()} disabled={busy}>
              إرسال رمز جديد
            </button>
            <button type="button" style={linkStyle} onClick={changeIdentifier} disabled={busy}>
              تغيير الرقم أو البريد
            </button>
          </div>
        )}
        <p className="pt-note">
          ليس لديك حساب؟{" "}
          <Link href="/signup" prefetch={false} style={linkStyle}>
            إنشاء حساب لعيادتك
          </Link>
        </p>
        <p className="pt-note">
          <a href="/terms" target="_blank" rel="noopener" style={legalLinkStyle}>
            شروط الاستخدام
          </a>
          {" · "}
          <a href="/privacy" target="_blank" rel="noopener" style={legalLinkStyle}>
            سياسة الخصوصية
          </a>
        </p>
      </div>
    </div>
  );
}
