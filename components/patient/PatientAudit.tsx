"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ApiError, apiGet } from "@/lib/api";
import { OPEN_REFUSED, isOpenRefused } from "@/lib/openRefused";
import { fmtDate, fmtDateTime } from "@/lib/format";
import { Empty } from "@/components/ui/bits";
import type { AuditEntry, AuditKind } from "@/lib/types";

type Audit = { patient: { id: string; name: string }; entries: AuditEntry[] };

/** Each kind of row, in Arabic (#113 SCOPE 6). A kind with no label fails tsc. */
const KIND_LABEL: Record<AuditKind, string> = {
  patient_opened: "عرض بيانات المريض",
  session_opened: "فتح الجلسة",
  patient_created: "إنشاء ملف المريض",
  diagnosis_changed: "تعديل التشخيص المعتمد",
  report_changed: "تعديل التقرير",
  report_sealed: "اعتماد التقرير",
  report_unsealed: "إلغاء اعتماد التقرير",
  session_finished: "إنهاء الجلسة",
  audit_opened: "عرض سجل الاطلاع والتعديل",
  clinic_exported: "تصدير بيانات العيادة",
};

/** Always shown: what the record doesn't cover (#113 D12). */
const NOTE =
  "يبدأ هذا السجل من تاريخ تفعيله في العيادة ولا يشمل ما قبله. ولا يشمل عرض القوائم أو المواعيد أو الفواتير أو نشرة المريض، ولا تعديل التقييم أو الخطة أو التمارين، ولا موافقة المريض على التسجيل، ولا ما يعود من بيانات بعد الحفظ.";

const OWNER_ONLY = "هذه الصفحة لمالك العيادة فقط.";
const MISSING = "المريض غير موجود.";

// The account and action columns get a floor, and the table scrolls sideways
// below it, as on the team screen.
const COLS = { gridTemplateColumns: "minmax(170px, 1.3fr) minmax(140px, 1.2fr) minmax(150px, 1.2fr) minmax(120px, 1fr)", minWidth: 640 };
const SCROLL = { overflowX: "auto" } as const;

/**
 * The owner's view of one patient's audit record (#113): when, which
 * account, what kind and which session, newest first. Each mount is one
 * request, and the server records it as a view before answering. While
 * loading it shows nothing; a refusal or failure shows a card and no data.
 */
export function PatientAudit({ patientId }: { patientId: string }) {
  const [data, setData] = useState<Audit | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    // A reply that lands after unmount is dropped.
    let live = true;
    apiGet<Audit>(`/api/patients/${patientId}/audit`)
      .then((d) => {
        if (live) setData(d);
      })
      .catch((e: unknown) => {
        if (!live) return;
        if (isOpenRefused(e)) setFailure(OPEN_REFUSED);
        else if (e instanceof ApiError && e.status === 403) setFailure(OWNER_ONLY);
        else setFailure(MISSING);
      });
    return () => {
      live = false;
    };
  }, [patientId]);

  if (failure !== null) {
    return (
      <div className="card">
        <Empty icon="patients">
          {failure}
          <div style={{ marginTop: 14 }}>
            <Link href="/patients" className="btn btn-primary btn-sm">
              فتح سجل المرضى
            </Link>
          </div>
        </Empty>
      </div>
    );
  }
  if (!data) return null;

  return (
    <>
      <Link href={`/patients/${data.patient.id}`} className="btn btn-ghost btn-sm" style={{ marginBottom: 16 }}>
        → رجوع لملف المريض
      </Link>
      <div className="card">
        <h3>سجل الاطلاع والتعديل على ملف {data.patient.name}</h3>
        <p className="sub meta">{NOTE}</p>
      </div>
      <div className="tbl" style={SCROLL}>
        <div className="tbl-row head" style={COLS}>
          <span>الوقت</span>
          <span>الحساب</span>
          <span>الإجراء</span>
          <span>الجلسة</span>
        </div>
        {data.entries.map((e, i) => (
          <div className="tbl-row" style={COLS} key={`${e.at}-${i}`}>
            <span className="meta">{fmtDateTime(e.at)}</span>
            <span style={{ overflowWrap: "anywhere" }}>{e.staffName ?? "—"}</span>
            <span>{KIND_LABEL[e.kind]}</span>
            <span className="meta">{e.sessionDate ? fmtDate(e.sessionDate) : "—"}</span>
          </div>
        ))}
      </div>
    </>
  );
}
