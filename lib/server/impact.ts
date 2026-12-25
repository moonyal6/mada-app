import "server-only";
import { impactRows } from "./db";
import { addDays, countCells, isPlan, startDay } from "./adherence";
import { MIN_PATIENTS, type ImpactResponse, type Metric, type Period } from "@/lib/impact";

/** The number, unless it rests on too few patients; then nothing about it. */
function atLeastMin<T>(patients: Set<string>, value: () => T): Metric<T> {
  return patients.size < MIN_PATIENTS ? { status: "not_enough_data" } : { status: "ok", ...value() };
}

/** The four impact numbers of one clinic over a period (#275). Aggregates only. */
export async function impactFor(clinicId: string, { from, to }: Period): Promise<ImpactResponse> {
  const data = await impactRows(clinicId, from, to);
  // Newest created first, as impactRows orders them.
  const sessions = data.sessions.map((s) => ({ ...s, start: startDay(s) }));
  const byId = new Map(sessions.map((s) => [s.id, s]));

  // A log counts only for a final session, from its start day on (D3).
  const counted = <L extends { sessionId: string; day: string }>(log: L) => {
    const session = byId.get(log.sessionId);
    return session !== undefined && log.day >= session.start;
  };
  const ticks = data.ticks.filter(counted);
  const pains = data.pains.filter(counted);

  const finished = sessions.filter((s) => s.start >= from && s.start <= to);
  const documented = new Set(finished.map((s) => s.patientId));

  const withExercises = finished.filter(isPlan);
  const handoutPatients = new Set(withExercises.map((s) => s.patientId));
  const logged = new Set([...ticks, ...pains].map((l) => l.sessionId));
  const used = withExercises.filter((s) => logged.has(s.id)).length;

  const ticksBySession = new Map<string, { day: string; done: boolean }[]>();
  for (const { sessionId, day } of ticks) {
    const list = ticksBySession.get(sessionId) ?? [];
    list.push({ day, done: true });
    ticksBySession.set(sessionId, list);
  }

  // One plan applies per day: each newer plan takes over from its start day.
  const planEnd = new Map<string, string>();
  const adherent = new Set<string>();
  let checked = 0;
  let expected = 0;
  for (const plan of sessions.filter(isPlan)) {
    const end = planEnd.get(plan.patientId) ?? to;
    const cells = countCells(
      ticksBySession.get(plan.id) ?? [],
      Object.keys(plan.selected).length,
      plan.start > from ? plan.start : from,
      end,
    );
    checked += Math.min(cells.checked, cells.slots);
    expected += cells.slots;
    if (cells.slots > 0) adherent.add(plan.patientId);
    const dayBefore = addDays(plan.start, -1);
    planEnd.set(plan.patientId, dayBefore < end ? dayBefore : end);
  }

  // Each patient's readings by day, over all their handouts; the latest wins a day.
  const readings = new Map<string, Map<string, { pain: number; updatedAt: string }>>();
  for (const log of pains) {
    const { patientId } = byId.get(log.sessionId)!;
    const days = readings.get(patientId) ?? new Map<string, { pain: number; updatedAt: string }>();
    const kept = days.get(log.day);
    if (!kept || log.updatedAt > kept.updatedAt) days.set(log.day, log);
    readings.set(patientId, days);
  }
  const compared = new Set<string>();
  let changes = 0;
  for (const [patientId, days] of readings) {
    if (days.size < 2) continue;
    const ordered = [...days.keys()].sort();
    compared.add(patientId);
    changes += days.get(ordered[ordered.length - 1])!.pain - days.get(ordered[0])!.pain;
  }

  return {
    period: { from, to },
    minPatients: MIN_PATIENTS,
    sessionsDocumented: atLeastMin(documented, () => ({ sessions: finished.length, patients: documented.size })),
    handoutsUsed: atLeastMin(handoutPatients, () => ({
      percent: Math.round((used / withExercises.length) * 100),
      used,
      sessions: withExercises.length,
      patients: handoutPatients.size,
    })),
    adherence: atLeastMin(adherent, () => ({
      percent: Math.round((checked / expected) * 100),
      checked,
      expected,
      patients: adherent.size,
    })),
    painChange: atLeastMin(compared, () => ({
      // One decimal, half away from zero.
      change: (Math.sign(changes) * Math.round((Math.abs(changes) * 10) / compared.size)) / 10,
      patients: compared.size,
    })),
  };
}
