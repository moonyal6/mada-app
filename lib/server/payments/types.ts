import "server-only";

// The payment provider interface. Amounts are whole halalas (SAR is implied).

/** What the provider reports about a saved card. Never a card number. */
export type MaskedCard = { brand: string; last4: string; expMonth: number; expYear: number };

export type HostedPaymentRequest = { amountHalalas: number; description: string; callbackUrl: string };
export type HostedPaymentStarted = { paymentId: string; redirectUrl: string };
export type HostedPaymentResult =
  | { status: "paid"; paymentId: string; amountHalalas: number; token: string; card: MaskedCard }
  | { status: "declined"; paymentId: string; code: string }
  | { status: "pending"; paymentId: string }
  | { status: "not_found" };

export type ChargeRequest = { token: string; amountHalalas: number; description: string; idempotencyKey: string };
export type ChargeResult =
  | { status: "paid"; paymentId: string; amountHalalas: number }
  | { status: "declined"; paymentId: string; code: string }
  /** No answer (a timeout): the charge may have been taken. Retry with the same key, or wait for a webhook. */
  | { status: "unknown" };

export type RefundResult =
  | { status: "refunded"; paymentId: string; amountHalalas: number } // this refund's amount
  | { status: "refused"; reason: "not_found" | "not_paid" | "exceeds_paid" };

export type WebhookEvent = {
  id: string; // the provider's event id; a re-delivery carries the same id
  type: "payment.paid" | "payment.failed" | "payment.refunded";
  paymentId: string;
  amountHalalas: number;
  occurredAt: string; // ISO 8601, the provider's time of the event
};

export type CardRemovalResult = { status: "deleted" } | { status: "not_found" };

export interface PaymentProvider {
  startHostedPayment(req: HostedPaymentRequest): Promise<HostedPaymentStarted>;
  readHostedPayment(paymentId: string): Promise<HostedPaymentResult>;
  charge(req: ChargeRequest): Promise<ChargeResult>;
  refund(paymentId: string, amountHalalas: number): Promise<RefundResult>;
  /** Deletes the saved card behind a token. Throws when the provider could not be reached or refused; the card may still exist. */
  deleteSavedCard(token: string): Promise<CardRemovalResult>;
  /** The event when `rawBody` and `headers` are a genuine delivery from this provider; otherwise null. Never throws for bad input. */
  verifyWebhook(rawBody: string, headers: Headers): Promise<WebhookEvent | null>;
}
