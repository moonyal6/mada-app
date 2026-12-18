/**
 * The trial's days left and its sentences (#134). No directive and no
 * server-only, so the server layout and the shell can both use it.
 */
import { toAr } from "@/lib/arabic";

export const TRIAL_ENDED = "انتهت الفترة التجريبية للعيادة.";

export const TRIAL_OWNER = "للاشتراك في خطة مدفوعة تواصل مع فريق مدى.";

// Riyadh is UTC+3 with no DST, so a fixed offset gives its calendar day.
const riyadhDay = (d: Date): number => Math.floor((d.getTime() + 3 * 3600_000) / 86_400_000);

/**
 * Whole Riyadh calendar days from `now` to `end`; can be 0 or negative. Assumes
 * `end` is a Riyadh midnight: a hand-set midday end reads "ended" from 00:00 that day.
 */
export function trialDaysLeft(end: Date, now: Date): number {
  return riyadhDay(end) - riyadhDay(now);
}

export function trialText(n: number): string {
  return n >= 1 ? `العيادة في الفترة التجريبية. الأيام المتبقية: ${toAr(n)}.` : TRIAL_ENDED;
}
