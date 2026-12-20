import { redirect } from "next/navigation";
import { currentSignIn } from "@/lib/server/authSession";
import { cancellationState, checkoutPlans, ownerBilling, planChangeState, renewalPaymentState } from "@/lib/server/db";
import { paymentSimulator, paymentsEnabled } from "@/lib/server/payments";
import { PAY_DUE_IN_PROGRESS, isCheckoutOutcome } from "@/lib/subscription";
import { SubscriptionView } from "@/components/subscription/SubscriptionView";
import { CancelForm } from "@/components/subscription/CancelForm";
import { ChangeForm } from "@/components/subscription/ChangeForm";
import { CheckoutForm } from "@/components/subscription/CheckoutForm";
import { PayDueForm } from "@/components/subscription/PayDueForm";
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
 * paid plan here (#138); every other case shows the contact line. An active
 * owner may also cancel, and a cancelled one may undo (#142).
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
  const canPay = paymentsEnabled() && (view.status === "trialing" || view.status === "comped" || view.status === "read_only");
  // #140: a past_due or read_only owner may be able to pay the open renewal invoice.
  const payState =
    paymentsEnabled() && (view.status === "past_due" || view.status === "read_only")
      ? await renewalPaymentState(signIn.clinicId, signIn.staffId)
      : ({ state: "none" } as const);
  const plans = canPay && payState.state === "none" ? await checkoutPlans() : [];
  // #141: an active owner may change seats or plan.
  const change =
    paymentsEnabled() && view.status === "active" ? await planChangeState(signIn.clinicId, signIn.staffId) : null;
  // #142: an active owner may cancel; the owner who cancelled may undo until the period ends.
  const cancel =
    paymentsEnabled() && (view.status === "active" || view.status === "cancelled")
      ? await cancellationState(signIn.clinicId, signIn.staffId)
      : null;
  const outcome = checkout !== null && isCheckoutOutcome(checkout) ? checkout : null;
  const existing =
    payState.state === "payable" ? (
      <PayDueForm amountHalalas={payState.amountHalalas} />
    ) : payState.state === "in_progress" ? (
      <p data-billing="pay-in-progress">{PAY_DUE_IN_PROGRESS}</p>
    ) : plans.length > 0 ? (
      <CheckoutForm plans={plans} />
    ) : change !== null ? (
      <ChangeForm change={change} seatsUsed={view.seatsUsed} />
    ) : null;
  const form =
    cancel === null ? (
      existing
    ) : (
      <>
        {existing}
        <CancelForm cancel={cancel} />
      </>
    );
  const showPayer = outcome === "pending" && payment !== null && payment !== "" && paymentSimulator() !== null;
  return (
    <SubscriptionView
      view={view}
      outcome={outcome}
      showContact={form === null}
      form={form}
      scheduled={change?.scheduled ?? null}
      payer={showPayer ? <SimulatedPayer paymentId={payment} /> : null}
    />
  );
}
