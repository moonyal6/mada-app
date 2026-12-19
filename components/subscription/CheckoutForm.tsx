"use client";

import { useEffect, useRef, useState } from "react";
import { ApiError, apiSend } from "@/lib/api";
import {
  CHECKOUT_ERROR,
  CHECKOUT_TITLE,
  PAY_BUTTON,
  SEATS_LABEL,
  monthlyTotalText,
  planOptionText,
  seatsRangeText,
  type CheckoutPlan,
} from "@/lib/subscription";

type ErrorKey = keyof typeof CHECKOUT_ERROR;

function errorText(code: string): string {
  return Object.hasOwn(CHECKOUT_ERROR, code) ? CHECKOUT_ERROR[code as ErrorKey] : CHECKOUT_ERROR.other;
}

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

/** Choose a plan and a seat count, then pay on the provider's page (#138). */
export function CheckoutForm({ plans }: { plans: CheckoutPlan[] }) {
  const [code, setCode] = useState(plans[0].code);
  const [seats, setSeats] = useState(plans[0].minSeats);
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

  const plan = plans.find((p) => p.code === code) ?? plans[0];
  const valid = Number.isSafeInteger(seats) && seats >= plan.minSeats && seats <= plan.maxSeats;

  function choose(p: CheckoutPlan) {
    setCode(p.code);
    setSeats(clamp(seats, p.minSeats, p.maxSeats));
  }

  async function pay() {
    if (latch.current || !valid) return;
    latch.current = true;
    setBusy(true);
    setError(null);
    try {
      const res = await apiSend<{ redirectUrl: string }>("/api/subscription/checkout", "POST", { planCode: plan.code, seats });
      window.location.assign(res.redirectUrl);
    } catch (e) {
      setError(errorText(e instanceof ApiError ? e.code : "other"));
      latch.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="card">
      <h3>{CHECKOUT_TITLE}</h3>
      <div role="radiogroup" aria-label={CHECKOUT_TITLE} style={{ display: "flex", flexDirection: "column", gap: 8, margin: "10px 0 14px" }}>
        {plans.map((p) => (
          <label key={p.code} style={{ display: "flex", alignItems: "center", gap: 8, lineHeight: 1.6 }}>
            <input
              type="radio"
              name="plan"
              data-plan={p.code}
              checked={p.code === plan.code}
              disabled={busy}
              onChange={() => choose(p)}
              style={{ width: "auto", flex: "none" }}
            />
            <span>{planOptionText(p)}</span>
          </label>
        ))}
      </div>
      <div className="field">
        <label htmlFor="checkout-seats">{SEATS_LABEL}</label>
        <input
          id="checkout-seats"
          type="number"
          inputMode="numeric"
          min={plan.minSeats}
          max={plan.maxSeats}
          disabled={busy}
          value={Number.isNaN(seats) ? "" : seats}
          onChange={(e) => setSeats(e.target.valueAsNumber)}
        />
        <span className="sub" style={{ fontSize: 13, color: "var(--muted)" }}>
          {seatsRangeText(plan.minSeats, plan.maxSeats)}
        </span>
      </div>
      <p data-billing="checkout-total" style={{ margin: "0 0 12px", fontWeight: 600 }}>
        {valid ? monthlyTotalText(seats * plan.pricePerSeatHalalas) : ""}
      </p>
      {error === null ? null : (
        <p data-billing="checkout-error" role="alert" style={{ margin: "0 0 12px", color: "var(--danger)" }}>
          {error}
        </p>
      )}
      <button type="button" className="btn btn-primary btn-block" disabled={busy || !valid} onClick={pay}>
        {PAY_BUTTON}
      </button>
    </div>
  );
}
