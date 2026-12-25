import "server-only";
import { currentSignIn } from "./authSession";
import { impactIncluded, subscriptionStatus } from "./db";
import { NOT_IN_PLAN_CODE, NOT_IN_PLAN_MESSAGE } from "@/lib/impact";
import { READ_ONLY_CODE, REFUSED } from "@/lib/readOnly";
import { REPORT_ALLOWANCE_CODE, REPORT_ALLOWANCE_USED } from "@/lib/reportAllowance";

/**
 * The clinic this request acts for (#47): the signed-in account's
 * membership, looked up on every call, or null when the request is not
 * signed in. There is no cache, no environment setting and no default, so a
 * sign-out or a membership change applies on the next request. Nothing else
 * knows where the clinic comes from.
 *
 * A lookup error is not caught: the request fails with a 500, so a database
 * outage never looks like a sign-out.
 */
export async function currentClinicId(): Promise<string | null> {
  return (await currentSignIn())?.clinicId ?? null;
}

/** The answer a clinic API route gives a request that is not signed in. */
export function signedOut(): Response {
  return Response.json(
    { error: "signed_out" },
    { status: 401, headers: { "Cache-Control": "no-store" } },
  );
}

/**
 * The answer a recorded open gives when its audit row can't be written
 * (#111 D11): no patient data, nothing to cache, and a code the screens turn
 * into their own sentence.
 */
export function accessNotRecorded(): Response {
  return Response.json(
    { error: "access_not_recorded" },
    { status: 503, headers: { "Cache-Control": "no-store" } },
  );
}

/**
 * The answer a recorded change gives when its audit row can't be written
 * (#112 D10): the change isn't saved either, nothing to cache, and a code of
 * its own, so no screen reads a refused save as a refused open.
 */
export function changeNotRecorded(): Response {
  return Response.json(
    { error: "change_not_recorded" },
    { status: 503, headers: { "Cache-Control": "no-store" } },
  );
}

/** The answer an owner-only API route gives a signed-in account that is not an owner (#49). */
export function forbidden(): Response {
  return Response.json(
    { error: "forbidden" },
    { status: 403, headers: { "Cache-Control": "no-store" } },
  );
}

/** The answer when the clinic has used its report allowance for the period (#144, D8). */
export function reportAllowanceUsed(): Response {
  return Response.json(
    { error: REPORT_ALLOWANCE_CODE, message: REPORT_ALLOWANCE_USED },
    { status: 403, headers: { "Cache-Control": "no-store" } },
  );
}

/**
 * The read-only gate (#131). Null when the clinic may write; the 403 answer
 * when its subscription is `read_only`. Read live on every call, no cache. A
 * clinic with no subscription row is an error, so the write fails closed
 * with a 500 (D7).
 */
export async function refuseIfReadOnly(clinicId: string): Promise<Response | null> {
  const status = await subscriptionStatus(clinicId);
  if (status === null) throw new Error(`No subscription for clinic "${clinicId}".`);
  if (status !== "read_only") return null;
  return Response.json(
    { error: READ_ONLY_CODE, message: REFUSED },
    { status: 403, headers: { "Cache-Control": "no-store" } },
  );
}

/**
 * The plan gate of the impact numbers (#276). Null when the clinic's
 * subscription includes them; the 403 answer when it doesn't. Read live on
 * every call, no cache.
 */
export async function refuseIfNotInPlan(clinicId: string): Promise<Response | null> {
  if (await impactIncluded(clinicId)) return null;
  return Response.json(
    { error: NOT_IN_PLAN_CODE, message: NOT_IN_PLAN_MESSAGE },
    { status: 403, headers: { "Cache-Control": "no-store" } },
  );
}
