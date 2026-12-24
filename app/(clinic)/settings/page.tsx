import { redirect } from "next/navigation";
import { currentSignIn } from "@/lib/server/authSession";
import { clinicLogoVersion, clinicProfile, subscriptionStatus } from "@/lib/server/db";
import { ClinicLogoCard } from "@/components/settings/ClinicLogoCard";
import { ClinicProfileForm } from "@/components/settings/ClinicProfileForm";

export const dynamic = "force-dynamic";

/**
 * The clinic's profile (#267) and logo (#268), for its owner. The role is read
 * on every load, so a therapist is sent to the dashboard. A read-only clinic
 * sees the values and can't change them.
 */
export default async function SettingsPage() {
  const signIn = await currentSignIn();
  if (!signIn) redirect("/signin");
  if (signIn.role !== "owner") redirect("/dashboard");
  const readOnly = (await subscriptionStatus(signIn.clinicId)) === "read_only";
  return (
    <>
      <ClinicProfileForm initial={await clinicProfile(signIn.clinicId)} readOnly={readOnly} />
      <ClinicLogoCard initial={await clinicLogoVersion(signIn.clinicId)} readOnly={readOnly} />
    </>
  );
}
