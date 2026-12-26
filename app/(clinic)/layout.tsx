import type { Viewport } from "next";
import type { ReactNode } from "react";
import { redirect } from "next/navigation";
import { ClinicShell } from "@/components/layout/ClinicShell";
import { trialDaysLeft } from "@/lib/trial";
import { graceDaysLeft } from "@/lib/subscription";
import { currentSignIn } from "@/lib/server/authSession";
import { clinicName, staffName, subscriptionBanner } from "@/lib/server/db";

// On a tablet the on-screen keyboard shrinks the page instead of covering it.
export const viewport: Viewport = { interactiveWidget: "resizes-content" };

export default async function ClinicLayout({ children }: { children: ReactNode }) {
  // A full page load of any clinic page needs a live session (#47). This
  // layout does not re-render on client-side navigation, so every API route
  // also checks for itself.
  const signIn = await currentSignIn();
  if (!signIn) redirect("/signin");
  // The clinic's and the account's names, read on every full page load (no
  // cache), so a rename shows on the next load.
  const [clinic, account, b] = await Promise.all([
    clinicName(signIn.clinicId),
    staffName(signIn.clinicId, signIn.staffId),
    subscriptionBanner(signIn.clinicId),
  ]);
  return (
    <ClinicShell
      clinicName={clinic}
      staffName={account}
      isOwner={signIn.role === "owner"}
      readOnly={b?.status === "read_only"}
      trialDaysLeft={b?.status === "trialing" && b.periodEnd ? trialDaysLeft(b.periodEnd, new Date()) : null}
      pastDueDaysLeft={b?.status === "past_due" && b.periodEnd ? graceDaysLeft(b.periodEnd, new Date()) : null}
    >
      {children}
    </ClinicShell>
  );
}
