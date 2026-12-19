import { currentSignIn } from "@/lib/server/authSession";
import { forbidden, signedOut } from "@/lib/server/clinic";
import { undoPlanChange } from "@/lib/server/db";
import { paymentsEnabled } from "@/lib/server/payments";

export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

const refuse = (status: number, error: string) => Response.json({ error }, { status, headers: NO_STORE });

/**
 * Cancels the clinic's scheduled plan or seat change (#141), for its owner.
 * The body is ignored. Checked in order: 401, 403, 503 payments_unavailable;
 * then the database's answers: 200 `{ undone: true }`, 409 nothing_scheduled,
 * 403, 409 change_not_allowed.
 */
export async function POST() {
  const signIn = await currentSignIn();
  if (!signIn) return signedOut();
  if (signIn.role !== "owner") return forbidden();
  if (!paymentsEnabled()) return refuse(503, "payments_unavailable");

  const result = await undoPlanChange(signIn.clinicId, signIn.staffId);
  switch (result) {
    case "undone":
      return Response.json({ undone: true }, { headers: NO_STORE });
    case "nothing_scheduled":
      return refuse(409, "nothing_scheduled");
    case "forbidden":
      return forbidden();
    case "not_allowed":
      return refuse(409, "change_not_allowed");
  }
}
