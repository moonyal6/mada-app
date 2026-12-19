"use client";

import { useEffect, useRef, useState } from "react";
import { apiSend } from "@/lib/api";
import { SIMULATE_DECLINE, SIMULATE_SUCCEED, SIMULATOR_TITLE } from "@/lib/subscription";

type Choice = "succeed" | "decline";

/** The test environment's stand-in for the provider's hosted page (#138). */
export function SimulatedPayer({ paymentId }: { paymentId: string }) {
  const [busy, setBusy] = useState(false);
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

  async function complete(outcome: Choice) {
    if (latch.current) return;
    latch.current = true;
    setBusy(true);
    try {
      await apiSend("/api/payments/simulate", "POST", { action: "complete", paymentId, outcome });
    } catch {
      /* the return page settles from the provider and shows what happened */
    }
    window.location.assign(`/api/subscription/checkout/return?id=${encodeURIComponent(paymentId)}`);
  }

  return (
    <div className="card">
      <h3>{SIMULATOR_TITLE}</h3>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 8 }}>
        <button type="button" className="btn btn-primary" data-simulate="succeed" disabled={busy} onClick={() => complete("succeed")}>
          {SIMULATE_SUCCEED}
        </button>
        <button type="button" className="btn btn-danger" data-simulate="decline" disabled={busy} onClick={() => complete("decline")}>
          {SIMULATE_DECLINE}
        </button>
      </div>
    </div>
  );
}
