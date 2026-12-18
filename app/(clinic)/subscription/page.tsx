import { redirect } from "next/navigation";
import { currentSignIn } from "@/lib/server/authSession";
import { ownerBilling } from "@/lib/server/db";
import { SubscriptionView } from "@/components/subscription/SubscriptionView";

export const dynamic = "force-dynamic";

/**
 * The clinic's Mada subscription (#137), for its owner. The role is read on
 * every load, so a therapist (or an owner who has since become one) is sent
 * to the dashboard. It works in every subscription status, read-only included.
 */
export default async function SubscriptionPage() {
  const signIn = await currentSignIn();
  if (!signIn) redirect("/signin");
  if (signIn.role !== "owner") redirect("/dashboard");
  return <SubscriptionView view={await ownerBilling(signIn.clinicId)} />;
}
