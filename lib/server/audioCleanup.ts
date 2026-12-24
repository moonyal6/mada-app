import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as Sentry from "@sentry/nextjs";
import { RECORDINGS_DIR, listClinicIds, removeRecordingFile, segmentFileStates } from "@/lib/server/db";

// The scheduled cleanup of leftover audio (#265). Log lines and Sentry events
// carry fixed words and codes only: never a recording id, a file name or a path
// (the one id allowed is the clinic_id tag on a failed clinic's event).
// Deletion goes only through removeRecordingFile; this module writes no rows.

const WEEK_MS = 604_800_000;

export type CleanupCounts = {
  done: number;
  expired: number;
  orphaned: number;
  kept: number;
  failed: number;
  clinics_failed: number;
};

const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();

/** `off` when no usable secret is set, `ok` for a matching bearer token, else `refused`. */
export function cleanupAccess(request: Request): "off" | "ok" | "refused" {
  const secret = (process.env.MADA_AUDIO_CLEANUP_SECRET ?? "").trim();
  if (secret.length < 32) return "off";
  const m = /^Bearer (.*)$/i.exec(request.headers.get("authorization") ?? "");
  if (!m) return "refused";
  return timingSafeEqual(digest(m[1]), digest(secret)) ? "ok" : "refused";
}

function extFor(mime: string): string {
  if (mime.includes("mp4")) return "mp4";
  if (mime.includes("ogg")) return "ogg";
  return "webm";
}

function codeOf(e: unknown): string {
  const code = typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : "unknown";
}

const NAME = /^(0|[1-9][0-9]*)\.(webm|mp4|ogg)$/;

type Known = { mime: string; segs: Map<number, string> };

export async function runAudioCleanup(): Promise<CleanupCounts | "failed"> {
  const counts: CleanupCounts = { done: 0, expired: 0, orphaned: 0, kept: 0, failed: 0, clinics_failed: 0 };
  const fileFailures = new Map<string, number>();
  const fileFailed = (code: string) => {
    counts.failed++;
    fileFailures.set(code, (fileFailures.get(code) ?? 0) + 1);
  };
  try {
    const cutoff = Date.now() - WEEK_MS;
    const ids = await listClinicIds();
    const top = await fs.promises.readdir(RECORDINGS_DIR, { withFileTypes: true });

    const candidates: { dir: string; name: string }[] = [];
    for (const d of top) {
      if (!d.isDirectory()) continue;
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(path.join(RECORDINGS_DIR, d.name), { withFileTypes: true });
      } catch (e) {
        fileFailed(codeOf(e));
        continue;
      }
      for (const e of entries) if (e.isFile()) candidates.push({ dir: d.name, name: e.name });
    }
    const dirsWithFiles = [...new Set(candidates.map((c) => c.dir))];

    const known = new Map<string, Known>();
    let anyClinicFailed = false;
    for (const id of ids) {
      try {
        const rows = await segmentFileStates(id, dirsWithFiles);
        for (const r of rows) {
          let k = known.get(r.recordingId);
          if (!k) {
            k = { mime: r.mime, segs: new Map() };
            known.set(r.recordingId, k);
          }
          if (r.seq !== null && r.status !== null) k.segs.set(r.seq, r.status);
        }
      } catch (e) {
        counts.clinics_failed++;
        anyClinicFailed = true;
        const code = codeOf(e);
        Sentry.captureException(new Error(`audio-cleanup: clinic failed (${code})`), {
          tags: { job: "audio-cleanup", stage: "clinic", clinic_id: id, code },
        });
      }
    }

    for (const { dir, name } of candidates) {
      const rec = known.get(dir);
      if (!rec && anyClinicFailed) {
        counts.kept++;
        continue;
      }
      let klass: "done" | "expired" | "orphaned" = "orphaned";
      const m = NAME.exec(name);
      if (rec && m && Number(m[1]) <= 100000 && m[2] === extFor(rec.mime)) {
        const status = rec.segs.get(Number(m[1]));
        if (status !== undefined) klass = status === "done" ? "done" : "expired";
      }
      let st: fs.Stats;
      try {
        st = await fs.promises.lstat(path.join(RECORDINGS_DIR, dir, name));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") fileFailed(codeOf(e));
        continue;
      }
      if (!st.isFile()) continue;
      if (klass !== "done" && st.mtimeMs > cutoff) {
        counts.kept++;
        continue;
      }
      const r = await removeRecordingFile(dir, name);
      if (r.outcome === "deleted") counts[klass]++;
      else if (r.outcome === "failed") fileFailed(codeOf({ code: r.code }));
    }

    for (const [code, n] of fileFailures) {
      Sentry.captureException(new Error(`audio-cleanup: ${n} file failure(s) (${code})`), {
        tags: { job: "audio-cleanup", stage: "file", code },
      });
    }
    console.log(
      `[audio-cleanup] done=${counts.done} expired=${counts.expired} orphaned=${counts.orphaned} kept=${counts.kept} failed=${counts.failed} clinics_failed=${counts.clinics_failed}`,
    );
    await flush();
    return counts;
  } catch (e) {
    const code = codeOf(e);
    console.error(`[audio-cleanup] run failed (${code})`);
    Sentry.captureException(new Error(`audio-cleanup: run failed (${code})`), {
      tags: { job: "audio-cleanup", stage: "run", code },
    });
    await flush();
    return "failed";
  }
}

async function flush(): Promise<void> {
  try {
    await Sentry.flush(2000);
  } catch {
    // Reporting must never change the run's answer.
  }
}
