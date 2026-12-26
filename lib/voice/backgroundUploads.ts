/**
 * What destroyed recorders still hold, for the notice outside the voice box
 * (#103). Data only, so it lives as long as the document does.
 */

export type UploadProblem = "signedOut" | "readOnly" | "offline";
export type BackgroundNotice = {
  state: UploadProblem | "uploading" | null;
  waiting: number;
  lost: number;
};

const EMPTY: BackgroundNotice = { state: null, waiting: 0, lost: 0 };
/** With several states at once, the first one here is shown. */
const PRIORITY = ["signedOut", "readOnly", "offline", "uploading"] as const;

const queues = new Map<object, { waiting: number; state: UploadProblem | "uploading" }>();
const listeners = new Set<() => void>();
let lost = 0;
let notice = EMPTY; // cached: useSyncExternalStore needs a stable object

function emit(): void {
  const all = [...queues.values()];
  const state = PRIORITY.find((p) => all.some((q) => q.state === p)) ?? null;
  const waiting = all.reduce((n, q) => n + q.waiting, 0);
  if (state === notice.state && waiting === notice.waiting && lost === notice.lost) return;
  notice = { state, waiting, lost };
  listeners.forEach((l) => l());
}

export function reportQueue(key: object, waiting: number, problem: UploadProblem | null): void {
  if (waiting === 0) queues.delete(key);
  else queues.set(key, { waiting, state: problem ?? "uploading" });
  emit();
}

export function countLost(): void {
  lost += 1;
  emit();
}

export function dismissLost(): void {
  lost = 0;
  emit();
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const readNotice = () => notice;
export const serverNotice = () => EMPTY;
