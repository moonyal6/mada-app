import { createAppointment, getPatient, listAppointments } from "@/lib/server/db";
import { currentClinicId, signedOut } from "@/lib/server/clinic";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const clinicId = await currentClinicId();
  if (!clinicId) return signedOut();
  const date = new URL(request.url).searchParams.get("date") ?? undefined;
  return Response.json({ appointments: await listAppointments(clinicId, date) });
}

export async function POST(request: Request) {
  const clinicId = await currentClinicId();
  if (!clinicId) return signedOut();
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }
  const { patientId, date, time, type } = body;
  if (
    typeof patientId !== "string" ||
    typeof date !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    typeof time !== "string" ||
    !time ||
    typeof type !== "string" ||
    !type
  ) {
    return Response.json({ error: "invalid_body" }, { status: 400 });
  }
  if (!(await getPatient(clinicId, patientId))) {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  const appointment = await createAppointment(clinicId, {
    patientId,
    date,
    time,
    type,
  });
  return Response.json({ appointment }, { status: 201 });
}
