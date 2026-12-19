import "server-only";
import { paymentProvider } from "@/lib/server/payments";
import { recordCheckoutDeclined, recordCheckoutPaid } from "@/lib/server/db";

/**
 * The origin the payer is sent back to (#138, D14): https when the first
 * `x-forwarded-proto` value is https or the deployment has a name (the rule
 * the session cookie follows), else http. The host is the first
 * `x-forwarded-host` entry, else `host`.
 */
export function requestOrigin(request: Request): string {
  const first = (value: string | null) => (value ?? "").split(",")[0].trim();
  const secure =
    first(request.headers.get("x-forwarded-proto")).toLowerCase() === "https" ||
    (process.env.RAILWAY_ENVIRONMENT_NAME ?? "").trim() !== "";
  const host = first(request.headers.get("x-forwarded-host")) || first(request.headers.get("host")) || new URL(request.url).host;
  return `${secure ? "https" : "http"}://${host}`;
}

export type SettleOutcome = "paid" | "declined" | "pending" | "not_applied" | "unknown";

/** Four digits from whatever the provider sent: digits only, the last four, zero-padded. */
function maskedLast4(value: string): string {
  return value.replace(/\D/g, "").slice(-4).padStart(4, "0");
}

/** Display fields only: the database refuses what its CHECKs refuse, so a quirk here must not roll back an activation. */
function normalisedCard(card: { brand: string; last4: string; expMonth: number; expYear: number }) {
  const month = Number.isInteger(card.expMonth) ? Math.min(12, Math.max(1, card.expMonth)) : 1;
  const year = Number.isInteger(card.expYear) && card.expYear >= 0 && card.expYear <= 99 ? 2000 + card.expYear : card.expYear;
  return {
    brand: card.brand.trim() === "" ? "unknown" : card.brand,
    last4: maskedLast4(card.last4),
    expMonth: month,
    expYear: year,
  };
}

function logNotApplied(paymentId: string, result: string): void {
  console.error(`[payments] checkout payment not applied: ${paymentId} (${result})`);
}

/**
 * Settles one hosted payment (#138, D4): reads the provider, never the
 * redirect or a webhook body, then makes one database call. Safe to repeat.
 * First-time anomalies log one line; repeats log nothing. A database error
 * logs its function and SQLSTATE (never a token or card field) and is
 * rethrown, so a webhook answers 500 and the provider retries.
 */
export async function settleCheckoutPayment(paymentId: string): Promise<SettleOutcome> {
  const hosted = await paymentProvider().readHostedPayment(paymentId);
  if (hosted.status === "not_found") return "unknown";
  if (hosted.status === "pending") return "pending";
  try {
    if (hosted.status === "declined") {
      const result = await recordCheckoutDeclined(paymentId, hosted.code);
      if (result === "declined" || result === "already") return "declined";
      if (result === "conflict_paid") {
        logNotApplied(paymentId, result);
        return "paid";
      }
      if (result === "conflict") {
        logNotApplied(paymentId, result);
        return "not_applied";
      }
      return "unknown";
    }
    const result = await recordCheckoutPaid(paymentId, {
      amountHalalas: hosted.amountHalalas,
      token: hosted.token,
      card: normalisedCard(hosted.card),
    });
    if (result === "activated" || result === "already_activated") return "paid";
    if (result === "unknown_payment") return "unknown";
    if (result === "not_applied" || result === "amount_mismatch" || result === "conflict") logNotApplied(paymentId, result);
    return "not_applied";
  } catch (e) {
    const detail = e instanceof Error && /^checkout_\w+ failed: \w+$/.test(e.message) ? e.message : "unexpected error";
    console.error(`[payments] checkout settle failed: ${paymentId} (${detail})`);
    throw e;
  }
}
