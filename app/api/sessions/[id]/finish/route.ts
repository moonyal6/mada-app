import { finishSession, getSession } from "@/lib/server/db";
import { currentClinicId, signedOut } from "@/lib/server/clinic";

export const runtime = "nodejs";

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const clinicId = await currentClinicId();
  if (!clinicId) return signedOut();
  if (!(await getSession(clinicId, id))) {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  return Response.json({ session: await finishSession(clinicId, id) });
}
