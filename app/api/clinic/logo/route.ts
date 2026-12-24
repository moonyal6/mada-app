import { checkLogo, LOGO_MAX_BYTES, readCapped } from "@/lib/clinicLogo";
import { currentSignIn } from "@/lib/server/authSession";
import { forbidden, refuseIfReadOnly, signedOut } from "@/lib/server/clinic";
import { clinicLogo, setClinicLogo } from "@/lib/server/db";

export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

const refuse = (status: number, error: string) => Response.json({ error }, { status, headers: NO_STORE });

/**
 * The clinic's logo (#268), for its owner. The clinic and the actor come from
 * the sign-in. Checked in order: 401, 403, then the stored bytes or 404.
 */
export async function GET() {
  const signIn = await currentSignIn();
  if (!signIn) return signedOut();
  if (signIn.role !== "owner") return forbidden();

  const logo = await clinicLogo(signIn.clinicId);
  if (!logo) return refuse(404, "not_found");
  return new Response(new Uint8Array(logo.image), {
    headers: {
      ...NO_STORE,
      "Content-Type": logo.contentType,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'",
    },
  });
}

/**
 * Saves the logo: the body is the file. Its name and the request's
 * Content-Type are never read; the stored type comes from the bytes. Checked in
 * order: 401, 403, 403 clinic_read_only, 413 image_too_large, 400
 * invalid_image or invalid_dimensions; then 200 `{ logo: { version } }`.
 */
export async function PUT(request: Request) {
  const signIn = await currentSignIn();
  if (!signIn) return signedOut();
  if (signIn.role !== "owner") return forbidden();
  const refused = await refuseIfReadOnly(signIn.clinicId);
  if (refused) return refused;

  const bytes = await readCapped(request, LOGO_MAX_BYTES);
  if (!bytes) return refuse(413, "image_too_large");
  const checked = checkLogo(bytes);
  if ("error" in checked) return refuse(400, checked.error);

  const version = await setClinicLogo(signIn.clinicId, signIn.staffId, { contentType: checked.type, image: bytes });
  if (version === "forbidden") return forbidden();
  return Response.json({ logo: { version } }, { headers: NO_STORE });
}

/** Removes the logo; 200 also when there was none. */
export async function DELETE() {
  const signIn = await currentSignIn();
  if (!signIn) return signedOut();
  if (signIn.role !== "owner") return forbidden();
  const refused = await refuseIfReadOnly(signIn.clinicId);
  if (refused) return refused;

  if ((await setClinicLogo(signIn.clinicId, signIn.staffId, null)) === "forbidden") return forbidden();
  return Response.json({ logo: null }, { headers: NO_STORE });
}
