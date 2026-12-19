import { handlePaymentWebhook } from "@/lib/server/webhooks";
import { paymentProvider, paymentsEnabled } from "@/lib/server/payments";

export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };
const MAX_BODY = 65536;

const answer = (status: number, body: Record<string, unknown>) => Response.json(body, { status, headers: NO_STORE });

/**
 * The provider's webhook (#138, D15). No session. 404 with no provider; 413
 * over 64 KiB, before anything is verified; 401 when the delivery isn't
 * genuine (one log line, no body or header content). Every verified event is
 * recorded first (#139); a paid or failed checkout payment then settles,
 * re-read from the provider, and a refunded one is recorded as ignored. A
 * database error is not caught: the answer is 500 and the provider retries.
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
  await handlePaymentWebhook(event);
  return answer(200, { ok: true });
}
