import { redirect } from "next/navigation";
import { currentSignIn } from "@/lib/server/authSession";
import { PatientAudit } from "@/components/patient/PatientAudit";

export const dynamic = "force-dynamic";

/**
 * One patient's record of who opened and changed it (#113), for the clinic's
 * owner. The role is read on every load, as on the team page: a therapist (or
 * an owner who has since become one) is sent to the dashboard. No patient
 * data is read here, so an unknown id is the client's card, never a 404.
 */
export default async function PatientAuditPage({ params }: { params: Promise<{ id: string }> }) {
  const signIn = await currentSignIn();
  if (!signIn) redirect("/signin");
  if (signIn.role !== "owner") redirect("/dashboard");
  const { id } = await params;
  return <PatientAudit patientId={id} />;
}
