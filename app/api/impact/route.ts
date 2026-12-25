import { currentSignIn } from "@/lib/server/authSession";
import { forbidden, refuseIfNotInPlan, signedOut } from "@/lib/server/clinic";
import { clinicToday } from "@/lib/server/db";
import { impactFor } from "@/lib/server/impact";
import { INVALID_PERIOD_MESSAGE, parsePeriod } from "@/lib/impact";

export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * The clinic's impact numbers for a period (#275), for its owner. Checked in
 * order: 401 signed out, 403 for a therapist, 403 for a plan without the
 * numbers (#276), 400 for a bad period; then 200. The clinic comes from the
 * sign-in alone. It writes nothing.
 */
export async function GET(request: Request) {
  const signIn = await currentSignIn();
  if (!signIn) return signedOut();
  if (signIn.role !== "owner") return forbidden();
  const refused = await refuseIfNotInPlan(signIn.clinicId);
  if (refused) return refused;
  const query = new URL(request.url).searchParams;
  const period = parsePeriod(query.get("from"), query.get("to"), clinicToday());
  if (!period) {
    return Response.json(
      { error: "invalid_period", message: INVALID_PERIOD_MESSAGE },
      { status: 400, headers: NO_STORE },
    );
  }
  return Response.json(await impactFor(signIn.clinicId, period), { headers: NO_STORE });
}
