import { exportClinic, clinicToday } from "@/lib/server/db";
import { currentSignIn } from "@/lib/server/authSession";
import { accessNotRecorded, forbidden, signedOut } from "@/lib/server/clinic";

export const runtime = "nodejs";

/**
 * The clinic's whole record as one JSON file, for its owner (#132). Checked
 * in order: 403 `cross_origin` when the browser says the request comes from
 * another site (proxy.ts lets GET through and the cookie is SameSite=Lax, so
 * a link elsewhere could otherwise start the download and write the audit
 * rows), 401 signed out, 403 for a therapist, 503 when the export can't be
 * recorded; then 200 with the file. The clinic and the account come from the
 * sign-in alone: the query string and body are never read. There is no
 * read-only gate: an owner can always take the records out.
 */
export async function GET(request: Request) {
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") {
    return Response.json({ error: "cross_origin" }, { status: 403, headers: { "Cache-Control": "no-store" } });
  }
  const signIn = await currentSignIn();
  if (!signIn) return signedOut();
  if (signIn.role !== "owner") return forbidden();
  const out = await exportClinic({ staffId: signIn.staffId, clinicId: signIn.clinicId, role: signIn.role });
  if (out.status === "exported") {
    return new Response(JSON.stringify(out.data, null, 2), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="mada-export-${clinicToday()}.json"`,
        "Cache-Control": "no-store",
      },
    });
  }
  return accessNotRecorded();
}
