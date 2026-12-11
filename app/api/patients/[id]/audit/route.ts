import { openPatientAudit } from "@/lib/server/db";
import { currentSignIn } from "@/lib/server/authSession";
import { accessNotRecorded, forbidden, signedOut } from "@/lib/server/clinic";

export const runtime = "nodejs";

/** Every answer here is no-store: the record names accounts and sessions. */
const NO_STORE = { "Cache-Control": "no-store" };

/**
 * One patient's audit record, for its clinic's owner (#113): who opened and
 * changed the patient's data, and when, newest first. Checked in order: 401
 * signed out, 403 for a therapist (whatever the patient), 404 for an unknown
 * or other-clinic id, 503 when the view's own row can't be written; then 200
 * `{ patient, entries }`, whose first entry is that row. The account and the
 * clinic come from the sign-in alone.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const signIn = await currentSignIn();
  if (!signIn) return signedOut();
  if (signIn.role !== "owner") return forbidden();
  const viewed = await openPatientAudit(
    { staffId: signIn.staffId, clinicId: signIn.clinicId, role: signIn.role },
    id,
  );
  if (viewed.status === "viewed") {
    return Response.json({ patient: viewed.patient, entries: viewed.entries }, { headers: NO_STORE });
  }
  if (viewed.status === "not_found") return Response.json({ error: "not_found" }, { status: 404, headers: NO_STORE });
  return accessNotRecorded();
}
