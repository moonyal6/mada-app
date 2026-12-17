import { currentSignIn } from "@/lib/server/authSession";
import { forbidden, refuseIfReadOnly, signedOut } from "@/lib/server/clinic";
import { reactivateStaff } from "@/lib/server/db";

export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * Reactivates a deactivated therapist of the owner's clinic (#69): the same
 * account, with every session it still had revoked and its unused codes
 * retired, so it signs in afresh. The body is ignored. 401, then 403 for a
 * therapist; then 200 `{"ok":true}` (also when it was already active), 404
 * not_found for an account outside the clinic, 409 not_therapist for an
 * owner, or, for a deactivated therapist when the clinic has no free seat,
 * 409 seat_limit_reached with nothing changed (#110).
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const signIn = await currentSignIn();
  if (!signIn) return signedOut();
  if (signIn.role !== "owner") return forbidden();
  const refused = await refuseIfReadOnly(signIn.clinicId);
  if (refused) return refused;
  const { id } = await params;

  const result = await reactivateStaff(signIn.clinicId, signIn.staffId, id);
  if (result === "forbidden") return forbidden();
  if (result === "not_found") return Response.json({ error: "not_found" }, { status: 404, headers: NO_STORE });
  if (result === "not_therapist") {
    return Response.json({ error: "not_therapist" }, { status: 409, headers: NO_STORE });
  }
  if (result === "seat_limit_reached") {
    return Response.json({ error: "seat_limit_reached" }, { status: 409, headers: NO_STORE });
  }
  return Response.json({ ok: true }, { headers: NO_STORE });
}
