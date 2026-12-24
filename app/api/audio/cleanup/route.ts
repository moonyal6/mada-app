import { cleanupAccess, runAudioCleanup } from "@/lib/server/audioCleanup";

export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

const answer = (status: number, body: Record<string, unknown>) => Response.json(body, { status, headers: NO_STORE });

/**
 * The scheduled cleanup of leftover audio (#265), called with a bearer secret.
 * No session and no body. 404 with no usable secret; 401 for a wrong one (one
 * log line, no header content); 500 when the run could not start; otherwise
 * 200 with the counts.
 */
export async function POST(request: Request) {
  const access = cleanupAccess(request);
  if (access === "off") return answer(404, { error: "not_found" });
  if (access === "refused") {
    console.error("[audio-cleanup] refused: bad secret");
    return answer(401, { error: "unauthorized" });
  }
  const r = await runAudioCleanup();
  if (r === "failed") return answer(500, { error: "cleanup_failed" });
  return answer(200, { ok: true, counts: r });
}
