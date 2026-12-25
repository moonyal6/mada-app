"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { PrintButton } from "@/components/report/PrintButton";
import { Spinner } from "@/components/ui/bits";
import { ApiError, apiGet } from "@/lib/api";
import { toAr } from "@/lib/arabic";
import { fmtDate } from "@/lib/format";
import {
  INVALID_PERIOD_MESSAGE,
  NOT_IN_PLAN_CODE,
  NOT_IN_PLAN_MESSAGE,
  parsePeriod,
  presetPeriod,
  type ImpactResponse,
  type Period,
} from "@/lib/impact";
import { SUBSCRIPTION_LINK, SUBSCRIPTION_PATH } from "@/lib/subscription";

const PRESETS = [
  { days: 30, label: "آخر ٣٠ يوماً" },
  { days: 90, label: "آخر ٩٠ يوماً" },
  { days: 365, label: "آخر ٣٦٥ يوماً" },
];

type Answer = { seq: number } & ({ data: ImpactResponse } | { failed: "error" | "not-in-plan" });

function MetricCard({
  metric,
  title,
  definition,
  minPatients,
  shown,
}: {
  metric: keyof ImpactResponse;
  title: string;
  definition: string;
  minPatients: number;
  /** The value and its basis, or null when there isn't enough data. */
  shown: { value: string; basis: string } | null;
}) {
  return (
    <section className="card impact-card" data-impact={metric} data-status={shown ? "ok" : "not_enough_data"}>
      <h3>{title}</h3>
      {shown ? (
        <>
          <div className="impact-value" data-value>{shown.value}</div>
          <p className="impact-note" data-basis>{shown.basis}</p>
        </>
      ) : (
        <>
          <p className="impact-value">لا توجد بيانات كافية</p>
          <p className="impact-note">{`يظهر هذا الرقم عندما يستند إلى ${toAr(minPatients)} مرضى على الأقل.`}</p>
        </>
      )}
      <p className="impact-note" data-definition>{definition}</p>
    </section>
  );
}

/** A fall or a rise in words, never a signed number. */
function painText(change: number): string {
  if (change === 0) return "دون تغير";
  const size = toAr(String(Math.abs(change)).replace(".", "٫"));
  return `${change < 0 ? "انخفاض" : "ارتفاع"} بمقدار ${size}`;
}

function Numbers({ data }: { data: ImpactResponse }) {
  const { period, minPatients, sessionsDocumented: sessions, handoutsUsed: handouts, adherence, painChange: pain } = data;
  const patients = (n: number) => `عدد المرضى: ${toAr(n)}`;
  return (
    <>
      <p style={{ margin: "0 0 10px" }}>{`الفترة من ${fmtDate(period.from)} إلى ${fmtDate(period.to)}`}</p>
      <div className="impact-grid">
        <MetricCard
          metric="sessionsDocumented"
          title="الجلسات الموثقة"
          definition="الجلسات التي أُنهي توثيقها خلال الفترة."
          minPatients={minPatients}
          shown={sessions.status === "ok" ? { value: toAr(sessions.sessions), basis: patients(sessions.patients) } : null}
        />
        <MetricCard
          metric="handoutsUsed"
          title="استخدام نشرة التمارين"
          definition="من الجلسات التي أُنهيت خلال الفترة وتضمنت تمارين: نسبة الجلسات التي سُجّل في نشرتها تمرين منجز أو قراءة ألم واحدة على الأقل، من يوم إنهاء الجلسة حتى آخر الفترة."
          minPatients={minPatients}
          shown={
            handouts.status === "ok"
              ? {
                  value: `${toAr(handouts.percent)}٪`,
                  basis: `جلسات استُخدمت نشرتها: ${toAr(handouts.used)} من ${toAr(handouts.sessions)} · ${patients(handouts.patients)}`,
                }
              : null
          }
        />
        <MetricCard
          metric="adherence"
          title="الالتزام بالتمارين"
          definition="التمارين المؤشَّر عليها مقسومة على التمارين المتوقعة خلال الفترة. يُتوقع كل تمرين مرة كل يوم من يوم إنهاء الجلسة إلى أن تحل خطة أحدث محلها، ويُحسب اليوم الحالي كاملاً."
          minPatients={minPatients}
          shown={
            adherence.status === "ok"
              ? {
                  value: `${toAr(adherence.percent)}٪`,
                  basis: `تمارين مؤشَّرة: ${toAr(adherence.checked)} من ${toAr(adherence.expected)} متوقعة · ${patients(adherence.patients)}`,
                }
              : null
          }
        />
        <MetricCard
          metric="painChange"
          title="التغير في الألم كما أبلغ عنه المرضى"
          definition="للمرضى الذين سجّلوا الألم في يومين مختلفين على الأقل خلال الفترة: قراءة آخر يوم ناقص قراءة أول يوم، ثم متوسط ذلك بينهم. المقياس من ٠ (لا ألم) إلى ١٠، وتُحتسب القراءة من يوم إنهاء جلستها. هذا تغير فيما أبلغ عنه المرضى ولا يبيّن سببه."
          minPatients={minPatients}
          shown={pain.status === "ok" ? { value: painText(pain.change), basis: patients(pain.patients) } : null}
        />
      </div>
      <p className="impact-note">
        تشمل الأرقام أي سجلات تجريبية في العيادة، ولا يمكن التمييز بين ما سجّله المريض وما سجّله غيره عبر رابط النشرة.
      </p>
    </>
  );
}

export function ImpactView({
  clinicName,
  today,
  included,
}: {
  clinicName: string;
  /** Today in Riyadh, from the server. */
  today: string;
  /** Whether the clinic's subscription has these numbers. */
  included: boolean;
}) {
  const [fields, setFields] = useState<Period>(() => presetPeriod(today, 30));
  /** The period asked for, or null when it isn't a valid one. `seq` tells one ask from the next. */
  const [request, setRequest] = useState<{ seq: number; period: Period | null }>(() => ({
    seq: 0,
    period: presetPeriod(today, 30),
  }));
  const [answer, setAnswer] = useState<Answer | null>(null);

  useEffect(() => {
    const { seq, period } = request;
    if (!included || !period) return;
    let live = true;
    apiGet<ImpactResponse>(`/api/impact?from=${period.from}&to=${period.to}`).then(
      (data) => {
        if (live) setAnswer({ seq, data });
      },
      (e) => {
        if (!live) return;
        const refused = e instanceof ApiError && e.status === 403 && e.code === NOT_IN_PLAN_CODE;
        setAnswer({ seq, failed: refused ? "not-in-plan" : "error" });
      },
    );
    return () => {
      live = false;
    };
  }, [included, request]);

  const ask = (period: Period | null) => setRequest((r) => ({ seq: r.seq + 1, period }));

  const current = answer?.seq === request.seq ? answer : null;
  const data = current && "data" in current ? current.data : null;
  const state = !included
    ? "not-in-plan"
    : !request.period
      ? "invalid"
      : !current
        ? "loading"
        : "data" in current
          ? "ready"
          : current.failed;

  const choosePreset = (days: number) => {
    const period = presetPeriod(today, days);
    setFields(period);
    ask(period);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    ask(parsePeriod(fields.from, fields.to, today));
  };

  return (
    <div className="impact">
      <div className="section-head">
        <div style={{ minWidth: 0, overflowWrap: "anywhere" }}>
          <h2>أرقام العيادة</h2>
          <p style={{ margin: 0, color: "var(--muted)" }}>{clinicName}</p>
        </div>
        <div className="spacer" />
        {state === "ready" ? (
          <div className="no-print">
            <PrintButton />
          </div>
        ) : null}
      </div>

      {state !== "not-in-plan" ? (
        <div className="card no-print">
          <h3>الفترة</h3>
          <div className="chips" style={{ marginBottom: 14 }}>
            {PRESETS.map(({ days, label }) => {
              const on =
                request.period?.to === today && request.period.from === presetPeriod(today, days).from;
              return (
                <button
                  key={days}
                  type="button"
                  className={`chip-btn${on ? " on" : ""}`}
                  aria-pressed={on}
                  onClick={() => choosePreset(days)}
                >
                  {label}
                </button>
              );
            })}
          </div>
          {/* noValidate: an invalid period gets the message below, not the browser's bubble. */}
          <form noValidate onSubmit={submit}>
            <div className="grid2">
              {(
                [
                  ["from", "من"],
                  ["to", "إلى"],
                ] as const
              ).map(([name, label]) => (
                <div className="field" key={name}>
                  <label htmlFor={`impact-${name}`}>{label}</label>
                  <input
                    id={`impact-${name}`}
                    type="date"
                    max={today}
                    value={fields[name]}
                    onChange={(e) => {
                      const { value } = e.target;
                      setFields((f) => ({ ...f, [name]: value }));
                    }}
                  />
                </div>
              ))}
            </div>
            <button type="submit" className="btn btn-primary btn-sm">عرض</button>
          </form>
        </div>
      ) : null}

      <div data-impact-state={state}>
        {state === "loading" ? (
          <div className="status-line" role="status">
            <Spinner /> جارٍ تحميل الأرقام…
          </div>
        ) : null}
        {state === "error" ? (
          <div className="card">
            <p role="alert">تعذّر تحميل الأرقام. تحقق من الاتصال وحاول مرة أخرى.</p>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => ask(request.period)}>
              إعادة المحاولة
            </button>
          </div>
        ) : null}
        {state === "invalid" ? (
          <div className="card">
            <p role="alert" style={{ margin: 0 }}>{INVALID_PERIOD_MESSAGE}</p>
          </div>
        ) : null}
        {state === "not-in-plan" ? (
          <div className="card">
            <h3>أرقام العيادة غير مشمولة في خطتك</h3>
            <p>{NOT_IN_PLAN_MESSAGE}</p>
            <Link href={SUBSCRIPTION_PATH} className="btn btn-soft btn-sm">{SUBSCRIPTION_LINK}</Link>
          </div>
        ) : null}
        {state === "ready" && data ? <Numbers data={data} /> : null}
      </div>
    </div>
  );
}
