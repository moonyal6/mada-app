import Link from "next/link";
import { redirect } from "next/navigation";
import { clinicLogoVersion, clinicProfile, listSessions } from "@/lib/server/db";
import { currentClinicId } from "@/lib/server/clinic";
import { SessionWizard } from "@/components/session/SessionWizard";
import { Icon } from "@/components/icons";

export const dynamic = "force-dynamic";

/**
 * The clinical session module. With ?id= it opens that session; without it,
 * it returns to the most recent draft (the prototype's "come back to the
 * ongoing session" behaviour) or shows the pick-a-patient empty state.
 */
export default async function SessionPage({
  searchParams,
}: {
  searchParams: Promise<{ id?: string }>;
}) {
  const { id } = await searchParams;
  const clinicId = await currentClinicId();
  if (!clinicId) redirect("/signin");
  const sessionId =
    id ?? (await listSessions(clinicId)).find((s) => s.status === "draft")?.id ?? null;

  if (!sessionId) {
    return (
      <div className="card">
        <div className="empty">
          <Icon name="session" strokeWidth={1.5} />
          <div>اختر مريضاً من سجل المرضى لبدء جلسة سريرية.</div>
          <Link
            href="/patients"
            className="btn btn-primary btn-sm"
            style={{ marginTop: 14 }}
          >
            فتح سجل المرضى
          </Link>
        </div>
      </div>
    );
  }

  // For the printed handout. Only these three fields reach the client.
  const [{ name, phone }, logoVersion] = await Promise.all([clinicProfile(clinicId), clinicLogoVersion(clinicId)]);

  return <SessionWizard sessionId={sessionId} clinic={{ name, phone, logo: logoVersion !== null }} />;
}
