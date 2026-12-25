"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { apiGet } from "@/lib/api";
import { toAr } from "@/lib/arabic";
import { Icon, type IconName } from "@/components/icons";
import { Empty } from "@/components/ui/bits";
import { FirstRunGuide } from "@/components/dashboard/FirstRunGuide";
import type { FirstRun } from "@/lib/firstRun";

type Dash = {
  counts: { patients: number };
  unfinished: { id: string; patientId: string; patientName: string; updatedAt: string }[];
  followup: { patientId: string; patientName: string; pct: number | null }[];
};

function Stat({
  icon,
  color,
  fill,
  value,
  label,
}: {
  icon: IconName;
  color: string;
  fill: string;
  value: string;
  label: string;
}) {
  return (
    <div className="stat">
      <div className="ic" style={{ background: fill, color }}>
        <Icon name={icon} />
      </div>
      <div className="v">{value}</div>
      <div className="l">{label}</div>
    </div>
  );
}

export function DashboardView({ guide }: { guide: FirstRun | null }) {
  const [data, setData] = useState<Dash | null>(null);

  useEffect(() => {
    apiGet<Dash>("/api/dashboard").then(setData).catch(() => {});
  }, []);

  if (!data) return null;

  return (
    <>
      {guide ? <FirstRunGuide {...guide} /> : null}
      <div className="statgrid">
        <Stat icon="patients" color="#1B5E56" fill="#DCEAE6" value={toAr(data.counts.patients)} label="إجمالي المرضى" />
        <Stat icon="followup" color="#B4893D" fill="#F4EAD3" value={toAr(data.unfinished.length)} label="جلسات غير مكتملة" />
        <Stat icon="followup" color="#2A6F97" fill="#DCEAF2" value={toAr(data.followup.length)} label="مرضى بحاجة إلى متابعة" />
      </div>
      {data.counts.patients === 0 ? (
        <div className="card">
          <Empty padding={22}>لا مرضى بعد. أضف أول مريض لتبدأ.</Empty>
          <Link href="/patients" className="btn btn-soft btn-sm" style={{ marginTop: 12 }}>
            إضافة مريض
          </Link>
        </div>
      ) : (
        <div className="grid2">
          <div className="card">
            <h3>جلسات غير مكتملة</h3>
            <p className="sub">أكمل التوثيق من حيث توقفت</p>
            {data.unfinished.length ? (
              data.unfinished.map((s) => (
                <div className="info-row" key={s.id}>
                  <span style={{ flex: 1 }}>{s.patientName}</span>
                  <Link href={`/session?id=${s.id}`}>متابعة الجلسة</Link>
                </div>
              ))
            ) : (
              <Empty padding={22}>لا جلسات غير مكتملة.</Empty>
            )}
          </div>
          <div className="card">
            <h3>مرضى بحاجة إلى متابعة</h3>
            <p className="sub">التزام منخفض أو غير مسجّل</p>
            {data.followup.length ? (
              data.followup.map((f) => (
                <div className="info-row" key={f.patientId}>
                  <Link href={`/patients/${f.patientId}`} style={{ flex: 1 }}>
                    {f.patientName}
                  </Link>
                  {f.pct === null ? (
                    <span>—</span>
                  ) : (
                    <span className="badge red">{toAr(f.pct)}٪</span>
                  )}
                </div>
              ))
            ) : (
              <Empty padding={22}>لا مرضى بحاجة إلى متابعة.</Empty>
            )}
          </div>
        </div>
      )}
    </>
  );
}
