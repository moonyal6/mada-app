import { redirect } from "next/navigation";
import { currentSignIn } from "@/lib/server/authSession";
import { checkoutPlans, ownerBilling } from "@/lib/server/db";
import { paymentSimulator, paymentsEnabled } from "@/lib/server/payments";
import { isCheckoutOutcome } from "@/lib/subscription";
import { SubscriptionView } from "@/components/subscription/SubscriptionView";
import { CheckoutForm } from "@/components/subscription/CheckoutForm";
import { SimulatedPayer } from "@/components/subscription/SimulatedPayer";

export const dynamic = "force-dynamic";

/** A search parameter's value when it is one plain string, else null. */
function one(v: string | string[] | undefined): string | null {
  return typeof v === "string" ? v : null;
}

/**
 * The clinic's Mada subscription (#137), for its owner. The role is read on
 * every load, so a therapist (or an owner who has since become one) is sent
 * to the dashboard. It works in every subscription status, read-only included.
 * With a payment provider, a trialing, comped or read-only clinic can start a
 * paid plan here (#138); every other case shows the contact line.
 */
export default async function SubscriptionPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const signIn = await currentSignIn();
  if (!signIn) redirect("/signin");
  if (signIn.role !== "owner") redirect("/dashboard");
  const params = await searchParams;
  const checkout = one(params.checkout);
  const payment = one(params.payment);
  const view = await ownerBilling(signIn.clinicId);
  const paymentsOn = paymentsEnabled();
  const canPay = paymentsOn && (view.status === "trialing" || view.status === "comped" || view.status === "read_only");
  const plans = canPay ? await checkoutPlans() : [];
  const outcome = paymentsOn && checkout !== null && isCheckoutOutcome(checkout) ? checkout : null;
  const showForm = plans.length > 0;
  const showPayer = outcome === "pending" && payment !== null && payment !== "" && paymentSimulator() !== null;
  return (
    <SubscriptionView
      view={view}
      outcome={outcome}
      showContact={!showForm}
      form={showForm ? <CheckoutForm plans={plans} /> : null}
      payer={showPayer ? <SimulatedPayer paymentId={payment} /> : null}
    />
  );
}
