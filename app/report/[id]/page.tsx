import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { currentSignIn } from "@/lib/server/authSession";
import { clinicLogoVersion, clinicProfile, getSession, openSession } from "@/lib/server/db";
import { fmtDate } from "@/lib/format";
import { OPEN_REFUSED } from "@/lib/openRefused";
import { therapistOf } from "@/lib/therapist";
import { ClinicLogo } from "@/components/ClinicLogo";
import { PrintButton } from "@/components/report/PrintButton";
import { ReportMarkdown } from "@/components/report/ReportMarkdown";
import type { ClinicalSession } from "@/lib/types";

export const dynamic = "force-dynamic";

// Also the default file name of the saved PDF.
export const metadata: Metadata = { title: "تقرير الجلسة" };

const NOT_FOUND = "الجلسة غير موجودة.";
const NOT_APPROVED = "التقرير غير معتمد بعد — اعتمده قبل الطباعة.";

// Plain <a> throughout: a client navigation from here and then Back could show
// a cached older report.
function Refusal({ text, href, label }: { text: string; href: string; label: string }) {
  return (
    <main className="rp-wrap">
      <div className="card">
        <div className="empty">
          {text}
          <div style={{ marginTop: 14 }}>
            <a href={href} className="btn btn-primary btn-sm">
              {label}
            </a>
          </div>
        </div>
      </div>
    </main>
  );
}

const notFoundView = <Refusal text={NOT_FOUND} href="/patients" label="فتح سجل المرضى" />;

const approved = (s: ClinicalSession) => s.sealed && !!s.report.trim();

const notApprovedView = (id: string) => (
  <Refusal text={NOT_APPROVED} href={`/session?id=${id}`} label="رجوع للجلسة" />
);

/** The approved report, for print. Nothing unapproved is ever sent. */
export default async function ReportPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const signIn = await currentSignIn();
  if (!signIn) redirect("/signin");

  const found = await getSession(signIn.clinicId, id);
  if (!found) return notFoundView;
  if (!approved(found)) return notApprovedView(found.id);

  // Records the open; only what it returns is rendered.
  const opened = await openSession(signIn, id);
  if (opened.status === "unrecorded") {
    return <Refusal text={OPEN_REFUSED} href="/patients" label="فتح سجل المرضى" />;
  }
  if (opened.status === "not_found") return notFoundView;
  const { session, patient } = opened;
  if (!approved(session)) return notApprovedView(session.id);

  const [clinic, logo] = await Promise.all([
    clinicProfile(signIn.clinicId),
    clinicLogoVersion(signIn.clinicId),
  ]);
  const therapist = therapistOf(session);
  const seal = `معتمد${therapist ? ` — ${therapist}` : ""}${session.sealDate ? ` · ${session.sealDate}` : ""}`;

  return (
    <main className="rp-wrap">
      <div className="rp-bar no-print">
        <a
          href={session.status === "draft" ? `/session?id=${session.id}` : `/patients/${patient.id}`}
          className="btn btn-ghost btn-sm"
        >
          {session.status === "draft" ? "رجوع للجلسة" : "ملف المريض"}
        </a>
        <PrintButton />
      </div>
      <article className="rp">
        <header className="rp-head">
          <div>
            <div className="name">{clinic.name}</div>
            {clinic.phone || clinic.address ? (
              <div className="meta">
                {clinic.phone ? (
                  <div>
                    <bdi dir="ltr">{clinic.phone}</bdi>
                  </div>
                ) : null}
                {clinic.address ? <div>{clinic.address}</div> : null}
              </div>
            ) : null}
          </div>
          {logo !== null ? <ClinicLogo src={`/api/handout/${session.handoutToken}/logo`} /> : null}
        </header>
        <h1>تقرير الجلسة</h1>
        <div className="rp-info">
          <div>المريض: {patient.name}</div>
          {therapist ? <div>المعالج: {therapist}</div> : null}
          <div>تاريخ الجلسة: {fmtDate(session.date)}</div>
        </div>
        <div className="rp-body">
          <ReportMarkdown text={session.report} />
        </div>
        <div className="rp-seal">{seal}</div>
      </article>
    </main>
  );
}
