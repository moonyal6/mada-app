"use client";

/**
 * Audio left behind by a voice box that is gone (#103): what is still waiting
 * to upload, and what the server would not take. Mounted in the root layout so
 * a held /signin redirect never traps anyone without an explanation.
 */

import { useSyncExternalStore, type CSSProperties } from "react";
import { toAr } from "@/lib/arabic";
import { REFUSED } from "@/lib/readOnly";
import {
  dismissLost,
  readNotice,
  serverNotice,
  subscribe,
  type BackgroundNotice,
} from "@/lib/voice/backgroundUploads";

const WRAPPER: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  alignItems: "flex-start",
  gap: 8,
  padding: "10px 16px",
  background: "var(--surface)",
  borderBottom: "1px solid var(--line)",
  overflowWrap: "anywhere",
};

// The tablet rules keep badges on one line; these are whole sentences.
const SENTENCE: CSSProperties = { whiteSpace: "normal", borderRadius: "var(--radius-sm)" };

function sentence(state: NonNullable<BackgroundNotice["state"]>, n: string): string {
  switch (state) {
    case "signedOut":
      return `تسجيل سابق: انتهت جلسة الدخول — الصوت محفوظ على هذا الجهاز (${n} بانتظار الرفع). لا تغلق هذه الصفحة.`;
    case "readOnly":
      return `تسجيل سابق: ${n} من المقاطع بانتظار الرفع بعد إعادة تفعيل العيادة. أبقِ هذه الصفحة مفتوحة.`;
    case "offline":
      return `تسجيل سابق: انقطع الاتصال — يُعاد الرفع تلقائياً (${n}). أبقِ هذه الصفحة مفتوحة.`;
    case "uploading":
      return `تسجيل سابق: بانتظار رفع ${n} من المقاطع — أبقِ هذه الصفحة مفتوحة.`;
  }
}

export function BackgroundUploadNotice() {
  const { state, waiting, lost } = useSyncExternalStore(subscribe, readNotice, serverNotice);
  if (!state && !lost) return null;
  return (
    <div className="no-print" role="status" style={WRAPPER}>
      {state ? (
        <>
          {state === "readOnly" ? (
            <span className="badge gold" style={SENTENCE}>
              {REFUSED}
            </span>
          ) : null}
          <span className={`badge ${state === "uploading" ? "blue" : "gold"}`} style={SENTENCE}>
            {sentence(state, toAr(waiting))}
          </span>
          {state === "signedOut" ? (
            <a className="btn btn-ghost btn-sm" href="/signin" target="_blank" rel="noopener">
              سجّل الدخول في نافذة جديدة
            </a>
          ) : null}
          <span style={{ fontSize: 13, color: "var(--muted)" }}>
            ما يُرفَع الآن لن يُضاف نصّه تلقائياً إلى حوار الجلسة.
          </span>
        </>
      ) : null}
      {lost > 0 ? (
        <>
          <span className="badge red" style={SENTENCE}>
            تعذّر حفظ {toAr(lost)} من مقاطع تسجيل سابق على الخادم.
          </span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={dismissLost}>
            إخفاء
          </button>
        </>
      ) : null}
    </div>
  );
}
