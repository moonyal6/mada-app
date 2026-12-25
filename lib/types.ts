import type { CaseKey } from "./data/cases";

export type { CaseKey };

/** A catalogue exercise (case library, AI suggestion, or manual entry). */
export type LibraryExercise = {
  id: string;
  ar: string;
  en: string;
  /** Placeholder wording — the clinical lead replaces this before the pilot. */
  desc: string;
  /** Real video URL the handout QR encodes. Empty = honest "no video" tile. */
  video: string;
  /** Illustration path under /public. Schematic placeholder, not clinical art. */
  image: string;
};

/** An exercise that made it into the session basket. */
export type SelectedExercise = {
  ar: string;
  en: string;
  desc: string;
  /** Video URL (QR target). Editable per-session by the therapist. */
  url: string;
  image?: string;
  source: "case" | "added";
};

export type Patient = {
  id: string;
  name: string;
  phone: string;
  fileNo: string;
  age: number | null;
  sex: string;
  caseKey: CaseKey;
  complaint: string;
  status: string;
  createdAt: string;
};

export type Appointment = {
  id: string;
  patientId: string;
  date: string;
  time: string;
  type: string;
  status: string;
};

export type InvoiceItem = { desc: string; amount: number };

export type Invoice = {
  id: string;
  patientId: string;
  date: string;
  items: InvoiceItem[];
  total: number;
  paid: boolean;
};

export type InventoryItem = {
  id: string;
  name: string;
  qty: number;
  min: number;
  unit: string;
};

export type SessionStatus = "draft" | "final";

export type ClinicalSession = {
  id: string;
  patientId: string;
  status: SessionStatus;
  /**
   * Who ran the session: stamped once at creation from the signed-in
   * account's name, and never patched. Rows from before #48 were backfilled
   * by 0007.
   */
  therapistName: string;
  step: number;
  dialogue: string;
  assessment: string;
  dx: string;
  date: string;
  sessionsCount: string;
  frequency: string;
  home: string;
  follow: string;
  pain: string;
  advice: string;
  planNotes: string;
  selected: Record<string, SelectedExercise>;
  /** Model-proposed impressions, kept for review/audit. Never auto-applied. */
  suggestedDx: string[];
  report: string;
  sealed: boolean;
  sealDate: string;
  /** Unguessable token; /h/[token] is the patient's handout page. */
  handoutToken: string;
  /** Recording-consent timestamp; null until captured. */
  consentAt: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
};

/** The wizard-editable subset of a session (what autosave PUTs). */
export type SessionDraftPatch = Partial<
  Pick<
    ClinicalSession,
    | "step"
    | "dialogue"
    | "assessment"
    | "dx"
    | "date"
    | "sessionsCount"
    | "frequency"
    | "home"
    | "follow"
    | "pain"
    | "advice"
    | "planNotes"
    | "selected"
    | "suggestedDx"
    | "report"
    | "sealed"
    | "sealDate"
  >
>;

export type SegmentStatus = "uploaded" | "transcribing" | "done" | "failed";

export type SegmentInfo = {
  seq: number;
  status: SegmentStatus;
  text: string;
  /** Arabic, therapist-facing, when status === "failed". */
  error: string;
  /** Label of the provider that produced the text ("" until done, or when skipped). */
  provider: string;
  /** "silence" = not sent (no speech), "degenerate" = output dropped, "failover" = a later provider answered. */
  note: string;
};

export type RecordingInfo = {
  id: string;
  sessionId: string;
  startedAt: string;
  segments: SegmentInfo[];
};

/** Patient-logged adherence, summarised for the follow-up screen. */
export type AdherenceSummary = {
  /** 0–100, or null when there is nothing to measure yet. */
  pct: number | null;
  checked: number;
  slots: number;
  lastPain: number | null;
  lastLogAt: string | null;
};

export type SttProviderInfo = {
  /** Opaque key the browser hands back as its choice — never a secret. */
  key: string;
  label: string;
  available: boolean;
  /** Why not, in Arabic, when unavailable. */
  reason: string | null;
};

export type SttStatus = {
  ready: boolean;
  /** Human label of the first provider audio goes to, e.g. "OpenAI" or "خادم العيادة (Whisper محلي)". */
  providerLabel: string | null;
  reason: string | null;
  /** Every provider the server knows, configured or not, for the picker. */
  providers: SttProviderInfo[];
  /** This device's effective choice: "auto" or a provider key. */
  selected: string;
  /** What applies when the device has chosen nothing (MADA_STT or "auto"). */
  defaultChoice: string;
  /** Labels of the providers a segment may reach, in order (one when pinned). */
  chain: string[];
  /** True when no audio can leave the clinic machine under the current choice. */
  keepsAudioLocal: boolean;
};

/**
 * An account of the clinic as the owner's staff screen lists it (#49).
 * `createdAt` and `deactivatedAt` are ISO UTC with milliseconds;
 * `active` is `deactivatedAt === null`. `addedBy` is the id of the owner who
 * added the account and `deactivatedBy` the id of the owner who made its
 * current deactivation, each null when not recorded (#70).
 */
export type StaffMember = {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  role: "owner" | "therapist";
  active: boolean;
  createdAt: string;
  deactivatedAt: string | null;
  addedBy: string | null;
  deactivatedBy: string | null;
};

/**
 * A clinic's seats as the owner's staff screen shows them (#109): `used` is
 * its active memberships, owners included; `limit` is its seat limit.
 */
export type SeatUsage = { used: number; limit: number };

/**
 * The clinic's profile as its owner's settings screen shows it (#267). `phone`
 * and `address` are null until the owner first saves them.
 */
export type ClinicProfile = { name: string; phone: string | null; address: string | null };

/** The clinic as its patient handouts show it (#269); `logo` is whether it has one. */
export type ClinicIdentity = { name: string; phone: string | null; logo: boolean };

/**
 * The kinds of row in the audit record: the two opens (0014), the six
 * changes (0015) and the owner's view of a patient's record (0016, #113).
 */
export type AuditKind =
  | "patient_opened"
  | "session_opened"
  | "patient_created"
  | "diagnosis_changed"
  | "report_changed"
  | "report_sealed"
  | "report_unsealed"
  | "session_finished"
  | "audit_opened"
  | "clinic_exported";

/**
 * One row of a patient's audit record as the owner's view lists it (#113).
 * `at` is the database's time of the row, ISO UTC with milliseconds.
 * `staffName` is the account's current name, null if none was found.
 * `sessionId` is null for the kinds that carry no session, and `sessionDate`
 * is that session's date (YYYY-MM-DD), null when there is no session.
 */
export type AuditEntry = {
  at: string;
  kind: AuditKind;
  staffId: string;
  staffName: string | null;
  sessionId: string | null;
  sessionDate: string | null;
};

/* ─── Clinic export (#132) ────────────────────────────────────────────── */

/** A session as the export carries it: no handout token, plus who ran it. */
export type ExportSession = Omit<ClinicalSession, "handoutToken"> & { staffId: string | null };
export type ExportRecording = { id: string; sessionId: string; mime: string; startedAt: string };
export type ExportSegment = {
  recordingId: string;
  seq: number;
  status: string;
  text: string;
  createdAt: string;
  updatedAt: string;
};
export type ExportAdherence = { sessionId: string; day: string; exIdx: number; done: boolean; updatedAt: string };
export type ExportPainLog = { sessionId: string; day: string; pain: number; updatedAt: string };

/** The file the clinic's owner downloads: every record of the clinic, text only. */
export type ClinicExport = {
  format: "mada-clinic-export";
  version: 1;
  about: string;
  exportedAt: string;
  clinic: { id: string; name: string };
  exportedBy: string;
  staff: StaffMember[];
  patients: Patient[];
  sessions: ExportSession[];
  recordings: ExportRecording[];
  segments: ExportSegment[];
  invoices: Invoice[];
  appointments: Appointment[];
  adherence: ExportAdherence[];
  painLogs: ExportPainLog[];
  inventory: InventoryItem[];
};
