import { cookies } from "next/headers";
import { getRecording, getSegment, segmentAudioExists, setSegmentStatus } from "@/lib/server/db";
import { AUDIO_EXPIRED_MESSAGE, enqueueSegment } from "@/lib/server/transcribe/queue";
import { currentClinicId, refuseIfReadOnly, signedOut } from "@/lib/server/clinic";
import { STT_COOKIE, normalizeSttChoice } from "@/lib/stt";

export const runtime = "nodejs";

function extFor(mime: string): string {
  if (mime.includes("mp4")) return "mp4";
  if (mime.includes("ogg")) return "ogg";
  return "webm";
}

/**
 * The visible retry: puts a failed segment back on the queue, under the
 * device's *current* provider choice — the usual reason to retry is having
 * just switched provider.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string; seq: string }> },
) {
  const { id, seq: seqRaw } = await params;
  const clinicId = await currentClinicId();
  if (!clinicId) return signedOut();
  const refused = await refuseIfReadOnly(clinicId);
  if (refused) return refused;
  const seq = Number(seqRaw);
  const segment = await getSegment(clinicId, id, seq);
  if (!segment) return Response.json({ error: "not_found" }, { status: 404 });
  if (segment.status !== "done") {
    const rec = await getRecording(clinicId, id);
    if (!rec) return Response.json({ error: "not_found" }, { status: 404 });
    if (!(await segmentAudioExists(id, seq, extFor(rec.mime)))) {
      const n = await setSegmentStatus(clinicId, id, seq, "failed", { error: AUDIO_EXPIRED_MESSAGE, provider: "", note: "" });
      if (n === 0) return Response.json({ error: "already_done" }, { status: 409 });
      return Response.json({ error: "audio_expired" }, { status: 410 });
    }
  }
  const preferred = normalizeSttChoice((await cookies()).get(STT_COOKIE)?.value);
  const n = await setSegmentStatus(clinicId, id, seq, "uploaded", { error: "", provider: "", note: "", preferred });
  if (n === 0) return Response.json({ error: "already_done" }, { status: 409 });
  await enqueueSegment(clinicId, id, seq);
  return Response.json({ ok: true });
}
