import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { currentSignIn } from "@/lib/server/authSession";
import { SignInForm } from "@/components/auth/SignInForm";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "مدى — تسجيل الدخول",
};

/**
 * Sign-in (#46): identifier, then code, in client state, so the identifier
 * never appears in a URL. A visitor already signed in is sent to the
 * dashboard. Nothing requires sign-in yet; that is #47.
 */
export default async function SignInPage() {
  if (await currentSignIn()) redirect("/dashboard");
  return <SignInForm />;
}
