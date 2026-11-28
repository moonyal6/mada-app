"use client";

import { useState } from "react";
import Link from "next/link";
import { ApiError, apiSend } from "@/lib/api";
import { BrandMark } from "@/components/BrandMark";

/**
 * Sign-out (#46, D10): a confirm button that posts to the route, then a full
 * navigation to sign-in. The route answers 200 whether or not anyone was
 * signed in.
 */
export function SignOutForm() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const signOut = async () => {
    setBusy(true);
    setError("");
    try {
      await apiSend("/api/auth/signout", "POST");
    } catch (e) {
      setError(e instanceof ApiError ? "حدث خطأ. أعد المحاولة." : "تعذّر الاتصال. تحقّق من الشبكة وأعد المحاولة.");
      setBusy(false);
      return;
    }
    window.location.assign("/signin");
  };

  return (
    <div className="pt-wrap">
      <div className="pt-card" style={{ marginTop: 40 }}>
        <div style={{ display: "flex", justifyContent: "center", marginBottom: 10 }}>
          <BrandMark size={40} />
        </div>
        <div>تسجيل الخروج</div>
        <p className="sub">هل تريد تسجيل الخروج من هذا الجهاز؟</p>
        {error && (
          <p role="alert" style={{ color: "var(--danger)", fontSize: 13, marginBottom: 10 }}>
            {error}
          </p>
        )}
        <button type="button" className="btn btn-primary btn-block" onClick={() => void signOut()} disabled={busy}>
          تسجيل الخروج
        </button>
        <div style={{ textAlign: "center", marginTop: 12 }}>
          <Link
            href="/dashboard"
            prefetch={false}
            style={{ color: "var(--brand)", fontSize: 13, fontWeight: 600 }}
          >
            العودة
          </Link>
        </div>
      </div>
    </div>
  );
}
