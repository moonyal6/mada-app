import { paymentsEnabled } from "@/lib/server/payments";
import { renewalsAccess, runRenewals } from "@/lib/server/renewals";

export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

const answer = (status: number, body: Record<string, unknown>) => Response.json(body, { status, headers: NO_STORE });

/**
 * The renewal pass (#139), called by a scheduler with a bearer secret. No
 * session and no body. 404 with no provider or no usable secret; 401 for a
 * wrong one (one log line, no header content); 409 while another pass runs;
 * otherwise 200 with the counts. A database error is not caught: the answer
 * is 500 and the next call resumes.
 */
export async function POST(request: Request) {
  if (!paymentsEnabled()) return answer(404, { error: "not_found" });
  const access = renewalsAccess(request);
  if (access === "off") return answer(404, { error: "not_found" });
  if (access === "refused") {
    console.error("[payments] renewals refused: bad secret");
    return answer(401, { error: "unauthorized" });
  }
  const counts = await runRenewals();
  if (counts === "running") return answer(409, { error: "renewals_running" });
  return answer(200, { ok: true, counts });
}
