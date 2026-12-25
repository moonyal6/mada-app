import type { Metadata } from "next";
import { LegalPage, LegalPlaceholder } from "@/components/legal/LegalPage";

export const metadata: Metadata = {
  title: "مدى — سياسة الخصوصية",
};

export default function PrivacyPage() {
  return (
    <LegalPage title="سياسة الخصوصية">
      <LegalPlaceholder />
    </LegalPage>
  );
}
