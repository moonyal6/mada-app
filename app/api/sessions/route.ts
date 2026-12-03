import { createSession, getPatient, listSessions } from "@/lib/server/db";
import { currentClinicId, signedOut } from "@/lib/server/clinic";
import { currentSignIn } from "@/lib/server/authSession";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const clinicId = await currentClinicId();
  if (!clinicId) return signedOut();
  const patientId =
    new URL(request.url).searchParams.get("patientId") ?? undefined;
  return Response.json({ sessions: await listSessions(clinicId, patientId) });
}

/**
 * Start a fresh draft session for a patient as the signed-in account: the
 * row records the account (`staff_id`) and is stamped with its name (#48).
 * Nothing in the request chooses the therapist.
 */
export async function POST(request: Request) {
  const signIn = await currentSignIn();
  if (!signIn) return signedOut();
  const clinicId = signIn.clinicId;
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }
  const patientId = body.patientId;
  if (typeof patientId !== "string" || !(await getPatient(clinicId, patientId))) {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  return Response.json(
    { session: await createSession(clinicId, patientId, signIn.staffId) },
    { status: 201 },
  );
}
