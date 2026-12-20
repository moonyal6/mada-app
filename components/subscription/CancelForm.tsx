"use client";

import { useEffect, useRef, useState } from "react";
import { ApiError, apiSend } from "@/lib/api";
import {
  CANCEL_BACK,
  CANCEL_BUTTON,
  CANCEL_CONFIRM,
  CANCEL_ERROR,
  CANCEL_TITLE,
  SUBSCRIPTION_PATH,
  UNDO_CANCEL_BUTTON,
  UNDO_CANCEL_TITLE,
  cancelText,
  undoCancelText,
  type CancelView,
} from "@/lib/subscription";

type ErrorKey = keyof typeof CANCEL_ERROR;

function errorText(code: string): string {
  return Object.hasOwn(CANCEL_ERROR, code) ? CANCEL_ERROR[code as ErrorKey] : CANCEL_ERROR.other;
}

/** Cancel the subscription at the period end, with a two-step confirm, or take the cancellation back (#142). */
export function CancelForm({ cancel }: { cancel: CancelView }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const latch = useRef(false);

  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) {
        latch.current = false;
        setBusy(false);
        setConfirming(false);
      }
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);

  async function run(path: string) {
    if (latch.current) return;
    latch.current = true;
    setBusy(true);
    setError(null);
    try {
      await apiSend(path, "POST", {});
      window.location.assign(SUBSCRIPTION_PATH);
    } catch (e) {
      setError(errorText(e instanceof ApiError ? e.code : "other"));
      latch.current = false;
      setBusy(false);
    }
  }

  const errorEl =
    error === null ? null : (
      <p data-cancel-error role="alert" style={{ margin: "0 0 12px", color: "var(--danger)" }}>
        {error}
      </p>
    );

  if (cancel.state === "cancelled") {
    return (
      <div className="card" data-cancel>
        <h3>{UNDO_CANCEL_TITLE}</h3>
        <p data-cancel-text style={{ margin: "0 0 12px", lineHeight: 1.7 }}>
          {undoCancelText(cancel.periodEnd)}
        </p>
        {errorEl}
        <button
          type="button"
          data-cancel-undo
          className="btn btn-primary btn-block"
          disabled={busy}
          onClick={() => void run("/api/subscription/cancel/undo")}
        >
          {UNDO_CANCEL_BUTTON}
        </button>
      </div>
    );
  }

  return (
    <div className="card" data-cancel>
      <h3>{CANCEL_TITLE}</h3>
      <p data-cancel-text style={{ margin: "0 0 12px", lineHeight: 1.7 }}>
        {cancelText(cancel.periodEnd)}
      </p>
      {errorEl}
      {confirming ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <button
            type="button"
            data-cancel-confirm
            className="btn btn-primary btn-block"
            disabled={busy}
            onClick={() => void run("/api/subscription/cancel")}
          >
            {CANCEL_CONFIRM}
          </button>
          <button
            type="button"
            data-cancel-back
            className="btn btn-block"
            disabled={busy}
            onClick={() => {
              setConfirming(false);
              setError(null);
            }}
          >
            {CANCEL_BACK}
          </button>
        </div>
      ) : (
        <button type="button" data-cancel-submit className="btn btn-block" onClick={() => setConfirming(true)}>
          {CANCEL_BUTTON}
        </button>
      )}
    </div>
  );
}
