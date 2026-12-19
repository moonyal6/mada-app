"use client";

import { useEffect, useRef, useState } from "react";
import { ApiError, apiSend } from "@/lib/api";
import {
  CHANGE_ERROR,
  CHANGE_LATER_BUTTON,
  CHANGE_NOW_BUTTON,
  CHANGE_TITLE,
  NO_CHANGE,
  PAY_DUE_NOTE,
  SCHEDULED_WILL_GO,
  SEATS_LABEL,
  SUBSCRIPTION_PATH,
  UNDO_BUTTON,
  changeLaterText,
  changeNowText,
  currentPlanOptionText,
  monthlyTotalText,
  planChangeKind,
  planOptionText,
  prorationHalalas,
  seatsOverText,
  seatsRangeText,
  type ChangeOption,
  type PlanChangeView,
} from "@/lib/subscription";

type ErrorKey = keyof typeof CHANGE_ERROR;

function errorText(code: string): string {
  return Object.hasOwn(CHANGE_ERROR, code) ? CHANGE_ERROR[code as ErrorKey] : CHANGE_ERROR.other;
}

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

/** Change the plan or the seats: now after a prorated payment, or at the renewal (#141). */
export function ChangeForm({ change, seatsUsed }: { change: PlanChangeView; seatsUsed: number }) {
  const current = change.options.find((o) => o.current) ?? change.options[0];
  const [code, setCode] = useState(current.code);
  const [seats, setSeats] = useState(change.seats);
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

  const option = change.options.find((o) => o.code === code) ?? current;
  const valid = Number.isSafeInteger(seats) && seats >= option.minSeats && seats <= option.maxSeats;
  const kind = Number.isSafeInteger(seats)
    ? planChangeKind({ code: current.code, seats: change.seats, unitPriceHalalas: current.pricePerSeatHalalas }, option, seats)
    : "same";
  const amount =
    valid && kind === "now"
      ? prorationHalalas(
          option.pricePerSeatHalalas * seats - current.pricePerSeatHalalas * change.seats,
          change.daysLeft,
          change.periodDays,
        )
      : null;

  function choose(o: ChangeOption) {
    setCode(o.code);
    setSeats(clamp(seats, o.minSeats, o.maxSeats));
  }

  async function run(send: () => Promise<{ redirectUrl?: string }>) {
    if (latch.current) return;
    latch.current = true;
    setBusy(true);
    setError(null);
    try {
      const res = await send();
      window.location.assign(res.redirectUrl ?? SUBSCRIPTION_PATH);
    } catch (e) {
      setError(errorText(e instanceof ApiError ? e.code : "other"));
      latch.current = false;
      setBusy(false);
    }
  }

  const submit = () => {
    if (!valid || kind === "same") return;
    void run(() => apiSend<{ redirectUrl?: string }>("/api/subscription/change", "POST", { planCode: option.code, seats }));
  };
  const undo = () => void run(() => apiSend<{ redirectUrl?: string }>("/api/subscription/change/undo", "POST", {}));

  return (
    <div className="card" data-change>
      <h3>{CHANGE_TITLE}</h3>
      {change.scheduled === null ? null : (
        <button type="button" data-change-undo className="btn btn-block" disabled={busy} onClick={undo}>
          {UNDO_BUTTON}
        </button>
      )}
      <div role="radiogroup" aria-label={CHANGE_TITLE} style={{ display: "flex", flexDirection: "column", gap: 8, margin: "10px 0 14px" }}>
        {change.options.map((o) => (
          <label key={o.code} style={{ display: "flex", alignItems: "center", gap: 8, lineHeight: 1.6 }}>
            <input
              type="radio"
              name="change-plan"
              data-change-plan={o.code}
              checked={o.code === option.code}
              disabled={busy}
              onChange={() => choose(o)}
              style={{ width: "auto", flex: "none" }}
            />
            <span>{o.current ? currentPlanOptionText(o) : planOptionText(o)}</span>
          </label>
        ))}
      </div>
      <div className="field">
        <label htmlFor="change-seats">{SEATS_LABEL}</label>
        <input
          id="change-seats"
          type="number"
          inputMode="numeric"
          min={option.minSeats}
          max={option.maxSeats}
          disabled={busy}
          value={Number.isNaN(seats) ? "" : seats}
          onChange={(e) => setSeats(e.target.valueAsNumber)}
        />
        <span className="sub" style={{ fontSize: 13, color: "var(--muted)" }}>
          {seatsRangeText(option.minSeats, option.maxSeats)}
        </span>
      </div>
      <p data-change-total style={{ margin: "0 0 12px", fontWeight: 600 }}>
        {valid ? monthlyTotalText(seats * option.pricePerSeatHalalas) : ""}
      </p>
      <p data-change-preview style={{ margin: "0 0 12px", lineHeight: 1.7 }}>
        {!valid ? "" : kind === "same" ? NO_CHANGE : kind === "later" ? changeLaterText(change.periodEnd) : amount === null ? "" : changeNowText(amount, change.daysLeft, change.periodDays)}
      </p>
      {kind === "now" && valid ? (
        <p data-change-note style={{ margin: "0 0 12px", lineHeight: 1.7 }}>
          {PAY_DUE_NOTE}
        </p>
      ) : null}
      {kind === "later" && valid && seats < seatsUsed ? (
        <p data-change-over style={{ margin: "0 0 12px", lineHeight: 1.7 }}>
          {seatsOverText(seatsUsed, seats)}
        </p>
      ) : null}
      {change.scheduled !== null && kind !== "same" ? (
        <p data-change-replaces style={{ margin: "0 0 12px", lineHeight: 1.7 }}>
          {SCHEDULED_WILL_GO}
        </p>
      ) : null}
      {error === null ? null : (
        <p data-change-error role="alert" style={{ margin: "0 0 12px", color: "var(--danger)" }}>
          {error}
        </p>
      )}
      <button type="button" data-change-submit className="btn btn-primary btn-block" disabled={busy || !valid || kind === "same"} onClick={submit}>
        {kind === "now" ? CHANGE_NOW_BUTTON : CHANGE_LATER_BUTTON}
      </button>
    </div>
  );
}
