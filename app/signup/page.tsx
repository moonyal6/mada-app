import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { currentSignIn } from "@/lib/server/authSession";
import { SignUpForm } from "@/components/auth/SignUpForm";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "مدى — إنشاء حساب العيادة",
};

/**
 * Clinic sign-up (#273): an open page for a new owner. A visitor already
 * signed in is sent to the dashboard.
 */
export default async function SignUpPage() {
  if (await currentSignIn()) redirect("/dashboard");
  return <SignUpForm />;
}
