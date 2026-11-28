import { currentSignIn } from "@/lib/server/authSession";

export const runtime = "nodejs";

/**
 * Who the request's mada_session cookie is signed in as (#46): 200 with the
 * account, its clinic and its role, or 401 signed_out. Looked up live on
 * every request; never cached. GET only: anything else is 405.
 */
export async function GET() {
  const headers = { "Cache-Control": "no-store" };
  const signIn = await currentSignIn();
  if (!signIn) return Response.json({ error: "signed_out" }, { status: 401, headers });
  return Response.json(
    { staffId: signIn.staffId, clinicId: signIn.clinicId, role: signIn.role },
    { headers },
  );
}
