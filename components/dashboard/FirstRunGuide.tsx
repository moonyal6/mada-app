"use client";

import { useState } from "react";
import Link from "next/link";
import { readGuideOff, writeGuideOff, type FirstRun, type FirstRunSteps } from "@/lib/firstRun";

const STEPS: { key: keyof FirstRunSteps; href: string; label: string; ownerOnly?: true; optional?: true }[] = [
  { key: "profile", href: "/settings", label: "أكمل بيانات العيادة", ownerOnly: true },
  { key: "patient", href: "/patients", label: "أضف أول مريض" },
  { key: "session", href: "/session", label: "أكمل أول جلسة سريرية" },
  { key: "therapist", href: "/staff", label: "أضف معالجاً (اختياري)", ownerOnly: true, optional: true },
];

export function FirstRunGuide({ clinicId, isOwner, steps }: FirstRun) {
  // Mounted only after the client's fetch, so never server-rendered (#274 D6).
  const [off, setOff] = useState(() => isOwner && readGuideOff(clinicId));
  const shown = STEPS.filter((s) => isOwner || !s.ownerOnly);
  if (off || shown.every((s) => s.optional || steps[s.key])) return null;
  return (
    <div className="card" data-first-run>
      <h3>خطواتك الأولى</h3>
      <p className="sub">{isOwner ? "أكمل هذه الخطوات لتجهيز عيادتك." : "أكمل هذه الخطوات لتبدأ العمل."}</p>
      {shown.map((s) => (
        <div className="info-row" key={s.key} data-step={s.key} data-done={String(steps[s.key])}>
          <span style={{ flex: 1 }}>
            <Link href={s.href}>{s.label}</Link>
          </span>
          {steps[s.key] ? <span className="badge green">تم</span> : null}
        </div>
      ))}
      {isOwner ? (
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          style={{ marginTop: 12 }}
          onClick={() => {
            writeGuideOff(clinicId);
            setOff(true);
          }}
        >
          إخفاء هذه الخطوات
        </button>
      ) : null}
    </div>
  );
}
