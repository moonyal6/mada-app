import { currentSignIn } from "@/lib/server/authSession";
import { forbidden, refuseIfReadOnly, signedOut } from "@/lib/server/clinic";
import { addTherapist, clinicSeats, listStaff } from "@/lib/server/db";
import { normalizeIdentifier } from "@/lib/signInInput";
import { normalizeStaffName } from "@/lib/staffInput";

export const runtime = "nodejs";

/** Every answer here is no-store: the list holds phones and emails. */
const NO_STORE = { "Cache-Control": "no-store" };

const refuse = (status: number, error: string) => Response.json({ error }, { status, headers: NO_STORE });

/**
 * The clinic's accounts (#49), for its owner: 401 signed out, 403 for a
 * therapist, otherwise 200 `{ staff, seats }`, seats being its active
 * memberships and its seat limit (#109).
 */
export async function GET() {
  const signIn = await currentSignIn();
  if (!signIn) return signedOut();
  if (signIn.role !== "owner") return forbidden();
  return Response.json(
    { staff: await listStaff(signIn.clinicId), seats: await clinicSeats(signIn.clinicId) },
    { headers: NO_STORE },
  );
}

/**
 * Adds a therapist to the owner's clinic (#49): `{ name, identifier }`, the
 * identifier a phone or an email under the sign-in rules. The clinic and the
 * actor come from the sign-in; every other body field is ignored. Checked in
 * order: 401, 403, 400 invalid_json, invalid_name, invalid_identifier; then
 * 409 seat_limit_reached when the clinic has no free seat (#110), whatever
 * the identifier and with nothing written; then 201 `{ staff }`, or 409 when
 * the phone or email belongs to any account: identifier_deactivated when
 * every account holding it is a deactivated therapist of this clinic
 * (reactivate it instead), otherwise identifier_taken (#69).
 */
export async function POST(request: Request) {
  const signIn = await currentSignIn();
  if (!signIn) return signedOut();
  if (signIn.role !== "owner") return forbidden();
  const refused = await refuseIfReadOnly(signIn.clinicId);
  if (refused) return refused;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return refuse(400, "invalid_json");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return refuse(400, "invalid_json");
  const fields = body as Record<string, unknown>;

  const name = normalizeStaffName(fields.name);
  if (name === null) return refuse(400, "invalid_name");
  const identifier = normalizeIdentifier(fields.identifier);
  if (identifier === null) return refuse(400, "invalid_identifier");

  const added = await addTherapist(signIn.clinicId, signIn.staffId, {
    name,
    phone: identifier.kind === "phone" ? identifier.value : null,
    email: identifier.kind === "email" ? identifier.value : null,
  });
  if (added.status === "taken") return refuse(409, "identifier_taken");
  if (added.status === "taken_deactivated") return refuse(409, "identifier_deactivated");
  if (added.status === "seat_limit_reached") return refuse(409, "seat_limit_reached");
  if (added.status !== "added") return forbidden();
  return Response.json({ staff: added.staff }, { status: 201, headers: NO_STORE });
}
