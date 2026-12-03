import { redirect } from "next/navigation";
import { currentSignIn } from "@/lib/server/authSession";
import { StaffAdmin } from "@/components/staff/StaffAdmin";

export const dynamic = "force-dynamic";

/**
 * The clinic's team (#49), for its owner: add a therapist, deactivate one.
 * The role is read on every load, so a therapist (or an owner who has since
 * become one) is sent to the dashboard rather than shown an error page.
 */
export default async function StaffPage() {
  const signIn = await currentSignIn();
  if (!signIn) redirect("/signin");
  if (signIn.role !== "owner") redirect("/dashboard");
  return <StaffAdmin />;
}
