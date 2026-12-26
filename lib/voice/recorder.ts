"use client";

/**
 * Segmented voice capture. Instead of one long MediaRecorder stream (whose
 * later chunks aren't independently decodable), the recorder is rotated every
 * SEGMENT_MS so each blob is a standalone playable file. Segments upload as
 * they're produced; a network drop just queues them locally and retries with
 * backoff, so everything captured before (and during) the drop survives.
 * Nothing in a 40-minute session depends on the connection staying up.
 *
 * The same holds when the sign-in ends mid-recording (#68): capture goes on,
 * the queue is kept, and the recorder holds the /signin redirect from a
 * successful start() until it is idle with an empty queue.
 *
 * A destroyed recorder stops capture but keeps uploading what it holds (#103);
 * it reports to the background notice instead of to the box that made it.
 */

import { apiFetch, clearPendingSignIn, holdSignInRedirect, isSignedOut } from "@/lib/api";
import { READ_ONLY_CODE, REFUSED } from "@/lib/readOnly";
import { countLost, reportQueue, type UploadProblem } from "@/lib/voice/backgroundUploads";

export type RecorderSnapshot = {
  phase: "idle" | "starting" | "recording" | "draining" | "stopped" | "error";
  /** Human-readable Arabic error, when phase === "error". */
  error: string | null;
  recordingId: string | null;
  /** Segments captured locally so far. */
  captured: number;
  /** Segments waiting to reach the server (in-flight + queued). */
  pendingUpload: number;
  /** True while uploads are failing and being retried. */
  offline: boolean;
  /** True while uploads are refused because the sign-in has ended. */
  signedOut: boolean;
};

/** An upload refused because the sign-in has ended. */
class SignedOutError extends Error {}
/** An upload refused because the clinic is read-only. */
class ReadOnlyError extends Error {}

/** The segment route's answers that no retry can change. */
const PERMANENT: Record<number, readonly string[]> = {
  400: ["invalid_seq", "empty_body"],
  404: ["not_found"],
  413: ["too_large"],
};

/** The answer's `error` field; "" when unreadable, so the segment is kept. */
async function errorCode(res: Response): Promise<string> {
  try {
    const body = (await res.clone().json()) as { error?: unknown } | null;
    return typeof body?.error === "string" ? body.error : "";
  } catch {
    return "";
  }
}

let holders = 0;

function askBeforeLeaving(e: BeforeUnloadEvent): void {
  e.preventDefault();
  e.returnValue = true;
}

/** The redirect hold plus the leave-page prompt; returns their release (call once). */
function takeHold(): () => void {
  const release = holdSignInRedirect();
  if (holders++ === 0) window.addEventListener("beforeunload", askBeforeLeaving);
  return () => {
    if (--holders === 0) window.removeEventListener("beforeunload", askBeforeLeaving);
    release(); // may redirect, so the listener is already gone
  };
}

type QueueItem = { seq: number; blob: Blob; attempts: number };

const SEGMENT_MS = 15_000;

function pickMime(): string {
  if (typeof MediaRecorder === "undefined") return "";
  for (const t of [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus",
  ]) {
    if (MediaRecorder.isTypeSupported(t)) return t;
  }
  return "";
}

function micError(err: unknown): string {
  const name = err instanceof DOMException ? err.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "الوصول للميكروفون مرفوض — فعّله من إعدادات المتصفح ثم أعد المحاولة.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return "لا يوجد ميكروفون متاح على هذا الجهاز.";
  }
  return "تعذّر تشغيل الميكروفون.";
}

export class SegmentedRecorder {
  private sessionId: string;
  private segmentMs: number;
  private onChange: (s: RecorderSnapshot) => void;

  private snapshot: RecorderSnapshot = {
    phase: "idle",
    error: null,
    recordingId: null,
    captured: 0,
    pendingUpload: 0,
    offline: false,
    signedOut: false,
  };

  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private rotateTimer: ReturnType<typeof setTimeout> | null = null;
  private active = false;
  private mime = "";
  private nextSeq = 0;
  private queue: QueueItem[] = [];
  private uploading = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Releases this recorder's hold on the /signin redirect; null when none is held. */
  private release: (() => void) | null = null;
  /** Set by destroy(); a start() still awaiting must not take a hold or record. */
  private destroyed = false;
  /** True from a segment's recorder.start() until its onstop. */
  private segmentOpen = false;
  /** An upload has failed or been refused since the queue was last empty. */
  private failed = false;
  /** Why the last upload failed; null after one that succeeded. */
  private problem: UploadProblem | null = null;

  constructor(opts: {
    sessionId: string;
    segmentMs?: number;
    onChange: (s: RecorderSnapshot) => void;
  }) {
    this.sessionId = opts.sessionId;
    this.segmentMs = opts.segmentMs ?? SEGMENT_MS;
    this.onChange = opts.onChange;
  }

  private set(patch: Partial<RecorderSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    if (this.destroyed) this.publish();
    else this.onChange(this.snapshot);
  }

  /** A destroyed recorder's queue, for the notice; nothing unless an upload has failed. */
  private publish() {
    reportQueue(this, this.failed ? this.queue.length : 0, this.problem);
  }

  get recordingId(): string | null {
    return this.snapshot.recordingId;
  }

  async start(): Promise<void> {
    if (this.active || this.destroyed) return;
    this.mime = pickMime();
    if (!this.mime) {
      this.set({ phase: "error", error: "هذا المتصفح لا يدعم تسجيل الصوت." });
      return;
    }
    this.set({ phase: "starting", error: null });

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      if (this.destroyed) return;
      this.set({ phase: "error", error: micError(err) });
      return;
    }
    if (this.destroyed) {
      this.stopTracks();
      return;
    }

    let recordingId: string;
    try {
      const res = await apiFetch("/api/recordings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: this.sessionId, mime: this.mime }),
      });
      if (this.destroyed) {
        this.stopTracks();
        return;
      }
      if (res.status === 403) {
        // A read-only clinic (#131): say why, not "check the connection".
        const refusal = (await res.json().catch(() => null)) as { error?: unknown } | null;
        if (refusal?.error === READ_ONLY_CODE) {
          this.stopTracks();
          if (this.destroyed) return;
          this.set({ phase: "error", error: REFUSED });
          return;
        }
      }
      if (!res.ok) throw new Error(String(res.status));
      recordingId = ((await res.json()) as { id: string }).id;
      if (this.destroyed) {
        this.stopTracks();
        return;
      }
    } catch {
      this.stopTracks();
      if (this.destroyed) return;
      this.set({
        phase: "error",
        error: "تعذّر فتح التسجيل على الخادم — تحقّق من الاتصال ثم أعد المحاولة.",
      });
      return;
    }

    this.release = takeHold();
    this.active = true;
    this.nextSeq = 0;
    this.set({ phase: "recording", recordingId, captured: 0, pendingUpload: 0 });
    this.beginSegment();
  }

  /** Stops capture; resolves after the upload queue drains (or keeps retrying). */
  stop(): void {
    if (!this.active) return;
    this.active = false;
    if (this.rotateTimer) clearTimeout(this.rotateTimer);
    if (this.recorder && this.recorder.state !== "inactive") {
      this.recorder.stop(); // flushes the final segment via onstop
    } else {
      this.finishIfDrained();
    }
    this.stopTracks();
    this.set({ phase: this.queue.length ? "draining" : "stopped" });
  }

  /** Unmount: capture stops at once; queued audio keeps uploading (#103). */
  destroy(): void {
    this.destroyed = true;
    this.active = false;
    if (this.rotateTimer) clearTimeout(this.rotateTimer);
    try {
      if (this.recorder && this.recorder.state !== "inactive") this.recorder.stop(); // flushes via onstop
    } catch {
      this.segmentOpen = false; // no onstop is coming; the hold must not stick
    }
    this.stopTracks();
    this.releaseIfIdle();
    this.publish(); // a queue that had already failed shows at once
  }

  /** Gives the redirect hold back once nothing is left to capture or upload, whatever the phase. */
  private releaseIfIdle() {
    if (this.release && !this.active && !this.segmentOpen && this.queue.length === 0) {
      const release = this.release;
      this.release = null;
      release();
    }
  }

  private stopTracks() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
  }

  private beginSegment() {
    if (!this.active || !this.stream) return;
    const chunks: BlobPart[] = [];
    let recorder: MediaRecorder;
    try {
      // 32 kbps Opus is plenty for dictation and keeps each 15s segment ~60KB —
      // four times less to retry over flaky clinic wifi than Chrome's default.
      recorder = new MediaRecorder(this.stream, {
        mimeType: this.mime,
        audioBitsPerSecond: 32_000,
      });
    } catch {
      this.active = false;
      this.stopTracks();
      this.set({ phase: "error", error: "تعذّر تشغيل مسجّل الصوت." });
      this.releaseIfIdle();
      return;
    }
    this.recorder = recorder;
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };
    recorder.onstop = () => {
      this.segmentOpen = false;
      const blob = new Blob(chunks, { type: this.mime });
      if (blob.size > 0) {
        const seq = this.nextSeq++;
        this.queue.push({ seq, blob, attempts: 0 });
        this.set({
          captured: this.nextSeq,
          pendingUpload: this.queue.length,
        });
        void this.pumpUploads();
      }
      if (this.active) {
        this.beginSegment();
      } else {
        this.finishIfDrained();
      }
    };
    recorder.onerror = () => {
      // Recorder died mid-segment; salvage what we have and restart.
      if (recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch {
          /* ignored */
        }
      }
    };
    recorder.start();
    this.segmentOpen = true;
    this.rotateTimer = setTimeout(() => {
      if (recorder.state !== "inactive") recorder.stop();
    }, this.segmentMs);
  }

  private async pumpUploads(): Promise<void> {
    if (this.uploading) return;
    this.uploading = true;
    if (this.retryTimer) clearTimeout(this.retryTimer); // no timer may outlive an empty queue
    while (this.queue.length > 0) {
      const item = this.queue[0];
      try {
        const res = await apiFetch(
          `/api/recordings/${this.snapshot.recordingId}/segments/${item.seq}`,
          { method: "PUT", body: item.blob },
        );
        if (!res.ok) {
          if (await isSignedOut(res)) throw new SignedOutError();
          const code = await errorCode(res);
          if (res.status === 403 && code === READ_ONLY_CODE) throw new ReadOnlyError();
          // Mounted: a 413 (oversized) is dropped rather than blocking forever.
          // Destroyed: only the route's permanent answers are dropped.
          const drop = this.destroyed
            ? (PERMANENT[res.status]?.includes(code) ?? false)
            : res.status === 413;
          if (!drop) throw new Error(String(res.status));
          if (this.destroyed) {
            clearPendingSignIn(); // these codes come after the route's sign-in check
            this.failed = true;
            countLost();
          }
        }
        this.queue.shift();
        this.problem = null;
        if (this.queue.length === 0) this.failed = false;
        this.set({ pendingUpload: this.queue.length, offline: false, signedOut: false });
        this.releaseIfIdle();
      } catch (err) {
        item.attempts += 1;
        const backoff = Math.min(15_000, 1000 * 2 ** Math.min(item.attempts, 4));
        this.failed = true;
        this.problem =
          err instanceof SignedOutError ? "signedOut" : err instanceof ReadOnlyError ? "readOnly" : "offline";
        const signedOut = this.problem === "signedOut";
        this.set({ signedOut, offline: !signedOut, pendingUpload: this.queue.length });
        this.uploading = false;
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => void this.pumpUploads(), backoff);
        return;
      }
    }
    this.uploading = false;
    this.releaseIfIdle();
    this.finishIfDrained();
  }

  private finishIfDrained() {
    this.releaseIfIdle();
    if (!this.active && this.queue.length === 0 && this.snapshot.phase !== "error") {
      this.set({ phase: "stopped", pendingUpload: 0, offline: false });
    }
  }
}
