import { createSession, getPatient, openSessionList } from "@/lib/server/db";
import { accessNotRecorded, refuseIfReadOnly, signedOut } from "@/lib/server/clinic";
import { currentSignIn } from "@/lib/server/authSession";

export const runtime = "nodejs";

/**
 * The clinic's sessions, or one patient's with `?patientId=`. A 200 is
 * recorded as an open of each distinct patient listed, by the signed-in
 * account (#111): `openSessionList` reads the list and writes the rows in
 * one transaction, all or none. An empty list is 200 and records nothing.
 * `patientId` only filters the list; nothing in the request chooses the
 * account. If a row can't be written the answer is 503 with no data.
 */
export async function GET(request: Request) {
  const signIn = await currentSignIn();
  if (!signIn) return signedOut();
  const patientId =
    new URL(request.url).searchParams.get("patientId") ?? undefined;
  const opened = await openSessionList(signIn, patientId);
  if (opened.status === "unrecorded") return accessNotRecorded();
  return Response.json({ sessions: opened.sessions });
}

/**
 * Start a fresh draft session for a patient as the signed-in account: the
 * row records the account (`staff_id`) and is stamped with its name (#48).
 * Nothing in the request chooses the therapist.
 */
export async function POST(request: Request) {
  const signIn = await currentSignIn();
  if (!signIn) return signedOut();
  const clinicId = signIn.clinicId;
  const refused = await refuseIfReadOnly(clinicId);
  if (refused) return refused;
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }
  const patientId = body.patientId;
  if (typeof patientId !== "string" || !(await getPatient(clinicId, patientId))) {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  return Response.json(
    { session: await createSession(clinicId, patientId, signIn.staffId) },
    { status: 201 },
  );
}
