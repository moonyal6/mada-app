import type { ReactNode } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { ClinicShell } from "@/components/layout/ClinicShell";
import { currentSignIn } from "@/lib/server/authSession";
import { clinicName } from "@/lib/server/db";
import { THERAPIST_COOKIE, decodeTherapistCookie } from "@/lib/therapist";

export default async function ClinicLayout({ children }: { children: ReactNode }) {
  // A full page load of any clinic page needs a live session (#47). This
  // layout does not re-render on client-side navigation, so every API route
  // also checks for itself.
  if (!(await cookies()).has("mada_session")) redirect("/signin");
  const signIn = await currentSignIn();
  const name = signIn ? await clinicName(signIn.clinicId) : "";
  // The device's chosen therapist, read here so server and client render the
  // same sidebar (no hydration mismatch, no flash of the fallback name).
  const therapist = decodeTherapistCookie(
    (await cookies()).get(THERAPIST_COOKIE)?.value,
  );
  return (
    <ClinicShell initialTherapist={therapist} clinicName={name}>
      {children}
    </ClinicShell>
  );
}
