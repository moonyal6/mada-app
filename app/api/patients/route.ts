import { createPatient, listPatients, nextFileNo } from "@/lib/server/db";
import { currentSignIn } from "@/lib/server/authSession";
import { changeNotRecorded, currentClinicId, refuseIfReadOnly, signedOut } from "@/lib/server/clinic";
import { isCaseKey } from "@/lib/data/cases";

export const runtime = "nodejs";

export async function GET() {
  const clinicId = await currentClinicId();
  if (!clinicId) return signedOut();
  return Response.json({ patients: await listPatients(clinicId) });
}

/**
 * A new patient. A 201 is recorded as created by the signed-in account
 * (#112): `createPatient` writes the patient and its audit row in one
 * transaction. Nothing in the request chooses the account or the clinic. If
 * the row can't be written the answer is 503 and no patient is saved.
 */
export async function POST(request: Request) {
  const signIn = await currentSignIn();
  if (!signIn) return signedOut();
  const refused = await refuseIfReadOnly(signIn.clinicId);
  if (refused) return refused;
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const caseKey = typeof body.caseKey === "string" ? body.caseKey : "";
  if (!name || !isCaseKey(caseKey)) {
    return Response.json({ error: "invalid_body" }, { status: 400 });
  }
  const created = await createPatient(signIn, {
    name,
    phone: typeof body.phone === "string" ? body.phone.trim() : "",
    fileNo:
      typeof body.fileNo === "string" && body.fileNo.trim()
        ? body.fileNo.trim()
        : await nextFileNo(signIn.clinicId),
    age: typeof body.age === "number" && body.age > 0 ? body.age : null,
    sex: typeof body.sex === "string" ? body.sex : "",
    caseKey,
    complaint: typeof body.complaint === "string" ? body.complaint.trim() : "",
    status: "نشط",
  });
  if (created.status === "unrecorded") return changeNotRecorded();
  return Response.json({ patient: created.patient }, { status: 201 });
}
