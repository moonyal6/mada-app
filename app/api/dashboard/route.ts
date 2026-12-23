import { listPatients, listSessions } from "@/lib/server/db";
import { currentClinicId, signedOut } from "@/lib/server/clinic";
import { adherenceForPatient } from "@/lib/server/adherence";

export const runtime = "nodejs";

const LOW_ADHERENCE_PCT = 40;

export async function GET() {
  const clinicId = await currentClinicId();
  if (!clinicId) return signedOut();
  const patients = await listPatients(clinicId);
  const sessions = await listSessions(clinicId);

  const nameById = new Map(patients.map((p) => [p.id, p.name]));
  const unfinished = sessions
    .filter((s) => s.status === "draft")
    .map((s) => ({
      id: s.id,
      patientId: s.patientId,
      patientName: nameById.get(s.patientId) ?? "",
      updatedAt: s.updatedAt,
    }));

  const active = patients.filter((p) => p.status !== "منتهٍ");
  const summaries = await Promise.all(
    active.map(async (p) => ({
      patientId: p.id,
      patientName: p.name,
      pct: (await adherenceForPatient(clinicId, p.id)).pct,
    })),
  );
  const followup = summaries
    .filter((f) => f.pct === null || f.pct < LOW_ADHERENCE_PCT)
    .sort((a, b) => {
      if (a.pct === null && b.pct !== null) return 1;
      if (a.pct !== null && b.pct === null) return -1;
      if (a.pct !== null && b.pct !== null && a.pct !== b.pct) return a.pct - b.pct;
      return a.patientName.localeCompare(b.patientName);
    });

  return Response.json({ counts: { patients: patients.length }, unfinished, followup });
}
