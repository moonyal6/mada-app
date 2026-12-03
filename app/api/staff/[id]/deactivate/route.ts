import { currentSignIn } from "@/lib/server/authSession";
import { forbidden, signedOut } from "@/lib/server/clinic";
import { deactivateStaff } from "@/lib/server/db";

export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * Deactivates a therapist of the owner's clinic and revokes every session
 * the account has (#49). Nothing is deleted. The body is ignored. 401, then
 * 403 for a therapist; then 200 `{"ok":true}` (also when it already was),
 * 404 not_found for an account outside the clinic, or 409 not_therapist for
 * an owner, the caller included.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const signIn = await currentSignIn();
  if (!signIn) return signedOut();
  if (signIn.role !== "owner") return forbidden();
  const { id } = await params;

  const result = await deactivateStaff(signIn.clinicId, signIn.staffId, id);
  if (result === "forbidden") return forbidden();
  if (result === "not_found") return Response.json({ error: "not_found" }, { status: 404, headers: NO_STORE });
  if (result === "not_therapist") {
    return Response.json({ error: "not_therapist" }, { status: 409, headers: NO_STORE });
  }
  return Response.json({ ok: true }, { headers: NO_STORE });
}
