import { listSessions, openPatient } from "@/lib/server/db";
import { adherenceForPatient } from "@/lib/server/adherence";
import { currentSignIn } from "@/lib/server/authSession";
import { accessNotRecorded, signedOut } from "@/lib/server/clinic";

export const runtime = "nodejs";

/**
 * Everything the patient-detail screen needs in one call. A 200 is recorded
 * as an open of this patient by the signed-in account (#111): `openPatient`
 * reads the patient and writes the row in one transaction, before any other
 * read of the patient's data, and nothing in the request chooses the account.
 * If the row can't be written the answer is 503 with no data.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const signIn = await currentSignIn();
  if (!signIn) return signedOut();
  const opened = await openPatient(signIn, id);
  if (opened.status === "not_found") return Response.json({ error: "not_found" }, { status: 404 });
  if (opened.status === "unrecorded") return accessNotRecorded();
  const clinicId = signIn.clinicId;
  return Response.json({
    patient: opened.patient,
    sessions: await listSessions(clinicId, id),
    adherence: await adherenceForPatient(clinicId, id),
  });
}
