"use client";

import { use, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { apiGet, apiSend } from "@/lib/api";
import { OPEN_REFUSED, isOpenRefused } from "@/lib/openRefused";
import { REFUSED, isReadOnlyRefused } from "@/lib/readOnly";
import { toAr } from "@/lib/arabic";
import { caseLabel, fmtDate } from "@/lib/format";
import { Icon } from "@/components/icons";
import { Empty, StatusBadge } from "@/components/ui/bits";
import { useIsOwner } from "@/components/layout/owner";
import { useToast } from "@/components/ui/ToastProvider";
import type {
  AdherenceSummary,
  ClinicalSession,
  Patient,
} from "@/lib/types";

type Detail = {
  patient: Patient;
  sessions: ClinicalSession[];
  adherence: AdherenceSummary;
};

export default function PatientDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = use(params);
  const router = useRouter();
  const toast = useToast();
  const isOwner = useIsOwner();
  const [data, setData] = useState<Detail | null>(null);
  const [missing, setMissing] = useState(false);
  // The server refused the open because it could not be recorded (#111).
  // Checked before `data` in render, so a refused re-fetch also hides what an
  // earlier load showed. The next successful load clears it.
  const [refused, setRefused] = useState(false);
  const [starting, setStarting] = useState(false);

  const load = useCallback(() => {
    apiGet<Detail>(`/api/patients/${id}`)
      .then((d) => {
        setData(d);
        setRefused(false);
      })
      .catch((e: unknown) => {
        if (isOpenRefused(e)) setRefused(true);
        else setMissing(true);
      });
  }, [id]);

  useEffect(load, [load]);

  if (refused || missing) {
    return (
      <div className="card">
        <Empty icon="patients">
          {refused ? OPEN_REFUSED : "المريض غير موجود."}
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

  const { patient: p, sessions, adherence } = data;
  const draft = sessions.find((s) => s.status === "draft");

  const startSession = async () => {
    setStarting(true);
    try {
      const { session } = await apiSend<{ session: ClinicalSession }>(
        "/api/sessions",
        "POST",
        { patientId: p.id },
      );
      router.push(`/session?id=${session.id}`);
    } catch (err) {
      toast(isReadOnlyRefused(err) ? REFUSED : "تعذّر بدء الجلسة");
      setStarting(false);
    }
  };

  return (
    <>
      <Link href="/patients" className="btn btn-ghost btn-sm" style={{ marginBottom: 16 }}>
        → رجوع لسجل المرضى
      </Link>
      <div className="grid2">
        <div>
          <div className="card">
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 14 }}>
              <h3 style={{ margin: 0 }}>{p.name}</h3>
              <StatusBadge status={p.status} />
            </div>
            <div className="info-row">
              <span className="k">الجوال</span>
              <span className="v">{p.phone || "—"}</span>
            </div>
            <div className="info-row">
              <span className="k">العمر / الجنس</span>
              <span className="v">
                {p.age ? toAr(p.age) : "—"} · {p.sex || "—"}
              </span>
            </div>
            <div className="info-row">
              <span className="k">رقم الملف</span>
              <span className="v">#{toAr(p.fileNo || "—")}</span>
            </div>
            <div className="info-row">
              <span className="k">نوع الحالة</span>
              <span className="v">{caseLabel(p.caseKey)}</span>
            </div>
            <div className="info-row">
              <span className="k">الشكوى</span>
              <span className="v">{p.complaint || "—"}</span>
            </div>
            <div className="info-row">
              <span className="k">الالتزام</span>
              <span className="v">
                {adherence.pct == null ? "—" : `${toAr(adherence.pct)}٪`}
                {adherence.lastPain != null ? (
                  <span className="meta" style={{ marginInlineStart: 8 }}>
                    آخر ألم مسجّل: {toAr(adherence.lastPain)}/١٠
                  </span>
                ) : null}
              </span>
            </div>
          </div>
          {draft ? (
            <button
              className="btn btn-gold btn-block"
              onClick={() => router.push(`/session?id=${draft.id}`)}
            >
              <Icon name="session" /> متابعة الجلسة الجارية (مسودّة)
            </button>
          ) : null}
          <button
            className="btn btn-primary btn-block"
            style={draft ? { marginTop: 10 } : undefined}
            onClick={startSession}
            disabled={starting}
          >
            <Icon name="session" /> بدء جلسة سريرية
          </button>
          {isOwner ? (
            <Link href={`/patients/${p.id}/audit`} className="btn btn-ghost btn-sm btn-block" style={{ marginTop: 10 }}>
              سجل الاطلاع والتعديل
            </Link>
          ) : null}
        </div>
        <div>
          <div className="card">
            <h3>الجلسات السابقة</h3>
            {sessions.length ? (
              sessions.map((s) => (
                <div
                  className="info-row"
                  key={s.id}
                  style={{
                    cursor: s.status === "draft" ? "pointer" : undefined,
                    // The print button is taller than the badge, which would stretch.
                    alignItems: s.sealed ? "center" : undefined,
                  }}
                  onClick={
                    s.status === "draft"
                      ? () => router.push(`/session?id=${s.id}`)
                      : undefined
                  }
                >
                  <span className="k">{fmtDate(s.date)}</span>
                  <span className="v" style={{ flex: 1 }}>
                    {s.dx || "جلسة"}
                  </span>
                  {s.status === "draft" ? (
                    <span className="badge gold">مسودّة</span>
                  ) : s.sealed ? (
                    <span className="badge green">معتمد</span>
                  ) : (
                    <span className="badge grey">منتهية</span>
                  )}
                  {s.sealed ? (
                    // A full load, so Back and forward never show a cached older report.
                    <a
                      href={`/report/${s.id}`}
                      className="btn btn-ghost btn-sm"
                      onClick={(e) => e.stopPropagation()}
                    >
                      طباعة التقرير
                    </a>
                  ) : null}
                </div>
              ))
            ) : (
              <Empty padding={18}>لا جلسات سابقة.</Empty>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
