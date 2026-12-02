import "server-only";
import { cookies } from "next/headers";
import { currentSignIn } from "./authSession";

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
const probeCache = new Map<string, { clinicId: string | null; at: number }>();

export async function currentClinicId(): Promise<string | null> {
  const token = (await cookies()).get("mada_session")?.value ?? "";
  const hit = probeCache.get(token);
  if (hit && Date.now() - hit.at < 60_000) return hit.clinicId;
  const clinicId = (await currentSignIn())?.clinicId ?? null;
  probeCache.set(token, { clinicId, at: Date.now() });
  return clinicId;
}

/** The answer a clinic API route gives a request that is not signed in. */
export function signedOut(): Response {
  return Response.json(
    { error: "signed_out" },
    { status: 401, headers: { "Cache-Control": "no-store" } },
  );
}
