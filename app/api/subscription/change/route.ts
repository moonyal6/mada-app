import { currentSignIn } from "@/lib/server/authSession";
import { requestOrigin } from "@/lib/server/checkout";
import { forbidden, signedOut } from "@/lib/server/clinic";
import { startPlanChange } from "@/lib/server/db";
import { paymentProvider, paymentsEnabled } from "@/lib/server/payments";

export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

const refuse = (status: number, error: string) => Response.json({ error }, { status, headers: NO_STORE });

/**
 * Changes the plan or the seats (#141): `{ planCode, seats }`, from the owner
 * of an active clinic. The clinic and actor come from the sign-in. Checked in
 * order: 401, 403, 503 payments_unavailable, 400 invalid_json, invalid_plan,
 * invalid_seats; then the database's answers: 200 `{ redirectUrl }` (a
 * prorated hosted payment), 200 `{ scheduled: true }` (at the renewal), 403,
 * 409 change_not_allowed, 400 invalid_plan, 400 seats_out_of_range with min
 * and max, 409 no_change, 409 change_changed. A provider failure is 502 with
 * nothing written. No read-only refusal: the database refuses anything that
 * is not an active subscription.
 */
export async function POST(request: Request) {
  const signIn = await currentSignIn();
  if (!signIn) return signedOut();
  if (signIn.role !== "owner") return forbidden();
  if (!paymentsEnabled()) return refuse(503, "payments_unavailable");

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return refuse(400, "invalid_json");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return refuse(400, "invalid_json");
  const fields = body as Record<string, unknown>;

  const planCode = fields.planCode;
  if (typeof planCode !== "string" || planCode === "" || planCode.length > 32) return refuse(400, "invalid_plan");
  const seats = fields.seats;
  if (typeof seats !== "number" || !Number.isSafeInteger(seats) || seats < 1 || seats > 10000) {
    return refuse(400, "invalid_seats");
  }

  const callbackUrl = `${requestOrigin(request)}/api/subscription/checkout/return`;
  let providerFailed = false;
  let started;
  try {
    started = await startPlanChange(signIn.clinicId, signIn.staffId, { planCode, seats }, async (payment) => {
      try {
        return await paymentProvider().startHostedPayment({ ...payment, callbackUrl });
      } catch (e) {
        providerFailed = true;
        throw e;
      }
    });
  } catch (e) {
    if (!providerFailed) throw e;
    console.error("[payments] plan change could not start the hosted payment");
    return refuse(502, "payment_provider_failed");
  }

  switch (started.status) {
    case "redirect":
      return Response.json({ redirectUrl: started.redirectUrl }, { headers: NO_STORE });
    case "scheduled":
      return Response.json({ scheduled: true }, { headers: NO_STORE });
    case "forbidden":
      return forbidden();
    case "not_allowed":
      return refuse(409, "change_not_allowed");
    case "invalid_plan":
      return refuse(400, "invalid_plan");
    case "no_change":
      return refuse(409, "no_change");
    case "changed":
      return refuse(409, "change_changed");
    case "seats_out_of_range":
      return Response.json(
        { error: "seats_out_of_range", min: started.min, max: started.max },
        { status: 400, headers: NO_STORE },
      );
  }
}
