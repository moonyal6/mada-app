"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ApiError, apiGet, apiSend } from "@/lib/api";
import { OPEN_REFUSED, isOpenRefused } from "@/lib/openRefused";
import { toAr } from "@/lib/arabic";
import { caseLabel } from "@/lib/format";
import { therapistOf } from "@/lib/therapist";
import { SESS_STEPS } from "@/lib/data/steps";
import { useToast } from "@/components/ui/ToastProvider";
import { useNavRefresh } from "@/components/layout/nav-refresh";
import { Empty } from "@/components/ui/bits";
import { StepAssess } from "./StepAssess";
import { StepPlan } from "./StepPlan";
import { StepReport } from "./StepReport";
import { StepHandout } from "./StepHandout";
import type { ClinicalSession, ClinicIdentity, Patient, SessionDraftPatch } from "@/lib/types";

/** Toast and hint when a save finds the session already finished (#27). */
const LATE_EDITS = "جلسة منتهية — لم تُحفظ التعديلات الأخيرة";

/** The server refused a save because the session is no longer a draft. */
function isNotDraft(e: unknown): boolean {
  return e instanceof ApiError && e.status === 409 && e.code === "not_draft";
}

/** The wizard-persisted subset — what autosave sends. */
function draftPayload(s: ClinicalSession): SessionDraftPatch {
  return {
    step: s.step,
    dialogue: s.dialogue,
    assessment: s.assessment,
    dx: s.dx,
    date: s.date,
    sessionsCount: s.sessionsCount,
    frequency: s.frequency,
    home: s.home,
    follow: s.follow,
    pain: s.pain,
    advice: s.advice,
    planNotes: s.planNotes,
    selected: s.selected,
    suggestedDx: s.suggestedDx,
    report: s.report,
    sealed: s.sealed,
    sealDate: s.sealDate,
  };
}

export function SessionWizard({ sessionId, clinic }: { sessionId: string; clinic: ClinicIdentity }) {
  const router = useRouter();
  const toast = useToast();
  const refreshNav = useNavRefresh();

  const [session, setSession] = useState<ClinicalSession | null>(null);
  const [patient, setPatient] = useState<Patient | null>(null);
  const [missing, setMissing] = useState(false);
  // The session whose open the server refused because it could not be
  // recorded (#111). Kept as an id and compared with `sessionId` in render:
  // the wizard stays mounted across a switch (#82), and a refusal of one
  // session must not show on another. A successful load clears it.
  const [refusedId, setRefusedId] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [retryTick, setRetryTick] = useState(0);
  const [finishing, setFinishing] = useState(false);
  const [lateEditsLost, setLateEditsLost] = useState(false);
  const lastSavedRef = useRef("");
  // Set for the whole of this tab's own finish(): an autosave that gets
  // not_draft meanwhile lost to that finish, not to another tab.
  const finishingRef = useRef(false);
  // The session on screen (#82). The /session segment is keyed without its
  // search params, so a switch to another session keeps this wizard mounted;
  // a reply that lands later for the old one is checked against this id.
  // Read only in handlers, timers and promise callbacks, never in render.
  const liveIdRef = useRef(sessionId);
  // The session whose not_draft was already handled (#84).
  const notDraftIdRef = useRef<string | null>(null);
  // Autosaves sent and not yet answered: printing waits for them.
  const inFlightRef = useRef(new Set<Promise<unknown>>());
  // The session being saved for print, as an id for the same reason as refusedId.
  const [printingId, setPrintingId] = useState<string | null>(null);

  useEffect(() => {
    liveIdRef.current = sessionId;
    let cancelled = false;
    apiGet<{ session: ClinicalSession; patient: Patient }>(
      `/api/sessions/${sessionId}`,
    )
      .then(({ session: s, patient: p }) => {
        if (cancelled) return;
        setRefusedId(null);
        lastSavedRef.current = JSON.stringify(draftPayload(s));
        setSession(s);
        setLateEditsLost(false);
        setSaveState("idle");
        setPatient(p);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        if (isOpenRefused(e)) setRefusedId(sessionId);
        else setMissing(true);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  const update = useCallback(
    (patch: Partial<ClinicalSession>) =>
      setSession((s) => (s ? { ...s, ...patch } : s)),
    [],
  );

  // A patch from a reply sent for one session lands only on that session's
  // row (#97): a suggest reply that arrives after a switch is dropped, not
  // merged into the session now on screen. Like appendDialogue below, compare
  // with the row on screen (s.id), not liveIdRef, which moves to the new id
  // before the new row lands. #98 reuses this for the report reply.
  const updateFor = useCallback(
    (forId: string, patch: Partial<ClinicalSession>) =>
      setSession((s) => {
        if (!s) return s;
        if (s.id !== forId) return s;
        return { ...s, ...patch };
      }),
    [],
  );

  // A transcript is applied only to the session its recording was opened for
  // (#96). A poll reply already in flight when a switch unmounts the VoiceBox
  // still lands here. Compare with the row on screen (s.id), not liveIdRef:
  // liveIdRef moves to the new id as soon as the load effect runs, while the
  // old row is still shown and its autosave still PATCHes the old session.
  const appendDialogue = useCallback((text: string, forId: string) => {
    setSession((s) => {
      if (!s) return s;
      if (s.id !== forId) return s;
      return { ...s, dialogue: s.dialogue ? s.dialogue + "\n" + text : text };
    });
  }, []);

  // A save answered 409 not_draft: the session was finished elsewhere. Stop
  // saving (status "final" ends autosave and the pagehide flush; "idle" clears
  // a pending retry), say the late edits weren't kept, and reload the row so
  // the server's text replaces the unsaved one. If the reload fails, the local
  // "final" stands. A 409 for a session no longer on screen (#82) changes
  // nothing: no state, no toast, no reload. A second 409 for the same session
  // (finish() and an in-flight autosave, or two autosaves) changes nothing
  // either (#84).
  const onNotDraft = useCallback(
    (savedId: string) => {
      if (savedId !== liveIdRef.current) return;
      if (notDraftIdRef.current === savedId) return;
      notDraftIdRef.current = savedId;
      setSaveState("idle");
      setLateEditsLost(true);
      setSession((s) => (s ? { ...s, status: "final" } : s));
      toast(LATE_EDITS);
      apiGet<{ session: ClinicalSession }>(`/api/sessions/${savedId}`)
        .then(({ session: s }) => {
          if (savedId !== liveIdRef.current) return;
          lastSavedRef.current = JSON.stringify(draftPayload(s));
          setSession(s);
        })
        .catch(() => {});
    },
    [toast],
  );

  // Autosave: debounced, deduped by snapshot so an untouched resume doesn't
  // churn updatedAt; on failure the retry effect below re-runs it every 4s
  // until it lands. Off while this tab is finishing: finish() sends the
  // latest edits itself.
  useEffect(() => {
    if (!session || session.status !== "draft" || finishing) return;
    const payload = draftPayload(session);
    const json = JSON.stringify(payload);
    if (json === lastSavedRef.current) return;
    const timer = setTimeout(async () => {
      const savedId = session.id;
      setSaveState("saving");
      try {
        const sent = apiSend(`/api/sessions/${savedId}`, "PATCH", payload);
        inFlightRef.current.add(sent);
        const settled = () => {
          inFlightRef.current.delete(sent);
        };
        void sent.then(settled, settled);
        await sent;
        // Another session is on screen now (#82): its hint isn't ours to set.
        if (savedId !== liveIdRef.current) return;
        lastSavedRef.current = json;
        setSaveState("saved");
      } catch (e) {
        if (isNotDraft(e)) {
          // Lost to this tab's own finish: nothing to tell, nothing to retry.
          if (finishingRef.current) setSaveState("idle");
          else onNotDraft(savedId);
          return;
        }
        if (savedId !== liveIdRef.current) return;
        setSaveState("error");
      }
    }, 800);
    return () => clearTimeout(timer);
  }, [session, retryTick, finishing, onNotDraft]);

  // Retry: while the last save failed, re-run autosave after 4s. Keyed on
  // saveState only, so the timer is cleared when the state leaves "error"
  // (a retry starts, not_draft sets "idle") and when the wizard unmounts.
  useEffect(() => {
    if (saveState !== "error") return;
    const timer = setTimeout(() => setRetryTick((t) => t + 1), 4000);
    return () => clearTimeout(timer);
  }, [saveState]);

  // Flush pending changes if the tab closes mid-debounce.
  useEffect(() => {
    const flush = () => {
      if (!session || session.status !== "draft") return;
      const json = JSON.stringify(draftPayload(session));
      if (json === lastSavedRef.current) return;
      void fetch(`/api/sessions/${session.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: json,
        keepalive: true,
      });
    };
    window.addEventListener("pagehide", flush);
    return () => window.removeEventListener("pagehide", flush);
  }, [session]);

  const refused = refusedId === sessionId;
  if (refused || missing) {
    return (
      <div className="card">
        <Empty icon="session">
          {refused ? OPEN_REFUSED : "الجلسة غير موجودة."}
          <div style={{ marginTop: 14 }}>
            <Link href="/patients" className="btn btn-primary btn-sm">
              فتح سجل المرضى
            </Link>
          </div>
        </Empty>
      </div>
    );
  }
  if (!session || !patient) return null;

  const setStep = (i: number) => update({ step: i });

  const finish = async () => {
    finishingRef.current = true;
    setFinishing(true);
    try {
      // Make sure the latest edits are on the row before finalising.
      await apiSend(`/api/sessions/${session.id}`, "PATCH", draftPayload(session));
      await apiSend(`/api/sessions/${session.id}/finish`, "POST");
      toast("حُفظت الجلسة");
      refreshNav();
      router.push(`/patients/${patient.id}`);
    } catch (e) {
      finishingRef.current = false;
      setFinishing(false);
      // Only the PATCH can answer not_draft: finished elsewhere first.
      if (isNotDraft(e)) onNotDraft(session.id);
      else toast("تعذّر حفظ الجلسة");
    }
  };

  // Leaves for the print page, which shows what is stored: save first what is
  // on screen and not yet saved. With nothing pending, send nothing, so a stale
  // tab can't overwrite a newer report.
  const printReport = async () => {
    const savedId = session.id;
    setPrintingId(savedId);
    try {
      if (session.status === "draft") {
        await Promise.allSettled([...inFlightRef.current]);
        if (savedId !== liveIdRef.current) {
          setPrintingId(null);
          return;
        }
        const payload = draftPayload(session);
        const json = JSON.stringify(payload);
        if (json !== lastSavedRef.current) {
          await apiSend(`/api/sessions/${savedId}`, "PATCH", payload);
          if (savedId !== liveIdRef.current) {
            setPrintingId(null);
            return;
          }
          lastSavedRef.current = json;
        }
      }
      // Finishing started meanwhile: leaving now could abort it.
      if (finishingRef.current) {
        setPrintingId(null);
        return;
      }
      window.location.assign(`/report/${savedId}`);
      // Cleared so Back from the page cache doesn't find the buttons stuck.
      setPrintingId(null);
    } catch (e) {
      setPrintingId(null);
      if (savedId !== liveIdRef.current) return;
      if (!isNotDraft(e)) toast("تعذّر حفظ الجلسة");
      else if (!finishingRef.current) onNotDraft(savedId);
    }
  };

  const saveHint =
    session.status !== "draft"
      ? lateEditsLost
        ? LATE_EDITS
        : "جلسة منتهية"
      : saveState === "saving"
        ? "يحفظ…"
        : saveState === "error"
          ? "تعذّر الحفظ — يُعاد تلقائياً"
          : saveState === "saved"
            ? "حُفظ تلقائياً"
            : "";

  return (
    <>
      <div className="no-print" style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 16 }}>
        <Link href={`/patients/${patient.id}`} className="btn btn-ghost btn-sm">
          → {patient.name}
        </Link>
        <span className="badge grey">{caseLabel(patient.caseKey)}</span>
        <span className="meta" style={{ fontSize: 12, color: "var(--muted)" }}>
          المعالج: {therapistOf(session)}
        </span>
        <div style={{ flex: 1 }} />
        <span
          className="meta"
          style={{
            fontSize: 12,
            color: saveState === "error" || lateEditsLost ? "var(--danger)" : "var(--muted)",
          }}
        >
          {saveHint}
        </span>
      </div>
      <div className="wiz-steps no-print">
        {SESS_STEPS.map((t, i) => (
          <div
            key={t}
            className={`wiz-step ${i === session.step ? "on" : i < session.step ? "done" : ""}`}
            onClick={() => setStep(i)}
          >
            <span className="n">{i < session.step ? "✓" : toAr(i + 1)}</span>
            {t}
          </div>
        ))}
      </div>

      <div>
        {session.step === 0 ? (
          // Keyed by session (#97): the suggestion panel, spinner and error
          // line are local state, so a switch must start them fresh.
          <StepAssess
            key={session.id}
            session={session}
            update={update}
            updateFor={updateFor}
            appendDialogue={appendDialogue}
          />
        ) : session.step === 1 ? (
          <StepPlan session={session} patient={patient} update={update} />
        ) : session.step === 2 ? (
          <StepReport
            session={session}
            patient={patient}
            update={update}
            printing={printingId === session.id}
            onPrint={printReport}
          />
        ) : (
          <StepHandout session={session} patient={patient} clinic={clinic} />
        )}
      </div>

      <div className="no-print" style={{ display: "flex", gap: 10, marginTop: 18 }}>
        {session.step > 0 ? (
          <button className="btn btn-ghost" onClick={() => setStep(session.step - 1)}>
            السابق
          </button>
        ) : null}
        <div style={{ flex: 1 }} />
        {session.step < 3 ? (
          <button className="btn btn-primary" onClick={() => setStep(session.step + 1)}>
            التالي
          </button>
        ) : session.status === "draft" ? (
          <button className="btn btn-primary" onClick={finish} disabled={finishing}>
            إنهاء وحفظ الجلسة
          </button>
        ) : null}
      </div>
    </>
  );
}
