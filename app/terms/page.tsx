import type { Metadata } from "next";
import { LegalPage, LegalPlaceholder } from "@/components/legal/LegalPage";

export const metadata: Metadata = {
  title: "مدى — شروط الاستخدام",
};

export default function TermsPage() {
  return (
    <LegalPage title="شروط الاستخدام">
      <LegalPlaceholder />
    </LegalPage>
  );
}
