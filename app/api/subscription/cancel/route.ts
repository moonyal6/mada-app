import { currentSignIn } from "@/lib/server/authSession";
import { forbidden, signedOut } from "@/lib/server/clinic";
import { cancelSubscription } from "@/lib/server/db";
import { paymentsEnabled } from "@/lib/server/payments";

export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

const refuse = (status: number, error: string) => Response.json({ error }, { status, headers: NO_STORE });

/**
 * Cancels the clinic's subscription at the period end (#142), for its owner.
 * The body is ignored. Checked in order: 401, 403, 503 payments_unavailable;
 * then the database's answers: 200 `{ cancelled: true }`, 403,
 * 409 cancel_not_allowed, 409 payment_in_progress.
 */
export async function POST() {
  const signIn = await currentSignIn();
  if (!signIn) return signedOut();
  if (signIn.role !== "owner") return forbidden();
  if (!paymentsEnabled()) return refuse(503, "payments_unavailable");

  const result = await cancelSubscription(signIn.clinicId, signIn.staffId);
  switch (result) {
    case "cancelled":
      return Response.json({ cancelled: true }, { headers: NO_STORE });
    case "forbidden":
      return forbidden();
    case "not_allowed":
      return refuse(409, "cancel_not_allowed");
    case "payment_in_progress":
      return refuse(409, "payment_in_progress");
  }
}
