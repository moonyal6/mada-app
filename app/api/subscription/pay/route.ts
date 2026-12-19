import { currentSignIn } from "@/lib/server/authSession";
import { requestOrigin } from "@/lib/server/checkout";
import { forbidden, signedOut } from "@/lib/server/clinic";
import { startRenewalPayment } from "@/lib/server/db";
import { paymentProvider, paymentsEnabled } from "@/lib/server/payments";

export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

const refuse = (status: number, error: string) => Response.json({ error }, { status, headers: NO_STORE });

/**
 * Pays the open renewal invoice of a past_due or read_only clinic on the
 * provider's hosted page (#140), for its owner. The body is ignored. Checked
 * in order: 401, 403, 503 payments_unavailable; then the database's answers
 * (403, 409 nothing_due, 409 payment_in_progress, 409 payment_changed), and
 * 200 `{ redirectUrl }`. A provider failure is 502 with nothing written.
 * A read-only clinic is not refused: this is how it settles what is due.
 */
export async function POST(request: Request) {
  const signIn = await currentSignIn();
  if (!signIn) return signedOut();
  if (signIn.role !== "owner") return forbidden();
  if (!paymentsEnabled()) return refuse(503, "payments_unavailable");

  const callbackUrl = `${requestOrigin(request)}/api/subscription/checkout/return`;
  let providerFailed = false;
  let started;
  try {
    started = await startRenewalPayment(signIn.clinicId, signIn.staffId, async (payment) => {
      try {
        return await paymentProvider().startHostedPayment({ ...payment, callbackUrl });
      } catch (e) {
        providerFailed = true;
        throw e;
      }
    });
  } catch (e) {
    if (!providerFailed) throw e;
    console.error("[payments] renewal payment could not start the hosted payment");
    return refuse(502, "payment_provider_failed");
  }

  switch (started.status) {
    case "redirect":
      return Response.json({ redirectUrl: started.redirectUrl }, { headers: NO_STORE });
    case "forbidden":
      return forbidden();
    case "nothing_due":
      return refuse(409, "nothing_due");
    case "in_progress":
      return refuse(409, "payment_in_progress");
    case "changed":
      return refuse(409, "payment_changed");
  }
}
