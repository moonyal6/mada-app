import Link from "next/link";
import type { ReactNode } from "react";
import { BrandMark } from "@/components/BrandMark";
import { TERMS_DATE, TERMS_VERSION } from "@/lib/terms";

/** The shell shared by the terms and privacy pages (#272). */
export function LegalPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="pt-wrap">
      <div className="pt-card" style={{ marginTop: 40 }}>
        <div style={{ display: "flex", justifyContent: "center", marginBottom: 10 }}>
          <BrandMark size={40} />
        </div>
        <h2>{title}</h2>
        <p className="sub">
          الإصدار: <span dir="ltr">{TERMS_VERSION}</span>
        </p>
        <p className="sub">
          تاريخ الإصدار: <time dir="ltr" dateTime={TERMS_DATE}>{TERMS_DATE}</time>
        </p>
        {children}
        <p style={{ marginTop: 12 }}>
          <Link href="/signin">الرجوع إلى تسجيل الدخول</Link>
        </p>
      </div>
    </div>
  );
}

/** Stands in until the approved text arrives. lib/terms.ts says what changes with it. */
export function LegalPlaceholder() {
  return <p>هذا نص مؤقّت. لم يُضَف النص المعتمد بعد.</p>;
}
