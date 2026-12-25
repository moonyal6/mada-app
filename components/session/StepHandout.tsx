"use client";

import { useState } from "react";
import { copyText } from "@/lib/clipboard";
import { Icon } from "@/components/icons";
import { useToast } from "@/components/ui/ToastProvider";
import { HandoutCard } from "./HandoutCard";
import type { ClinicalSession, ClinicIdentity, Patient } from "@/lib/types";

export function StepHandout({
  session,
  patient,
  clinic,
}: {
  session: ClinicalSession;
  patient: Patient;
  clinic: ClinicIdentity;
}) {
  const toast = useToast();
  // The wizard only mounts after its client-side fetch, so this component never
  // renders on the server and window is safe to read during initialisation.
  const [portalUrl] = useState(() =>
    typeof window === "undefined" ? "" : `${window.location.origin}/h/${session.handoutToken}`,
  );

  if (!Object.keys(session.selected).length) {
    return (
      <div className="card">
        <div className="empty">لا تمارين مختارة. ارجع لخطوة الخطة لاختيار التمارين.</div>
      </div>
    );
  }

  // Waits for the clinic's logo, for at most 3 seconds.
  const print = async () => {
    const img = document.querySelector<HTMLImageElement>(".handout img.clinic-logo");
    if (img && !img.complete) {
      let timer: number | undefined;
      await Promise.race([
        img.decode().catch(() => {}),
        new Promise<void>((done) => {
          timer = window.setTimeout(done, 3000);
        }),
      ]);
      window.clearTimeout(timer);
      if (!img.isConnected) return; // the step was left
    }
    window.print();
  };

  return (
    <>
      <div
        className="card no-print"
        style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}
      >
        <button className="btn btn-primary" onClick={print}>
          <Icon name="print" /> طباعة / حفظ PDF
        </button>
        <button
          className="btn btn-ghost"
          onClick={() => copyText(portalUrl, toast, "نُسخ رابط نشرة المريض")}
        >
          نسخ رابط نشرة المريض
        </button>
        <span className="sub" style={{ margin: 0, fontSize: 13, color: "var(--muted)" }}>
          تُبنى من سلّة التمارين.
        </span>
      </div>
      <HandoutCard session={session} patient={patient} portalUrl={portalUrl} clinic={clinic} />
    </>
  );
}
