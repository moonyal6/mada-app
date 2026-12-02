import type { Metadata } from "next";
import { clinicToday, listSessions, withHandout } from "@/lib/server/db";
import { currentClinicId } from "@/lib/server/clinic";
import { caseLabel } from "@/lib/format";
import { therapistOf } from "@/lib/therapist";
import { PatientHandout } from "@/components/patient/PatientHandout";
import { BrandMark } from "@/components/BrandMark";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "مدى — نشرة البرنامج المنزلي",
};

/**
 * The patient's page. Reached only through the unguessable handout token —
 * no login, no clinic chrome. Reads go straight to the DB; writes go through
 * /api/handout/[token]/log.
 *
 * The token is the credential, so every read runs in the clinic of the
 * session it resolves, never the server's (#10, D5): one transaction, in
 * withHandout.
 */
export default async function HandoutPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  const clinicId = await currentClinicId();
  const mine = clinicId
    ? (await listSessions(clinicId)).some((s) => s.handoutToken === token)
    : false;
  const handout = !mine ? null : await withHandout(token, async (h) => ({
    session: h.session,
    patient: await h.patient(),
    adherence: await h.adherence(),
    pains: await h.painLogs(),
  }));
  const session = handout?.session;
  const patient = handout?.patient;

  if (!handout || !session || !patient) {
    return (
      <div className="pt-wrap">
        <div className="pt-card" style={{ marginTop: 40, textAlign: "center" }}>
          <div style={{ display: "flex", justifyContent: "center", marginBottom: 10 }}>
            <BrandMark size={40} />
          </div>
          <h2>الرابط غير صحيح</h2>
          <p className="sub" style={{ marginBottom: 0 }}>
            تأكد من الرابط في نشرتك، أو تواصل مع عيادتك للحصول على رابط جديد.
          </p>
        </div>
      </div>
    );
  }

  const exercises = Object.values(session.selected).map((ex) => ({
    ar: ex.ar,
    en: ex.en,
    desc: ex.desc,
    url: ex.url,
    image: ex.image ?? "",
  }));

  return (
    <PatientHandout
      token={token}
      patientName={patient.name}
      therapistName={therapistOf(session)}
      caseText={caseLabel(patient.caseKey)}
      sessionDate={session.date}
      home={session.home}
      frequency={session.frequency}
      follow={session.follow}
      advice={session.advice}
      exercises={exercises}
      today={clinicToday()}
      initialAdherence={handout.adherence}
      initialPains={handout.pains.map(({ day, pain }) => ({ day, pain }))}
    />
  );
}
