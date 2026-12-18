import "server-only";
import { createFakeProvider, type FakeProvider } from "./fake";
import type { PaymentProvider } from "./types";

export type {
  ChargeRequest,
  ChargeResult,
  HostedPaymentRequest,
  HostedPaymentResult,
  HostedPaymentStarted,
  MaskedCard,
  PaymentProvider,
  RefundResult,
  WebhookEvent,
} from "./types";

// The only place that knows which provider runs. An empty value means no
// provider. The fake is allowed only where the deployment name is empty or
// "staging": any other name is refused, so a misspelt name fails closed. The
// same rule as the login-code sender, copied rather than shared.

let fake: FakeProvider | null = null;

/** Throws when the configuration must not run; returns the chosen provider name, or "" for none. */
function chosenProvider(): "" | "fake" {
  const provider = (process.env.MADA_PAYMENTS ?? "").trim().toLowerCase();
  if (provider === "") return "";
  if (provider !== "fake") {
    // The value is never printed: it may be something pasted into the wrong variable.
    throw new Error("payment provider refused: MADA_PAYMENTS names no known provider (known: fake)");
  }
  const environment = (process.env.RAILWAY_ENVIRONMENT_NAME ?? "").trim().toLowerCase();
  if (environment !== "" && environment !== "staging") {
    throw new Error(`payment provider "fake" refused: RAILWAY_ENVIRONMENT_NAME is "${environment}" (allowed: empty or "staging")`);
  }
  return "fake";
}

/** Called at server start: throws when the configured provider must not run here. */
export function checkPaymentsConfig(): void {
  chosenProvider();
}

/** The payment provider of this process. Checks the configuration on every call. */
export function paymentProvider(): PaymentProvider {
  if (chosenProvider() === "") throw new Error("no payment provider: MADA_PAYMENTS is not set");
  fake ??= createFakeProvider();
  return fake;
}
