"use client";

import { useEffect, useRef, useState } from "react";
import { ApiError, apiSend } from "@/lib/api";
import { PAY_DUE_ERROR, PAY_DUE_NOTE, PAY_DUE_TITLE, payDueButtonText } from "@/lib/subscription";

function errorText(code: string): string {
  return Object.hasOwn(PAY_DUE_ERROR, code) ? PAY_DUE_ERROR[code as keyof typeof PAY_DUE_ERROR] : PAY_DUE_ERROR.other;
}

export function PayDueForm({ amountHalalas }: { amountHalalas: number }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latch = useRef(false);
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) {
        latch.current = false;
        setBusy(false);
      }
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);
  async function pay() {
    if (latch.current) return;
    latch.current = true;
    setBusy(true);
    setError(null);
    try {
      const res = await apiSend<{ redirectUrl: string }>("/api/subscription/pay", "POST", {});
      window.location.assign(res.redirectUrl);
    } catch (e) {
      setError(errorText(e instanceof ApiError ? e.code : "other"));
      latch.current = false;
      setBusy(false);
    }
  }
  return (
    <div className="card" data-pay-due>
      <h3>{PAY_DUE_TITLE}</h3>
      <p data-pay-due-note>{PAY_DUE_NOTE}</p>
      {error === null ? null : (
        <p data-pay-due-error role="alert" style={{ color: "var(--danger)" }}>
          {error}
        </p>
      )}
      <button type="button" data-pay-due-button className="btn btn-primary btn-block" disabled={busy} onClick={pay}>
        {payDueButtonText(amountHalalas)}
      </button>
    </div>
  );
}
