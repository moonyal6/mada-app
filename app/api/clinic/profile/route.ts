import { normalizeClinicAddress, normalizeClinicName, normalizeClinicPhone } from "@/lib/clinicInput";
import { currentSignIn } from "@/lib/server/authSession";
import { forbidden, refuseIfReadOnly, signedOut } from "@/lib/server/clinic";
import { saveClinicProfile } from "@/lib/server/db";

export const runtime = "nodejs";

/** Every answer here is no-store: it holds the clinic's phone and address. */
const NO_STORE = { "Cache-Control": "no-store" };

const refuse = (status: number, error: string) => Response.json({ error }, { status, headers: NO_STORE });

/**
 * Saves the owner's clinic profile (#267): `{ name, phone, address }`, all
 * three every time. The clinic and the actor come from the sign-in; every
 * other body field is ignored. Checked in order: 401, 403, 403
 * clinic_read_only, 400 invalid_json, invalid_name, invalid_phone,
 * invalid_address; then 200 `{ profile }` with the values as stored, also
 * when nothing changed.
 */
export async function PUT(request: Request) {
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

  const name = normalizeClinicName(fields.name);
  if (name === null) return refuse(400, "invalid_name");
  const phone = normalizeClinicPhone(fields.phone);
  if (phone === null) return refuse(400, "invalid_phone");
  const address = normalizeClinicAddress(fields.address);
  if (address === null) return refuse(400, "invalid_address");

  const profile = { name, phone, address };
  const saved = await saveClinicProfile(signIn.clinicId, signIn.staffId, profile);
  if (saved === "forbidden") return forbidden();
  return Response.json({ profile }, { headers: NO_STORE });
}
