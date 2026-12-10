import { finishSession, getSession } from "@/lib/server/db";
import { currentSignIn } from "@/lib/server/authSession";
import { changeNotRecorded, signedOut } from "@/lib/server/clinic";

export const runtime = "nodejs";

/**
 * Finishes a draft session. The first finish is recorded for the signed-in
 * account (#112): `finishSession` marks the session final, creates its
 * invoice and writes the audit row in one transaction. Nothing in the request
 * chooses the account, and the body is never read. If the row can't be
 * written the answer is 503: the session stays a draft and no invoice is
 * kept. A repeat finish changes nothing, needs no row and answers 200.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const signIn = await currentSignIn();
  if (!signIn) return signedOut();
  if (!(await getSession(signIn.clinicId, id))) {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  const done = await finishSession(signIn, id);
  if (done.status === "unrecorded") return changeNotRecorded();
  return Response.json({ session: done.session });
}
