import { settleCheckoutPayment } from "@/lib/server/checkout";
import { paymentProvider, paymentsEnabled } from "@/lib/server/payments";

export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };
const MAX_BODY = 65536;

const answer = (status: number, body: Record<string, unknown>) => Response.json(body, { status, headers: NO_STORE });

/**
 * The provider's webhook (#138, D15). No session. 404 with no provider; 413
 * over 64 KiB, before anything is verified; 401 when the delivery isn't
 * genuine (one log line, no body or header content); otherwise a paid or
 * failed event settles that payment, re-read from the provider, and a
 * refunded one is acknowledged and ignored. A database error is not caught:
 * the answer is 500 and the provider retries. Nothing is recorded here (#139).
 */
export async function POST(request: Request) {
  if (!paymentsEnabled()) return answer(404, { error: "not_found" });
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY) return answer(413, { error: "payload_too_large" });
  const raw = await request.text();
  if (raw.length > MAX_BODY) return answer(413, { error: "payload_too_large" });
  const event = await paymentProvider().verifyWebhook(raw, request.headers);
  if (!event) {
    console.error("[payments] webhook refused: not verified");
    return answer(401, { error: "invalid_signature" });
  }
  if (event.type === "payment.paid" || event.type === "payment.failed") await settleCheckoutPayment(event.paymentId);
  return answer(200, { ok: true });
}
