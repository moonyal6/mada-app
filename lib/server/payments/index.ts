import "server-only";
import { createFakeProvider, type FakeProvider } from "./fake";
import type { PaymentProvider } from "./types";

export type {
  CardRemovalResult,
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
export type { WebhookDelivery } from "./fake";

/** What a route may drive on the fake: the payer's page, the webhook queue and the queued charge outcomes (#139). */
export type PaymentSimulator = Pick<FakeProvider, "completeHostedPayment" | "takeWebhooks" | "queueChargeOutcomes" | "queueCardRemovalOutcomes">;

declare global {
  var __madaPaymentsFake: FakeProvider | undefined;
}

// The only place that knows which provider runs. An empty value means no
// provider. The fake is allowed only where the deployment name is empty or
// "staging": any other name is refused, so a misspelt name fails closed. The
// same rule as the login-code sender, copied rather than shared.

// The fake is held on globalThis, not in the module: each route is bundled
// on its own, and a module-level instance would give every route a separate
// fake that has never heard of the others' payments (#138).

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
  globalThis.__madaPaymentsFake ??= createFakeProvider();
  return globalThis.__madaPaymentsFake;
}

/** True when a provider is chosen. Checks the configuration, so a refused one throws. */
export function paymentsEnabled(): boolean {
  return chosenProvider() !== "";
}

/**
 * The provider's test controls, or null when there is none (#138). Only the
 * fake has them; a route never needs to know which provider runs.
 */
export function paymentSimulator(): PaymentSimulator | null {
  if (chosenProvider() !== "fake") return null;
  return paymentProvider() as FakeProvider;
}
