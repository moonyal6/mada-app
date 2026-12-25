import { redirect } from "next/navigation";
import { DashboardView } from "@/components/dashboard/DashboardView";
import type { FirstRun } from "@/lib/firstRun";
import { currentSignIn } from "@/lib/server/authSession";
import { firstRunSteps, subscriptionStatus } from "@/lib/server/db";

export const dynamic = "force-dynamic";

/**
 * The dashboard, with the first-run guide's steps (#274) read on every load. A
 * failed read only drops the guide.
 */
export default async function DashboardPage() {
  const signIn = await currentSignIn();
  if (!signIn) redirect("/signin");
  let guide: FirstRun | null = null;
  try {
    // A read-only clinic can't do any of the steps (#274 D5).
    if ((await subscriptionStatus(signIn.clinicId)) !== "read_only") {
      guide = {
        clinicId: signIn.clinicId,
        isOwner: signIn.role === "owner",
        steps: await firstRunSteps(signIn.clinicId),
      };
    }
  } catch (e) {
    console.error("first-run guide not read", e);
  }
  return <DashboardView guide={guide} />;
}
