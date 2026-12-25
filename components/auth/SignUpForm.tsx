"use client";

import Link from "next/link";
import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { ApiError, apiSend } from "@/lib/api";
import {
  EMPTY_DRAFT,
  SIGN_UP_CODE_HASH,
  detailsError,
  signUpDraft,
  signUpMessage,
  stepFor,
  type SignUpDraft,
} from "@/lib/signUpFlow";
import { TERMS_VERSION } from "@/lib/terms";
import { BrandMark } from "@/components/BrandMark";

type Step = "details" | "code";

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

/* Module level, so every subscription and snapshot function is stable. */
const hashListeners = new Set<() => void>();

function subscribeHash(listener: () => void): () => void {
  hashListeners.add(listener);
  window.addEventListener("popstate", listener);
  window.addEventListener("hashchange", listener);
  return () => {
    hashListeners.delete(listener);
    window.removeEventListener("popstate", listener);
    window.removeEventListener("hashchange", listener);
  };
}
const readHash = () => window.location.hash;
const serverHash = () => "";
const serverDraft = () => EMPTY_DRAFT;

/** Moves between the steps. Next's patched history methods fire no event, so notify here. */
function goTo(step: Step): void {
  if (window.location.pathname !== "/signup") return;
  if (step === "details") window.history.replaceState(null, "", "/signup");
  else if (window.location.hash !== SIGN_UP_CODE_HASH) window.history.pushState(null, "", SIGN_UP_CODE_HASH);
  hashListeners.forEach((l) => l());
}

/**
 * Clinic sign-up (#273): details, then the emailed code with the terms. The
 * details are kept for the tab, the step is the URL's hash, and the code and
 * the terms tick are component state only. Nothing typed goes into a URL.
 */
export function SignUpForm() {
  const draft = useSyncExternalStore(signUpDraft.subscribe, signUpDraft.read, serverDraft);
  const hash = useSyncExternalStore(subscribeHash, readHash, serverHash);
  const step = stepFor(hash, draft);

  const [code, setCode] = useState("");
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ step: Step; reason: string | null } | null>(null);
  const [resent, setResent] = useState(false);
  const clinicRef = useRef<HTMLInputElement>(null);
  const ownerRef = useRef<HTMLInputElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) window.location.reload();
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);

  // What was typed before hydration is in the inputs but not in the draft, and
  // the next render would erase it. Take it over once.
  useEffect(() => {
    const stored = signUpDraft.read();
    const next = {
      email: emailRef.current?.value || stored.email,
      clinicName: clinicRef.current?.value || stored.clinicName,
      ownerName: ownerRef.current?.value || stored.ownerName,
    };
    if (next.email !== stored.email || next.clinicName !== stored.clinicName || next.ownerName !== stored.ownerName) {
      signUpDraft.write(next);
    }
  }, []);

  const change = (field: keyof SignUpDraft, value: string) => {
    // A #code left without valid details would flip the step in mid-typing.
    if (window.location.hash === SIGN_UP_CODE_HASH) goTo("details");
    signUpDraft.write({ ...signUpDraft.read(), [field]: value });
  };

  const reasonOf = (e: unknown) => (e instanceof ApiError ? e.code : null);

  /** From the details step, or a resend from the code step. */
  const sendCode = async (from: Step) => {
    setResent(false);
    const { email } = signUpDraft.read();
    const invalid = from === "details" ? detailsError(signUpDraft.read()) : null;
    if (invalid) {
      setError({ step: "details", reason: invalid });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await apiSend("/api/auth/signup/code", "POST", { email });
      setCode("");
      if (from === "details") goTo("code");
      else setResent(true);
    } catch (e) {
      setError({ step: from, reason: reasonOf(e) });
    } finally {
      setBusy(false);
    }
  };

  const complete = async () => {
    setResent(false);
    if (!accepted) {
      setError({ step: "code", reason: "terms_not_accepted" });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await apiSend("/api/auth/signup", "POST", { ...signUpDraft.read(), code, termsVersion: TERMS_VERSION });
    } catch (e) {
      const reason = reasonOf(e);
      const details = reason === "invalid_email" || reason === "invalid_clinic_name" || reason === "invalid_owner_name";
      setError({ step: details ? "details" : "code", reason });
      if (details) goTo("details");
      setBusy(false);
      return;
    }
    // No state change after this: a render would read the empty draft and show the details step.
    signUpDraft.clear();
    window.location.replace("/dashboard");
  };

  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busy) return;
    if (step === "details") void sendCode("details");
    else void complete();
  };

  const shown = error && error.step === step ? error : null;
  const outdated = step === "code" && shown?.reason === "terms_outdated";
  return (
    <div className="pt-wrap">
      <div className="pt-card" style={{ marginTop: 40 }}>
        <div style={{ display: "flex", justifyContent: "center", marginBottom: 10 }}>
          <BrandMark size={40} />
        </div>
        <h2>إنشاء حساب العيادة</h2>
        <form method="post" onSubmit={onSubmit} noValidate>
          {step === "details" ? (
            <div key="details">
              <p className="sub">اكتب بيانات عيادتك، ثم نرسل رمزاً إلى بريدك الإلكتروني.</p>
              <div className="field">
                <label htmlFor="signup-clinic">اسم العيادة</label>
                <input
                  id="signup-clinic"
                  ref={clinicRef}
                  type="text"
                  autoComplete="organization"
                  readOnly={busy}
                  value={draft.clinicName}
                  onChange={(e) => change("clinicName", e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="signup-owner">اسمك</label>
                <input
                  id="signup-owner"
                  ref={ownerRef}
                  type="text"
                  autoComplete="name"
                  readOnly={busy}
                  value={draft.ownerName}
                  onChange={(e) => change("ownerName", e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="signup-email">البريد الإلكتروني</label>
                <input
                  id="signup-email"
                  ref={emailRef}
                  type="text"
                  dir="ltr"
                  inputMode="email"
                  autoComplete="email"
                  readOnly={busy}
                  value={draft.email}
                  onChange={(e) => change("email", e.target.value)}
                />
              </div>
            </div>
          ) : (
            <div key="code">
              <p className="sub">
                أرسلنا رمزاً من ٨ أرقام إلى <span dir="ltr">{draft.email}</span>. يصلح لمدة ١٠ دقائق. إن لم يصلك، تحقّق من البريد غير المرغوب فيه أو أرسل رمزاً جديداً.
              </p>
              <div className="field">
                <label htmlFor="signup-code">رمز التحقّق</label>
                <input
                  id="signup-code"
                  type="text"
                  dir="ltr"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                />
              </div>
              <div style={{ display: "flex", alignItems: "flex-start", gap: 8, marginBottom: 14 }}>
                <input
                  id="signup-terms"
                  type="checkbox"
                  checked={accepted}
                  onChange={(e) => setAccepted(e.target.checked)}
                  style={{ width: 18, height: 18, flexShrink: 0, marginTop: 2 }}
                />
                <label htmlFor="signup-terms" style={{ fontSize: 13 }}>
                  قرأتُ شروط الاستخدام وسياسة الخصوصية وأوافق عليهما.
                </label>
              </div>
            </div>
          )}
          {shown && (
            <p role="alert" style={{ color: "var(--danger)", fontSize: 13, marginBottom: 10 }}>
              {signUpMessage(shown.reason)}
            </p>
          )}
          {step === "code" && resent && (
            <p role="status" className="sub">
              أرسلنا رمزاً جديداً. الرمز السابق لم يعد يصلح.
            </p>
          )}
          {outdated ? (
            <button key="reload" type="button" className="btn btn-primary btn-block" onClick={() => window.location.reload()}>
              تحديث الصفحة
            </button>
          ) : (
            <button key="submit" type="submit" className="btn btn-primary btn-block" disabled={busy}>
              {step === "details" ? "إرسال الرمز" : "إنشاء العيادة"}
            </button>
          )}
        </form>
        {step === "code" && (
          <div style={{ display: "flex", justifyContent: "space-between", gap: 12, marginTop: 12 }}>
            <button type="button" style={linkStyle} onClick={() => void sendCode("code")} disabled={busy}>
              إرسال رمز جديد
            </button>
            <button type="button" style={linkStyle} onClick={() => goTo("details")} disabled={busy}>
              تعديل البيانات
            </button>
          </div>
        )}
        <p className="pt-note">
          لديك حساب؟{" "}
          <Link href="/signin" prefetch={false} style={linkStyle}>
            تسجيل الدخول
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
