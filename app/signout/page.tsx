import type { Metadata } from "next";
import { SignOutForm } from "@/components/auth/SignOutForm";

export const metadata: Metadata = {
  title: "مدى — تسجيل الخروج",
};

/** Sign-out (#46): a confirm button that posts to /api/auth/signout. Never a GET sign-out. */
export default function SignOutPage() {
  return <SignOutForm />;
}
