import { redirect } from "next/navigation";
import { currentSignIn } from "@/lib/server/authSession";
import { clinicName, clinicToday, impactIncluded } from "@/lib/server/db";
import { ImpactView } from "@/components/impact/ImpactView";

export const dynamic = "force-dynamic";

/**
 * The clinic's impact numbers (#276), for its owner. The plan is read on every
 * load; a clinic without the numbers gets a card that says so.
 */
export default async function ImpactPage() {
  const signIn = await currentSignIn();
  if (!signIn) redirect("/signin");
  if (signIn.role !== "owner") redirect("/dashboard");
  const [included, name] = await Promise.all([impactIncluded(signIn.clinicId), clinicName(signIn.clinicId)]);
  return <ImpactView clinicName={name} today={clinicToday()} included={included} />;
}
