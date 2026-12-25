import "server-only";
import type { AdherenceSummary, ClinicalSession } from "@/lib/types";
import {
  clinicToday,
  lastLogAt,
  listAdherence,
  listPainLogs,
  listSessions,
} from "./db";

function dayDiff(a: string, b: string): number {
  return Math.round(
    (Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86_400_000,
  );
}

function riyadhDay(iso: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Riyadh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(iso));
}

/** A session that gave the patient a plan: finished, with exercises. */
export function isPlan(s: Pick<ClinicalSession, "status" | "selected">): boolean {
  return s.status === "final" && Object.keys(s.selected).length > 0;
}

/** The day a session's plan starts: the Riyadh day it was finished. */
export function startDay(s: Pick<ClinicalSession, "finishedAt" | "date">): string {
  return s.finishedAt ? riyadhDay(s.finishedAt) : s.date;
}

export function addDays(day: string, n: number): string {
  return new Date(Date.parse(day + "T00:00:00Z") + n * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Exercise-day cells from `firstDay` to `lastDay`, both included: how many
 * were ticked (uncapped) and how many there are. An empty range has none.
 */
export function countCells(
  logs: readonly { day: string; done: boolean }[],
  exCount: number,
  firstDay: string,
  lastDay: string,
): { checked: number; slots: number } {
  return {
    checked: logs.filter((l) => l.done && l.day >= firstDay && l.day <= lastDay).length,
    slots: exCount * Math.max(0, dayDiff(firstDay, lastDay) + 1),
  };
}

/** The plan the patient is currently on: latest finished session with exercises. */
export async function currentPlanSession(
  clinicId: string,
  patientId: string,
): Promise<ClinicalSession | null> {
  return (
    (await listSessions(clinicId, patientId)).find(isPlan) ?? null
  );
}

/**
 * Adherence over the last 7 days (or since the plan started, if newer):
 * checked exercise-day cells / (exercises × days). Null when there is no
 * finished plan — the follow-up screen shows an honest "—", never a made-up
 * percentage.
 */
export async function adherenceForSession(
  clinicId: string,
  session: ClinicalSession,
): Promise<AdherenceSummary> {
  const start = startDay(session);
  const today = clinicToday();
  const weekStart = addDays(today, -6);
  const { checked, slots } = countCells(
    await listAdherence(clinicId, session.id),
    Object.keys(session.selected).length,
    start > weekStart ? start : weekStart,
    // A start day after today still counts as one day.
    start > today ? start : today,
  );

  const pains = await listPainLogs(clinicId, session.id);
  const lastPainRow = pains[pains.length - 1];

  return {
    pct: slots > 0 ? Math.min(100, Math.round((checked / slots) * 100)) : null,
    checked,
    slots,
    lastPain: lastPainRow ? lastPainRow.pain : null,
    lastLogAt: await lastLogAt(clinicId, session.id),
  };
}

export async function adherenceForPatient(
  clinicId: string,
  patientId: string,
): Promise<AdherenceSummary> {
  const plan = await currentPlanSession(clinicId, patientId);
  if (!plan) {
    return { pct: null, checked: 0, slots: 0, lastPain: null, lastLogAt: null };
  }
  return adherenceForSession(clinicId, plan);
}
