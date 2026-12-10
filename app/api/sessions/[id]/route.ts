import { getSession, openSession, patchSession } from "@/lib/server/db";
import { currentSignIn } from "@/lib/server/authSession";
import { accessNotRecorded, changeNotRecorded, signedOut } from "@/lib/server/clinic";
import type { SessionDraftPatch } from "@/lib/types";

export const runtime = "nodejs";

/**
 * The session screen's load. A 200 is recorded as an open of this session by
 * the signed-in account (#111): `openSession` reads the session and its
 * patient and writes the row in one transaction, and the body is built only
 * from its result. Nothing in the request chooses the account. If the row
 * can't be written the answer is 503 with no data.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const signIn = await currentSignIn();
  if (!signIn) return signedOut();
  const opened = await openSession(signIn, id);
  if (opened.status === "not_found") return Response.json({ error: "not_found" }, { status: 404 });
  if (opened.status === "unrecorded") return accessNotRecorded();
  return Response.json({ session: opened.session, patient: opened.patient });
}

const STRING_FIELDS = [
  "dialogue",
  "assessment",
  "dx",
  "date",
  "sessionsCount",
  "frequency",
  "home",
  "follow",
  "pain",
  "advice",
  "planNotes",
  "report",
  "sealDate",
] as const;

/**
 * Draft autosave. Only whitelisted fields ever reach the row. A finished
 * session refuses any PATCH with 409 not_draft, after the 401, 404 and
 * invalid_json checks (#27).
 *
 * A save that changes the stored diagnosis, the report or the report's seal
 * is recorded for the signed-in account (#112): `patchSession` writes the
 * change and its audit rows in one transaction. Nothing in the request
 * chooses the account. If a row can't be written the answer is 503 and
 * nothing of the save is kept, the other fields included. A save that changes
 * none of the three needs no row and is never refused for one.
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const signIn = await currentSignIn();
  if (!signIn) return signedOut();
  if (!(await getSession(signIn.clinicId, id))) {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }

  const patch: SessionDraftPatch = {};
  for (const f of STRING_FIELDS) {
    if (typeof body[f] === "string") patch[f] = body[f] as string;
  }
  if (typeof body.step === "number" && body.step >= 0 && body.step <= 3) {
    patch.step = Math.floor(body.step);
  }
  if (typeof body.sealed === "boolean") patch.sealed = body.sealed;
  if (body.selected && typeof body.selected === "object") {
    patch.selected = body.selected as SessionDraftPatch["selected"];
  }
  if (Array.isArray(body.suggestedDx)) {
    patch.suggestedDx = body.suggestedDx.filter(
      (x): x is string => typeof x === "string",
    );
  }

  const result = await patchSession(signIn, id, patch);
  if (result.status === "patched") return Response.json({ session: result.session });
  if (result.status === "unrecorded") return changeNotRecorded();
  if (result.status === "not_draft") return Response.json({ error: "not_draft" }, { status: 409 });
  return Response.json({ error: "not_found" }, { status: 404 });
}
