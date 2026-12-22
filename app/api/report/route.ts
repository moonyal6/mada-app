/**
 * Report writing. The package is built client-side (the therapist sees the
 * exact text) and drafted server-side behind the API key. Nothing here is
 * persisted — the draft goes back to the wizard, which autosaves it as part
 * of the session row only after the therapist has it on screen.
 *
 * Allowance (#144): a slot is reserved before the model call. A result the
 * model returns counts, even if the client has left; a failure on our side
 * releases the slot. Refusals before the reserve never take a slot. Each
 * regeneration counts again; the manual paste path is not counted.
 */
import { claudeText } from "@/lib/server/claude";
import { REPORT_SYS } from "@/lib/prompts";
import { currentClinicId, refuseIfReadOnly, reportAllowanceUsed, signedOut } from "@/lib/server/clinic";
import { reserveReport, settleReport } from "@/lib/server/db";

export const runtime = "nodejs";

const MAX_PKG_CHARS = 60_000;

// Matches 0033: a reservation lasts 15 minutes, so a live call (10 minutes at
// most) always settles before its slot can be retaken (#144 D9). Change either
// number and the other must follow.
const REPORT_DEADLINE_MS = 600_000;

export async function POST(request: Request) {
  const clinicId = await currentClinicId();
  if (!clinicId) return signedOut();
  const refused = await refuseIfReadOnly(clinicId);
  if (refused) return refused;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }

  const pkg = (body as { pkg?: unknown } | null)?.pkg;
  if (typeof pkg !== "string" || !pkg.trim()) {
    return Response.json({ error: "invalid_body" }, { status: 400 });
  }
  if (pkg.length > MAX_PKG_CHARS) {
    return Response.json({ error: "too_large" }, { status: 413 });
  }

  const slot = await reserveReport(clinicId, "session_report");
  if (slot.answer === "used_up") return reportAllowanceUsed();

  const result = await claudeText({ system: REPORT_SYS, user: pkg, timeoutMs: REPORT_DEADLINE_MS });
  if (!result.ok) {
    if (slot.answer === "reserved") {
      try {
        await settleReport(clinicId, slot.id, "released");
      } catch {
        console.error("[report] release failed");
      }
    }
    const status = result.error === "not_configured" ? 503 : 502;
    return Response.json({ error: result.error }, { status });
  }
  if (slot.answer === "reserved") {
    let settled: string;
    try {
      settled = await settleReport(clinicId, slot.id, "counted");
    } catch {
      return new Response(null, { status: 500 });
    }
    if (settled !== "settled") return new Response(null, { status: 500 });
  }
  return Response.json({ text: result.text });
}
