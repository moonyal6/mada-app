// The impact numbers (#275): limits, the answer's shape and the period rules.

/** A number resting on fewer distinct patients than this is not shown. */
export const MIN_PATIENTS = 5;
export const MAX_PERIOD_DAYS = 366;

export const INVALID_PERIOD_MESSAGE = "اختر فترة صحيحة لا تتجاوز اليوم ولا تزيد على ٣٦٦ يوماً.";

/** The 403 of a clinic whose plan lacks `impact_dashboard` (#276). */
export const NOT_IN_PLAN_CODE = "not_in_plan";
export const NOT_IN_PLAN_MESSAGE = "أرقام العيادة غير مشمولة في خطتك الحالية.";

/** Calendar days in Riyadh, YYYY-MM-DD, both included. */
export type Period = { from: string; to: string };

export type Metric<T> = ({ status: "ok" } & T) | { status: "not_enough_data" };

export type ImpactResponse = {
  period: Period;
  minPatients: number;
  sessionsDocumented: Metric<{ sessions: number; patients: number }>;
  handoutsUsed: Metric<{ percent: number; used: number; sessions: number; patients: number }>;
  adherence: Metric<{ percent: number; checked: number; expected: number; patients: number }>;
  painChange: Metric<{ change: number; patients: number }>;
};

/** Midnight UTC of a real YYYY-MM-DD date, or null. */
function dayMs(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const ms = Date.parse(value + "T00:00:00Z");
  // The round trip rejects dates that roll over, such as 30 February.
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== value) return null;
  return ms;
}

/** The period a request asks for, or null when it isn't a valid one. */
export function parsePeriod(from: string | null, to: string | null, today: string): Period | null {
  if (from === null || to === null) return null;
  const fromMs = dayMs(from);
  const toMs = dayMs(to);
  if (fromMs === null || toMs === null || from > to || to > today) return null;
  if ((toMs - fromMs) / 86_400_000 + 1 > MAX_PERIOD_DAYS) return null;
  return { from, to };
}

/** The last `days` calendar days ending today, both included. */
export function presetPeriod(today: string, days: number): Period {
  const from = new Date(Date.parse(today + "T00:00:00Z") - (days - 1) * 86_400_000);
  return { from: from.toISOString().slice(0, 10), to: today };
}
