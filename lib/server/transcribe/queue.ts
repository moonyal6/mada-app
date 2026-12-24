import "server-only";
import {
  deleteSegmentAudio,
  getRecording,
  listClinicIds,
  listPendingSegments,
  segmentAudioExists,
  segmentPath,
  segmentPreference,
  setSegmentStatus,
  transcriptTailBefore,
} from "../db";
import { SttError } from "./errors";
import { providerConcurrency, transcribeFile } from "./index";

/**
 * In-process transcription queue. Segments arrive faster than a local model
 * can chew through them; this serialises the work, retries once when the
 * failure was transient, and leaves anything still broken in `failed` (with
 * an Arabic explanation) for the visible retry button.
 *
 * Survives dev HMR via globalThis; survives a server restart by re-enqueuing
 * every `uploaded`/`transcribing` row, in every clinic, on first load.
 */

export const AUDIO_EXPIRED_MESSAGE =
  "انتهت مدة حفظ الملف الصوتي لهذا المقطع (٧ أيام من رفعه) فحُذف، ولا يمكن إعادة تفريغه. اكتب ما قيل فيه يدوياً.";

/** `clinicId` is the clinic every db call for the job acts for (#10). */
type Job = { clinicId: string; recordingId: string; seq: number; attempt: number };

type QueueState = {
  jobs: Job[];
  running: number;
  /** `<recordingId>:<seq>` of each job being transcribed right now. */
  active: Set<string>;
  /** Set on the first call, so concurrent callers wait for one recovery. */
  recovery: Promise<void> | null;
};

declare global {
  var __madaSttQueue: QueueState | undefined;
}

function state(): QueueState {
  if (!globalThis.__madaSttQueue) {
    globalThis.__madaSttQueue = { jobs: [], running: 0, active: new Set(), recovery: null };
  }
  // A dev server hot-reloaded from before `active` existed keeps its old state.
  globalThis.__madaSttQueue.active ??= new Set();
  return globalThis.__madaSttQueue;
}

const keyOf = (recordingId: string, seq: number) => `${recordingId}:${seq}`;

function extFor(mime: string): string {
  if (mime.includes("mp4")) return "mp4";
  if (mime.includes("ogg")) return "ogg";
  return "webm";
}

/**
 * Re-enqueue segments that were pending when the server last stopped. Runs
 * once per process. Every caller waits for that one run, so a segment
 * enqueued meanwhile can't be pushed twice. A failed run isn't retried, and
 * only the caller that started it sees the error.
 */
export function recoverPending(): Promise<void> {
  const s = state();
  if (s.recovery) return s.recovery;
  const recovery = (async () => {
    let found = 0;
    for (const clinicId of await listClinicIds()) {
      const rows = await listPendingSegments(clinicId);
      for (const r of rows) {
        s.jobs.push({ clinicId, recordingId: r.recordingId, seq: r.seq, attempt: 0 });
      }
      found += rows.length;
    }
    if (found) pump();
  })();
  s.recovery = recovery.catch(() => {});
  return recovery;
}

export async function enqueueSegment(clinicId: string, recordingId: string, seq: number): Promise<void> {
  const s = state();
  await recoverPending();
  // Waiting or already running: either way it is handled. The first upload
  // after a start needs the second check: recovery finds its row, queues it
  // and starts it before we get here.
  if (
    !s.active.has(keyOf(recordingId, seq)) &&
    !s.jobs.some((j) => j.recordingId === recordingId && j.seq === seq)
  ) {
    s.jobs.push({ clinicId, recordingId, seq, attempt: 0 });
  }
  pump();
}

function pump(): void {
  const s = state();
  while (s.running < providerConcurrency() && s.jobs.length > 0) {
    const job = s.jobs.shift()!;
    const key = keyOf(job.recordingId, job.seq);
    s.running += 1;
    s.active.add(key);
    void run(job).finally(() => {
      s.active.delete(key);
      s.running -= 1;
      pump();
    });
  }
}

async function run(job: Job): Promise<void> {
  const rec = await getRecording(job.clinicId, job.recordingId);
  if (!rec) return;
  if ((await setSegmentStatus(job.clinicId, job.recordingId, job.seq, "transcribing")) === 0) return;
  if (!(await segmentAudioExists(job.recordingId, job.seq, extFor(rec.mime)))) {
    await setSegmentStatus(job.clinicId, job.recordingId, job.seq, "failed", { error: AUDIO_EXPIRED_MESSAGE });
    return;
  }
  let committed = false;
  try {
    const result = await transcribeFile({
      filePath: segmentPath(job.recordingId, job.seq, extFor(rec.mime)),
      mime: rec.mime,
      prompt: (await transcriptTailBefore(job.clinicId, job.recordingId, job.seq)) || undefined,
      preferred: await segmentPreference(job.clinicId, job.recordingId, job.seq),
    });
    committed =
      (await setSegmentStatus(job.clinicId, job.recordingId, job.seq, "done", {
        text: result.text,
        provider: result.provider,
        note: result.note,
        error: "",
      })) === 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const transient = err instanceof SttError ? err.transient : true;
    if (job.attempt < 1 && transient) {
      // One automatic retry after a short pause — transient network blips.
      // Quota, key and unreadable-audio failures won't change in 4s: fail now
      // so the therapist sees why instead of waiting.
      const n = await setSegmentStatus(job.clinicId, job.recordingId, job.seq, "uploaded", { error: message });
      if (n === 1) {
        setTimeout(() => {
          state().jobs.push({ ...job, attempt: job.attempt + 1 });
          pump();
        }, 4000);
      }
    } else {
      await setSegmentStatus(job.clinicId, job.recordingId, job.seq, "failed", { error: message });
    }
  }
  // Only after the text is stored (1 row). 0 = row gone; done over done is harmless (unlink sees ENOENT).
  if (committed) await deleteSegmentAudio(job.recordingId, job.seq, extFor(rec.mime));
}
