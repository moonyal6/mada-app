import { currentSignIn } from "@/lib/server/authSession";
import { forbidden, signedOut } from "@/lib/server/clinic";
import { paymentSimulator } from "@/lib/server/payments";

export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

const answer = (status: number, body: Record<string, unknown>) => Response.json(body, { status, headers: NO_STORE });

/**
 * The fake payer and the fake webhook queue (#138, D13, Q9), for the staging
 * page. It needs an owner's session, though it isn't per clinic. Checked in
 * order: 401, 403, 404 with no simulator; then `{ action: "complete",
 * paymentId, outcome: "succeed" | "decline" }` (200, or 409 not_pending) or
 * `{ action: "webhooks", duplicate?, order? }` (200 `{ deliveries }`); anything
 * else is 400 invalid_request.
 */
export async function POST(request: Request) {
  const signIn = await currentSignIn();
  if (!signIn) return signedOut();
  if (signIn.role !== "owner") return forbidden();
  const simulator = paymentSimulator();
  if (!simulator) return answer(404, { error: "not_found" });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return answer(400, { error: "invalid_request" });
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return answer(400, { error: "invalid_request" });
  const fields = body as Record<string, unknown>;

  if (fields.action === "complete") {
    const { paymentId, outcome } = fields;
    if (typeof paymentId !== "string" || paymentId === "" || (outcome !== "succeed" && outcome !== "decline")) {
      return answer(400, { error: "invalid_request" });
    }
    try {
      simulator.completeHostedPayment(paymentId, outcome);
    } catch {
      return answer(409, { error: "not_pending" });
    }
    return answer(200, { ok: true });
  }
  if (fields.action === "webhooks") {
    const { duplicate, order } = fields;
    if (duplicate !== undefined && typeof duplicate !== "boolean") return answer(400, { error: "invalid_request" });
    if (order !== undefined && order !== "as_occurred" && order !== "reversed") return answer(400, { error: "invalid_request" });
    return answer(200, { deliveries: simulator.takeWebhooks({ duplicate, order }) });
  }
  return answer(400, { error: "invalid_request" });
}
