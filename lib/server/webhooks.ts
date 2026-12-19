import "server-only";
import { markWebhookProcessed, receiveWebhook } from "@/lib/server/db";
import { settleCheckoutPayment } from "@/lib/server/checkout";
import type { WebhookEvent } from "@/lib/server/payments";

/**
 * Handles one verified provider event (#139, D12 to D14): records it first,
 * then settles a checkout payment once, re-read from the provider. A repeat,
 * a mismatch or an already-processed event does nothing more. Never logs the
 * body, a signature, a token or a card field. A database error is logged with
 * its function and SQLSTATE and rethrown, so the route answers 500 and the
 * provider retries.
 */
export async function handlePaymentWebhook(event: WebhookEvent): Promise<void> {
  try {
    const r = await receiveWebhook(event);
    if (r.delivery === "mismatch") {
      console.error(`[payments] webhook mismatch: ${event.id}`);
      return;
    }
    if (r.processed) {
      if (r.delivery === "new" && r.outcome === "conflict") {
        console.error(`[payments] webhook conflict: ${event.id} (${event.paymentId})`);
      }
      return;
    }
    if (r.kind !== "checkout") return;
    const result = await settleCheckoutPayment(event.paymentId);
    if (result !== "pending") await markWebhookProcessed(event.id, `checkout_${result}`);
  } catch (e) {
    const m =
      e instanceof Error && /^(webhook_receive|webhook_processed|checkout_\w+) failed: \w+$/.test(e.message)
        ? e.message
        : "unexpected error";
    console.error(`[payments] webhook failed: ${event.id} (${m})`);
    throw e;
  }
}
