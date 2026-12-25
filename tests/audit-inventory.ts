import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

// The audit inventory of #111 (record who opens a patient's data): every API
// handler and every other file under app/, each with the one line that says
// whether a request to it writes an audit row, and the pure checker that
// compares that list with the source tree. Data and a checker, not a test:
// tests/audit-inventory.test.ts runs it (AI1, AI2) and
// tests/pg-audit-events.test.ts requests every recorded and exempt handler
// listed here (AE6).
//
// #131 (PR 131-0, tests only): OTHER_EXPORTS gains `subscriptionStatus`, the
// db.ts read of a clinic's subscription status for the read-only gate. AI1 is
// red on main by design, until 131a merges, with exactly one problem: rule d
// (stale db export: subscriptionStatus). AI2 stays green.
//
// #132 (PR 132-0, tests only): the owner's clinic export. A new class
// `clinic_exported` (one clinic_exported row for each patient of the clinic in
// a 200 answer, none for a clinic with no patients), its gate `exportClinic`
// in db.ts, and the handler `GET /api/export`. AI1 is red on main by design,
// until 132a merges, with exactly two problems: rule a (stale handler: GET
// /api/export) and rule d (stale db export: exportClinic). AI2 stays green.
//
// #134 (PR 134-0, tests only): OTHER_EXPORTS gains `subscriptionBanner`, the
// db.ts read of a clinic's status and period end for the trial banner (it
// reads no patient data). AI1 is red on main by design, until 134a merges,
// with exactly one problem: rule d (stale db export: subscriptionBanner). AI2
// stays green.
//
// #135 (PR 135-0, tests only): the payments module, lib/server/payments/ (types.ts,
// fake.ts, index.ts), three more `otherServerModules`. instrumentation.ts must
// call the module's config check, so rule h gains a written per-file allow-list,
// `rootServerImports`: a root file may import exactly the lib/server modules
// listed for it, and a listed import that is missing is a problem of its own.
// AI1 is red on main by design, until 135a merges, with exactly four problems:
// rule e (stale server module) for each of the three payments files, and rule h
// (stale root server import: instrumentation.ts imports lib/server/payments).
// AI2 gains three drift cases, 23 to 25, and stays green.
//
// #137 (PR 137-0, tests only): the owner's subscription page and its invoice
// download. The handler `GET /api/subscription/invoices/x` and the file
// `app/(clinic)/subscription/page.tsx` are both class `none` (they hold no
// patient data), and db.ts gains two reads, `ownerBilling` and `ownerInvoice`,
// in OTHER_EXPORTS. AI1 is red on main by design, until 137a merges, with
// exactly four problems: rule a (stale handler), rule b (stale file) and rule d
// (stale db export) twice. AI2 stays green.
//
// #144 (PR 144b-0, tests only): OTHER_EXPORTS gains `reserveReport` and
// `settleReport`, the db.ts calls that reserve and settle a report-allowance
// slot (the ledger holds no patient data). No route is added. AI1 is red on
// main by design, until 144b merges, with exactly two problems: rule d (stale
// db export) for each of the two. AI2 stays green.
//
// #265 (PR 265a-0, tests only): OTHER_EXPORTS gains `segmentAudioExists`, the
// db.ts check that a piece's audio file is still on disk (it reads no patient
// data). AI1 is red on main by design, until 265a merges, with exactly one
// problem: rule d (stale db export: segmentAudioExists). AI2 stays green.
//
// #265 (PR 265b-0, tests only): the scheduled audio cleanup. The handler
// `POST /api/audio/cleanup` is class `none` (a bearer secret, no session, no
// patient data read or written); db.ts gains `segmentFileStates` (a per-clinic
// read of recordings and segments, so a PATIENT_FUNCTIONS entry) and
// `removeRecordingFile` (OTHER_EXPORTS); `lib/server/audioCleanup.ts` reads
// segment states through `segmentFileStates`, so it is an `internalReaders`
// entry like the worker. AI1 is red on main by design, until 265b merges, with
// exactly four problems: rule a (stale handler: POST /api/audio/cleanup), rule
// d twice (stale db exports: segmentFileStates, removeRecordingFile) and rule e
// (stale server module: lib/server/audioCleanup.ts). AI2 stays green.
//
// #269 (PR 269-0, tests only): the public handler that serves the clinic's logo
// to the holder of a handout token, `GET /api/handout/x/logo`, class `handout`.
// No db.ts export is added. AI1 is red on main by design, until 269a merges,
// with exactly one problem: rule a (stale handler). AI2 stays green.
//
// #270 (PR 270-0, tests only): the printable report page,
// app/report/[id]/page.tsx, class `session_opened`: the first file that is not a
// route handler with a recorded class, so rule i now takes such a file as one of
// its gate's files and wants the gate imported once the file is in the tree. No
// db.ts export is added. AI1 is red on main by design, until 270a merges, with
// exactly one problem: rule b (stale file). AI2 stays green.
//
// #272 (PR 272-0, tests only): the pages app/terms/page.tsx and
// app/privacy/page.tsx, both class `none` (they hold no patient data). No route
// or db.ts export is added. AI1 is red on main by design, until 272a merges,
// with exactly two problems: rule b (stale file) for each. AI2 stays green.
//
// #273 (PR 273-0, tests only): the page app/signup/page.tsx, class `none` (it
// holds no patient data). No route or db.ts export is added. AI1 is red on main
// by design, until 273a merges, with exactly one problem: rule b (stale file).
// AI2 stays green.
//
// #274 (PR 274-0, tests only): the first-run guide. OTHER_EXPORTS gains
// `firstRunSteps`, the db.ts read of a clinic's first steps (it returns no
// patient field), and app/(clinic)/dashboard/page.tsx becomes a server page,
// class `none`. AI1 is red on main by design, until 274a merges, with exactly
// two problems: rule c (not a client file) and rule d (stale db export:
// firstRunSteps). AI2 stays green.
//
// #275 (PR 275-0, tests only): the impact numbers. The handler
// `GET /api/impact` is class `none` (four aggregates, no patient data); db.ts
// gains `impactRows`, a per-clinic read of sessions and their logs, so a
// PATIENT_FUNCTIONS entry; `lib/server/impact.ts` reads through it and returns
// no patient field, so it is an `internalReaders` entry. AI1 is red on main by
// design, until 275a merges, with exactly three problems: rule a (stale
// handler: GET /api/impact), rule d (stale db export: impactRows) and rule e
// (stale server module: lib/server/impact.ts). AI2 stays green.
//
// #276 (PR 276-0, tests only): the impact screen. OTHER_EXPORTS gains
// `impactIncluded`, the db.ts read of whether a clinic's plan includes the
// impact numbers (it reads no patient data), and the page
// app/(clinic)/impact/page.tsx is class `none`. AI1 is red on main by design,
// until 276a merges, with exactly two problems: rule b (stale file) and rule d
// (stale db export: impactIncluded). AI2 stays green.
//
// A new route, page, db export or lib/server module fails AI1 until someone
// adds it here, in a reviewed line, as recorded or exempt. The checker does
// not force a route to record; it forces the choice to be written down.
//
// No app code is imported: the tree is read as text and parsed with the
// TypeScript parser. `auditProblems` reads no file; `readTree` builds its
// input from disk.

/** How a handler or a file under app/ stands towards the audit record. */
export type AuditClass =
  // Recorded: a 200 answer writes rows.
  | "patient_opened" // one patient_opened row
  | "session_opened" // one session_opened row
  | "session-list" // one patient_opened row for each distinct patient in the answer, none for an empty answer
  | "patient_created" // one patient_created row for every 201 (#112)
  | "session-change" // a row for each of the diagnosis, the report and its seal whose stored value changed, none otherwise (#112)
  | "session_finished" // one session_finished row for the first finish, none for a repeat (#112)
  | "audit_opened" // one audit_opened row for every 200 of the owner's audit view (#113)
  | "clinic_exported" // one clinic_exported row for each patient of the clinic in every 200 of the owner's export, none for a clinic with no patients (#132)
  // Exempt: returns patient data and writes no row, by the owner's decision (Q2).
  | "protected-screen" // appointments and invoices (the issue: out of scope)
  | "handout" // the patient's own page, reached by its token (the issue: out of scope)
  | "list" // the clinic's patient list, as its list screens load it on every visit: no patient id, no session row
  | "write-reply" // a change #112 doesn't list; the reply returns the row (#123)
  | "in-session" // sent by the session screen after its open
  | "request-data-only" // model text made from the package the request sent; reads nothing stored
  | "renders-id-only" // reads the session list to find the latest draft, renders only its id
  // Not patient data.
  | "none" // touches no patient data
  | "client"; // a "use client" file: it gets data only through the handlers above

/** The classes whose requests write audit rows. */
export const RECORDED_CLASSES: AuditClass[] = [
  "patient_opened",
  "session_opened",
  "session-list",
  "patient_created",
  "session-change",
  "session_finished",
  "audit_opened",
  "clinic_exported",
];

/** The classes that return patient data and write no row. */
export const EXEMPT_CLASSES: AuditClass[] = [
  "protected-screen",
  "handout",
  "list",
  "write-reply",
  "in-session",
  "request-data-only",
  "renders-id-only",
];

export type Inventory = {
  /** `METHOD /url` with each `[param]` as `x`, as pg-gate's `apiHandlers()` prints them. */
  handlers: Record<string, AuditClass>;
  /** Every other `.ts`/`.tsx` file under app/, by its path from the repo root. */
  files: Record<string, AuditClass>;
  /** The value exports of lib/server/db.ts that read or write a patient's data. */
  patientFunctions: string[];
  /** Its other value exports. */
  otherExports: string[];
  /** lib/server files whose exports hand out patient data: importing one is importing a patient source. */
  patientModules: string[];
  /** lib/server files that read patient data and whose exports return no patient field. */
  internalReaders: string[];
  /** Every other lib/server file except db.ts. None may import a patient source. */
  otherServerModules: string[];
  /** Per root `.ts` file, the lib/server modules (as module ids) it may import (rule h, #135). */
  rootServerImports: Record<string, string[]>;
};

/** The db.ts exports that read or write a patient's data. The last five are #111's three open gates, #113's openPatientAudit and #132's exportClinic. */
export const PATIENT_FUNCTIONS = [
  "listPatients",
  "getPatient",
  "createPatient",
  "nextFileNo",
  "listSessions",
  "getSession",
  "withHandout",
  "createSession",
  "patchSession",
  "setSessionConsent",
  "finishSession",
  "createRecording",
  "getRecording",
  "upsertSegment",
  "setSegmentStatus",
  "segmentPreference",
  "listSegments",
  "getSegment",
  "transcriptTailBefore",
  "listPendingSegments",
  "listAdherence",
  "listPainLogs",
  "lastLogAt",
  "openPatient",
  "openSession",
  "openSessionList",
  "openPatientAudit",
  "exportClinic",
  // #265 (PR 265b-0): red on main until 265b merges, by design.
  "segmentFileStates",
  // #275 (PR 275-0): red on main until 275a merges, by design.
  "impactRows",
];

/** The db.ts exports that touch no patient's data. */
export const OTHER_EXPORTS = [
  "DATA_DIR",
  "RECORDINGS_DIR",
  "uid",
  "newToken",
  "nowIso",
  "clinicToday",
  "clinicName",
  "staffName",
  "listClinicIds",
  "segmentPath",
  "deleteSegmentAudio",
  "loginCodeIssue",
  "loginCodeCheck",
  "authSessionCreate",
  "authSessionLookup",
  "authSessionRevoke",
  "listStaff",
  "clinicSeats",
  "addTherapist",
  "deactivateStaff",
  "reactivateStaff",
  "subscriptionStatus",
  // #134 (PR 134-0): red on main until 134a merges, by design.
  "subscriptionBanner",
  // #137 (PR 137-0): red on main until 137a merges, by design.
  "ownerBilling",
  "ownerInvoice",
  // #138 (PR 138b-0): red on main until 138b merges, by design.
  "startCheckout",
  "recordCheckoutPaid",
  "recordCheckoutDeclined",
  // #138 (PR 138c-0): red on main until 138c merges, by design.
  "checkoutPlans",
  // #139 (PR 139b-0): red on main until 139b merges, by design.
  "renewalsDue",
  "beginRenewal",
  "recordRenewalPaid",
  "recordRenewalDeclined",
  "withRenewalsLock",
  // #139 (PR 139c-0): red on main until 139c merges, by design.
  "receiveWebhook",
  "markWebhookProcessed",
  // #140 (PR 140c-0): red on main until 140c merges, by design.
  "startRenewalPayment",
  "renewalPaymentState",
  // #141 (PR 141c-0): red on main until 141c merges, by design.
  "planChangeState",
  "startPlanChange",
  "undoPlanChange",
  // #142 (PR 142b-0): red on main until 142b merges, by design.
  "cancelCardsDue",
  "removeCancelledCard",
  // #142 (PR 142c-0): red on main until 142c merges, by design.
  "cancellationState",
  "cancelSubscription",
  "undoCancellation",
  // #144 (PR 144b-0): red on main until 144b merges, by design.
  "reserveReport",
  "settleReport",
  // #265 (PR 265a-0): red on main until 265a merges, by design.
  "segmentAudioExists",
  // #265 (PR 265b-0): red on main until 265b merges, by design.
  "removeRecordingFile",
  // #267 (PR 267-0): red on main until 267a merges, by design.
  "clinicProfile",
  "saveClinicProfile",
  // #268 (PR 268-0): red on main until 268a merges, by design.
  "clinicLogoVersion",
  "clinicLogo",
  "setClinicLogo",
  // #271 (PR 271-0): red on main until 271a merges, by design.
  "signupCodeIssue",
  "signupComplete",
  // #274 (PR 274-0): red on main until 274a merges, by design.
  "firstRunSteps",
  // #276 (PR 276-0): red on main until 276a merges, by design.
  "impactIncluded",
];

/** The inventory: 52 handlers in 45 route files, and the 23 other files under app/. #276 (PR 276-0): was 22; the page app/(clinic)/impact/page.tsx. #275 (PR 275-0): was 51 in 44; GET /api/impact. #273 (PR 273-0): was 21; the page app/signup/page.tsx. #272 (PR 272-0): was 19; the pages app/terms/page.tsx and app/privacy/page.tsx. #271 (PR 271-0): was 49 in 42; the two sign-up routes. #270 (PR 270-0): was 18; the page app/report/[id]/page.tsx. #269 (PR 269-0): was 48 in 41; GET /api/handout/x/logo. #268 (PR 268-0): was 45 in 40; the three handlers of /api/clinic/logo. #267 (PR 267-0): was 44 in 39 and 17; PUT /api/clinic/profile and the settings page. #265 (PR 265b-0): was 43 in 38; one route file, POST /api/audio/cleanup. #262 (PR 262-0): was 52 in 44 and 20; the appointments, invoices and inventory routes and pages are gone. */
export const INVENTORY: Inventory = {
  handlers: {
    // Recorded.
    "GET /api/patients/x": "patient_opened",
    "GET /api/sessions/x": "session_opened",
    // Both forms, bare and ?patientId=.
    "GET /api/sessions": "session-list",
    // The changes #112 records.
    "POST /api/patients": "patient_created",
    "PATCH /api/sessions/x": "session-change",
    "POST /api/sessions/x/finish": "session_finished",
    // The owner's audit view (#113).
    "GET /api/patients/x/audit": "audit_opened",
    // The owner's export of all the clinic's data (#132).
    "GET /api/export": "clinic_exported",

    // Exempt.
    "POST /api/handout/x/log": "handout",
    // #269 (PR 269-0): red on main until 269a merges, by design. The clinic's logo, by the handout token.
    "GET /api/handout/x/logo": "handout",

    "GET /api/patients": "list",
    "GET /api/dashboard": "list",
    "GET /api/followup": "list",

    "POST /api/sessions": "write-reply",
    "POST /api/sessions/x/consent": "write-reply",

    "POST /api/sessions/x/suggest": "in-session",
    "POST /api/recordings": "in-session",
    "GET /api/recordings/x": "in-session",
    "PUT /api/recordings/x/segments/x": "in-session",
    "POST /api/recordings/x/segments/x/retry": "in-session",

    "POST /api/report": "request-data-only",

    // No patient data.
    "POST /api/auth/code": "none",
    "POST /api/auth/code/check": "none",
    "GET /api/auth/session": "none",
    "POST /api/auth/signout": "none",
    // #271 (PR 271-0): red on main until 271a merges, by design. Sign-up touches no patient.
    "POST /api/auth/signup": "none",
    "POST /api/auth/signup/code": "none",
    "GET /api/debug/sentry": "none",
    "POST /api/debug/sentry": "none",
    "POST /api/exercises": "none",
    "GET /api/staff": "none",
    "POST /api/staff": "none",
    "POST /api/staff/x/deactivate": "none",
    "POST /api/staff/x/reactivate": "none",
    "GET /api/stt": "none",
    // The owner's invoice download (#137).
    "GET /api/subscription/invoices/x": "none",
    // #138 (PR 138b-0): red on main until 138b merges, by design. Four handlers
    // of the checkout and the payments webhook; none reads or writes a patient.
    "POST /api/subscription/checkout": "none",
    "GET /api/subscription/checkout/return": "none",
    "POST /api/payments/webhook": "none",
    "POST /api/payments/simulate": "none",
    // #139 (PR 139b-0): red on main until 139b merges, by design. The renewals pass touches no patient.
    "POST /api/payments/renewals": "none",
    // #140 (PR 140c-0): red on main until 140c merges, by design. The owner's renewal payment touches no patient.
    "POST /api/subscription/pay": "none",
    // #141 (PR 141c-0): red on main until 141c merges, by design. The owner's plan or seat change touches no patient.
    "POST /api/subscription/change": "none",
    "POST /api/subscription/change/undo": "none",
    // #142 (PR 142c-0): red on main until 142c merges, by design. The owner's cancel and undo touch no patient.
    "POST /api/subscription/cancel": "none",
    "POST /api/subscription/cancel/undo": "none",
    // #265 (PR 265b-0): red on main until 265b merges, by design. The cleanup runs on a bearer secret and touches no patient's data.
    "POST /api/audio/cleanup": "none",
    // #267 (PR 267-0): red on main until 267a merges, by design. The clinic's own name, phone and address: no patient.
    "PUT /api/clinic/profile": "none",
    // #268 (PR 268-0): red on main until 268a merges, by design. The clinic's own logo: no patient.
    "GET /api/clinic/logo": "none",
    "PUT /api/clinic/logo": "none",
    "DELETE /api/clinic/logo": "none",
    // #275 (PR 275-0): red on main until 275a merges, by design. Four aggregate numbers: no patient data.
    "GET /api/impact": "none",
  },
  files: {
    "app/h/[token]/page.tsx": "handout",
    "app/(clinic)/session/page.tsx": "renders-id-only",
    // #270 (PR 270-0): red on main until 270a merges, by design.
    "app/report/[id]/page.tsx": "session_opened",

    "app/layout.tsx": "none",
    "app/page.tsx": "none",
    "app/(clinic)/layout.tsx": "none",
    "app/(clinic)/staff/page.tsx": "none",
    // #267 (PR 267-0): red on main until 267a merges, by design.
    "app/(clinic)/settings/page.tsx": "none",
    "app/(clinic)/subscription/page.tsx": "none",
    // #276 (PR 276-0): red on main until 276a merges, by design.
    "app/(clinic)/impact/page.tsx": "none",
    "app/(clinic)/patients/[id]/audit/page.tsx": "none",
    "app/debug/sentry/page.tsx": "none",
    "app/signin/page.tsx": "none",
    "app/signout/page.tsx": "none",
    "app/terms/page.tsx": "none",
    "app/privacy/page.tsx": "none",
    // #273 (PR 273-0): red on main until 273a merges, by design.
    "app/signup/page.tsx": "none",

    "app/global-error.tsx": "client",
    "app/debug/sentry/ThrowButton.tsx": "client",
    // #274 (PR 274-0): a server page; red on main until 274a merges, by design.
    "app/(clinic)/dashboard/page.tsx": "none",
    "app/(clinic)/followup/page.tsx": "client",
    "app/(clinic)/patients/page.tsx": "client",
    "app/(clinic)/patients/[id]/page.tsx": "client",
  },
  patientFunctions: PATIENT_FUNCTIONS,
  otherExports: OTHER_EXPORTS,
  patientModules: ["lib/server/adherence.ts"],
  // The transcription worker: it reads segments, and its exports return no patient field.
  // #265 (PR 265b-0): audioCleanup.ts reads segment states; red on main until 265b merges, by design.
  // #275 (PR 275-0): impact.ts returns aggregate numbers only; red on main until 275a merges, by design.
  internalReaders: ["lib/server/transcribe/queue.ts", "lib/server/audioCleanup.ts", "lib/server/impact.ts"],
  otherServerModules: [
    "lib/server/authSession.ts",
    // #138 (PR 138b-0): red on main until 138b merges, by design.
    "lib/server/checkout.ts",
    "lib/server/claude.ts",
    "lib/server/clientIp.ts",
    "lib/server/clinic.ts",
    "lib/server/loginCodeSender.ts",
    "lib/server/loginCodes.ts",
    // #135 (PR 135-0): red on main until 135a merges, by design.
    "lib/server/payments/fake.ts",
    "lib/server/payments/index.ts",
    "lib/server/payments/types.ts",
    // #139 (PR 139b-0): red on main until 139b merges, by design.
    "lib/server/renewals.ts",
    "lib/server/sentryDebug.ts",
    // #271 (PR 271-0): red on main until 271a merges, by design.
    "lib/server/signUp.ts",
    "lib/server/transcribe/audio.ts",
    "lib/server/transcribe/errors.ts",
    "lib/server/transcribe/index.ts",
    "lib/server/transcribe/quality.ts",
    // #139 (PR 139c-0): red on main until 139c merges, by design.
    "lib/server/webhooks.ts",
  ],
  // instrumentation.ts runs the payments config check before the server starts (#135, D15).
  rootServerImports: { "instrumentation.ts": ["lib/server/payments"] },
};

/** A source tree: path from the repo root (with `/` separators) to the file's text. */
export type Tree = Record<string, string>;

const DB_FILE = "lib/server/db.ts";
const TABLE = "audit_events";

/** The methods a route file can export: G1's five, plus HEAD and OPTIONS. */
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

/** The db.ts function each recorded class must go through (rule i). */
const GATES: [AuditClass, string][] = [
  ["patient_opened", "openPatient"],
  ["session_opened", "openSession"],
  ["session-list", "openSessionList"],
  ["patient_created", "createPatient"],
  ["session-change", "patchSession"],
  ["session_finished", "finishSession"],
  ["audit_opened", "openPatientAudit"],
  ["clinic_exported", "exportClinic"],
];

/**
 * The statements that write `patients` and `sessions`, each with how many
 * times lib/server/db.ts holds it (rule k). In any other file the count is 0.
 */
const WRITES: [verb: string, table: string, inDb: number][] = [
  ["INTO", "patients", 1],
  ["INTO", "sessions", 1],
  ["UPDATE", "sessions", 3],
  ["UPDATE", "patients", 0],
  ["DELETE FROM", "patients", 0],
  ["DELETE FROM", "sessions", 0],
];

const TS_FILE = /\.tsx?$/;
/** Script files rules a and b don't read, and tsconfig's allowJs would still build. */
const OTHER_SCRIPT = /\.(?:jsx?|mjs|cjs|mts|cts)$/;
const ANY_SCRIPT = /\.(?:tsx?|jsx?|mjs|cjs|mts|cts)$/;

/* ─── Parsing ──────────────────────────────────────────────────────────── */

type ImportForm = "named" | "namespace" | "default" | "side-effect" | "dynamic" | "require";

/** One reference to another module: an import, a re-export, `import(…)` or `require(…)`. */
type Import = {
  spec: string;
  form: ImportForm;
  /** For "named": the names as the other module exports them, type-only ones left out. */
  names: string[];
  /** `import type …`, or a named import whose every name is `type`. */
  typeOnly: boolean;
};

type Parsed = {
  imports: Import[];
  /** The first statement's text when it is a directive such as "use client"; otherwise null. */
  firstDirective: string | null;
  /** Every bare string statement in the file, at the top or inside a function. */
  directives: string[];
  /** Top-level `export function`, `export async function` and `export const` names. */
  valueExports: string[];
  /** Every exported name, including `export { a as b }` and `let`/`var`. */
  exportedNames: string[];
  /** Top-level exports that are none of: function, const, type, interface. */
  unsupportedExports: string[];
};

const hasModifier = (node: ts.Node, kind: ts.SyntaxKind) =>
  ts.canHaveModifiers(node) ? (ts.getModifiers(node) ?? []).some((m) => m.kind === kind) : false;

function scriptKind(file: string): ts.ScriptKind {
  if (/\.tsx$/.test(file)) return ts.ScriptKind.TSX;
  if (/\.jsx$/.test(file)) return ts.ScriptKind.JSX;
  if (/\.(?:js|mjs|cjs)$/.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/** A statement's first line, cut short, for a problem's text. */
function firstLine(statement: ts.Statement, source: ts.SourceFile): string {
  const line = statement.getText(source).split("\n")[0].trim();
  return line.length > 100 ? `${line.slice(0, 100)}…` : line;
}

function parseFile(file: string, text: string): Parsed {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
  const out: Parsed = {
    imports: [],
    firstDirective: null,
    directives: [],
    valueExports: [],
    exportedNames: [],
    unsupportedExports: [],
  };

  const first = source.statements[0];
  if (first && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression)) {
    out.firstDirective = first.expression.text;
  }

  for (const st of source.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      const spec = st.moduleSpecifier.text;
      const clause = st.importClause;
      if (!clause) {
        out.imports.push({ spec, form: "side-effect", names: [], typeOnly: false });
        continue;
      }
      const typeOnly = clause.isTypeOnly;
      if (clause.name) out.imports.push({ spec, form: "default", names: [], typeOnly });
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) out.imports.push({ spec, form: "namespace", names: [], typeOnly });
      if (bindings && ts.isNamedImports(bindings)) {
        const names = bindings.elements.filter((el) => !el.isTypeOnly).map((el) => (el.propertyName ?? el.name).text);
        const allTypes = typeOnly || (bindings.elements.length > 0 && names.length === 0);
        out.imports.push({ spec, form: "named", names: allTypes ? [] : names, typeOnly: allTypes });
      }
      continue;
    }

    if (ts.isImportEqualsDeclaration(st)) {
      const ref = st.moduleReference;
      if (ts.isExternalModuleReference(ref) && ts.isStringLiteral(ref.expression)) {
        out.imports.push({ spec: ref.expression.text, form: "require", names: [], typeOnly: st.isTypeOnly });
      }
      continue;
    }

    if (ts.isExportDeclaration(st)) {
      // `export { a as b }`, `export { a } from "m"`, `export * from "m"`.
      const named = st.exportClause && ts.isNamedExports(st.exportClause) ? st.exportClause.elements : null;
      if (named) {
        for (const el of named) if (!st.isTypeOnly && !el.isTypeOnly) out.exportedNames.push(el.name.text);
      }
      if (st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
        const spec = st.moduleSpecifier.text;
        if (named) {
          const names = named.filter((el) => !el.isTypeOnly).map((el) => (el.propertyName ?? el.name).text);
          const allTypes = st.isTypeOnly || (named.length > 0 && names.length === 0);
          out.imports.push({ spec, form: "named", names: allTypes ? [] : names, typeOnly: allTypes });
        } else {
          out.imports.push({ spec, form: "namespace", names: [], typeOnly: st.isTypeOnly });
        }
      }
      if (!st.isTypeOnly) out.unsupportedExports.push(firstLine(st, source));
      continue;
    }

    if (ts.isExportAssignment(st)) {
      out.unsupportedExports.push(firstLine(st, source));
      continue;
    }

    if (!hasModifier(st, ts.SyntaxKind.ExportKeyword)) continue;
    if (ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st)) continue;
    const isDefault = hasModifier(st, ts.SyntaxKind.DefaultKeyword);
    if (ts.isFunctionDeclaration(st) && st.name && !isDefault) {
      out.valueExports.push(st.name.text);
      out.exportedNames.push(st.name.text);
      continue;
    }
    if (ts.isVariableStatement(st)) {
      const names = st.declarationList.declarations.map((d) => (ts.isIdentifier(d.name) ? d.name.text : null));
      for (const name of names) if (name !== null) out.exportedNames.push(name);
      const isConst = (st.declarationList.flags & ts.NodeFlags.Const) !== 0;
      if (isConst && names.every((name) => name !== null)) {
        out.valueExports.push(...(names as string[]));
        continue;
      }
    }
    // `let`, `var`, a destructured const, `class`, `enum`, `namespace`, `export default function`.
    out.unsupportedExports.push(firstLine(st, source));
  }

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteralLike(arg)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          out.imports.push({ spec: arg.text, form: "dynamic", names: [], typeOnly: false });
        } else if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
          out.imports.push({ spec: arg.text, form: "require", names: [], typeOnly: false });
        }
      }
    }
    if (ts.isExpressionStatement(node) && ts.isStringLiteral(node.expression)) out.directives.push(node.expression.text);
    ts.forEachChild(node, visit);
  };
  visit(source);

  return out;
}

/** Parsed files by path, then by text: a doctored tree re-parses only the files it changed. */
const parsedCache = new Map<string, Map<string, Parsed>>();

function parsed(file: string, text: string): Parsed {
  let byText = parsedCache.get(file);
  if (!byText) parsedCache.set(file, (byText = new Map()));
  let p = byText.get(text);
  if (!p) byText.set(text, (p = parseFile(file, text)));
  return p;
}

/* ─── Module ids ───────────────────────────────────────────────────────── */

/** A path without its script extension and without a trailing `/index`: what an import names. */
const moduleId = (p: string) => p.replace(ANY_SCRIPT, "").replace(/\/index$/, "");

/** The module a specifier names, as a path from the repo root; null for a package. */
function targetOf(from: string, spec: string): string | null {
  if (spec.startsWith("@/")) return moduleId(path.posix.normalize(spec.slice(2)));
  if (spec.startsWith(".")) return moduleId(path.posix.normalize(path.posix.join(path.posix.dirname(from), spec)));
  return null;
}

const isServerId = (id: string) => id === "lib/server" || id.startsWith("lib/server/");

/** A route file's URL as G1 prints it: `/api/…` with each `[param]` segment as `x`. */
const urlOf = (routeFile: string) =>
  routeFile
    .slice("app".length, -"/route.ts".length)
    .split("/")
    .map((segment) => (/^\[.*\]$/.test(segment) ? "x" : segment))
    .join("/");

const sorted = (list: Iterable<string>) => [...new Set(list)].sort();

/* ─── The checker ──────────────────────────────────────────────────────── */

/**
 * Every way `tree` disagrees with `inventory`, one string per problem, each
 * starting with its rule, sorted; `[]` when they agree.
 *
 * `tree` is every `.ts`/`.tsx` under app/, components/ and lib/, every other
 * script file under app/, the root `.ts` files, and any file under a root
 * pages/ or src/ (see `readTree`).
 *
 *  a. The handlers under app/api are exactly the inventory's handler keys.
 *  b. Every other `.ts`/`.tsx` under app/ is exactly its file keys; any other
 *     script file under app/ is a problem.
 *  c. A file is classed `client` if and only if its first statement is the
 *     "use client" directive.
 *  d. db.ts's value exports are exactly patientFunctions plus otherExports,
 *     with no overlap; any export form but function, const, type and
 *     interface is a problem.
 *  e. Every other lib/server file is in one of the three lists; one listed
 *     as other imports no patient source.
 *  f. A file under app/ that imports a patient source has no handler or file
 *     class `none` or `client`.
 *  g. db.ts and the patient modules are imported only by static named
 *     imports.
 *  h. Nothing under components/ or lib/ outside lib/server/ imports from
 *     lib/server/; no "use server" directive anywhere; no root `.ts` file
 *     imports from lib/server/, except the modules listed for that file in
 *     rootServerImports, and a listed import the file doesn't have is a
 *     problem too (#135); no file under a root pages/ or src/.
 *  i. Each recorded handler's file imports its gate (openPatient,
 *     openSession, openSessionList, createPatient, patchSession,
 *     finishSession, openPatientAudit, exportClinic), as does each other file under
 *     app/ listed with that class (#270), no other file under app/ does, and
 *     the session-list handler's file doesn't import listSessions.
 *  j. The table's name appears in no file but db.ts; there `INTO` comes
 *     directly before it exactly once, FROM exactly once (#113's one
 *     reader), and UPDATE, JOIN, TRUNCATE or TABLE never.
 *  k. The statements that write `patients` and `sessions` (#112), read as
 *     text the way rule j reads: in db.ts, `INTO patients` and `INTO sessions`
 *     occur exactly once each and `UPDATE sessions` exactly three times;
 *     `UPDATE patients`, `DELETE FROM patients` and `DELETE FROM sessions`
 *     never; in every other file, none of the six. A patient edit, or a
 *     fourth write to a session, fails here until someone decides whether it
 *     records.
 *
 * A patient source is a named import of a patientFunctions name from
 * lib/server/db, or any import of a patient module. Type-only imports count
 * for rule h alone.
 */
export function auditProblems(tree: Tree, inventory: Inventory): string[] {
  const problems: string[] = [];
  const files = Object.keys(tree).sort();
  const scripts = files.filter((f) => ANY_SCRIPT.test(f));
  const of = (file: string) => parsed(file, tree[file]);

  const dbId = moduleId(DB_FILE);
  const patientFunctions = new Set(inventory.patientFunctions);
  const patientModuleIds = new Map(inventory.patientModules.map((m) => [moduleId(m), m]));

  /** The patient sources `file` imports: function names, and patient modules by path. */
  const patientSources = (file: string): string[] => {
    const found: string[] = [];
    for (const imp of of(file).imports) {
      if (imp.typeOnly) continue;
      const id = targetOf(file, imp.spec);
      if (id === null) continue;
      if (id === dbId && imp.form === "named") found.push(...imp.names.filter((n) => patientFunctions.has(n)));
      const patientModule = patientModuleIds.get(id);
      if (patientModule !== undefined) found.push(patientModule);
    }
    return sorted(found);
  };

  /** Whether `file` imports `name` from db.ts by a named import. */
  const importsFromDb = (file: string, name: string) =>
    of(file).imports.some((imp) => !imp.typeOnly && imp.form === "named" && targetOf(file, imp.spec) === dbId && imp.names.includes(name));

  // Rule a: the handlers under app/api.
  const routeFiles = files.filter((f) => /^app\/api\/(?:.*\/)?route\.ts$/.test(f));
  const handlersOf = new Map<string, string[]>();
  const fileOfHandler = new Map<string, string>();
  for (const file of routeFiles) {
    const keys = METHODS.filter((m) => of(file).exportedNames.includes(m)).map((m) => `${m} ${urlOf(file)}`);
    handlersOf.set(file, keys);
    for (const key of keys) fileOfHandler.set(key, file);
  }
  for (const key of fileOfHandler.keys()) {
    if (!(key in inventory.handlers)) problems.push(`rule a: unlisted handler: ${key}`);
  }
  for (const key of Object.keys(inventory.handlers)) {
    if (!fileOfHandler.has(key)) problems.push(`rule a: stale handler: ${key}`);
  }

  // Rule b: every other file under app/.
  const appFiles = files.filter((f) => f.startsWith("app/") && TS_FILE.test(f) && !routeFiles.includes(f));
  for (const file of appFiles) {
    if (!(file in inventory.files)) problems.push(`rule b: unlisted file: ${file}`);
  }
  for (const file of Object.keys(inventory.files)) {
    if (!appFiles.includes(file)) problems.push(`rule b: stale file: ${file}`);
  }
  for (const file of files) {
    if (file.startsWith("app/") && !TS_FILE.test(file) && OTHER_SCRIPT.test(file)) {
      problems.push(`rule b: script file under app/ that isn't .ts or .tsx: ${file}`);
    }
  }

  // Rule c: `client` means "use client".
  for (const file of appFiles) {
    const cls = inventory.files[file];
    if (cls === undefined) continue;
    const isClient = of(file).firstDirective === "use client";
    if (cls === "client" && !isClient) problems.push(`rule c: not a client file: ${file}`);
    if (cls !== "client" && isClient) problems.push(`rule c: client file not listed as client: ${file}`);
  }

  // Rule d: db.ts's exports.
  if (DB_FILE in tree) {
    const db = of(DB_FILE);
    const listed = new Set([...inventory.patientFunctions, ...inventory.otherExports]);
    for (const name of sorted(db.valueExports)) {
      if (!listed.has(name)) problems.push(`rule d: unclassified db export: ${name}`);
    }
    for (const name of listed) {
      if (!db.valueExports.includes(name)) problems.push(`rule d: stale db export: ${name}`);
    }
    for (const name of inventory.otherExports) {
      if (patientFunctions.has(name)) problems.push(`rule d: db export in both lists: ${name}`);
    }
    for (const line of db.unsupportedExports) problems.push(`rule d: unsupported export in ${DB_FILE}: ${line}`);
  } else {
    problems.push(`rule d: no ${DB_FILE} in the tree`);
  }

  // Rule e: the rest of lib/server.
  const serverFiles = files.filter((f) => f.startsWith("lib/server/") && TS_FILE.test(f) && f !== DB_FILE);
  const serverLists = [...inventory.patientModules, ...inventory.internalReaders, ...inventory.otherServerModules];
  for (const file of serverFiles) {
    const times = serverLists.filter((f) => f === file).length;
    if (times === 0) problems.push(`rule e: unlisted server module: ${file}`);
    if (times > 1) problems.push(`rule e: server module in more than one list: ${file}`);
  }
  for (const file of sorted(serverLists)) {
    if (!serverFiles.includes(file)) problems.push(`rule e: stale server module: ${file}`);
  }
  for (const file of inventory.otherServerModules) {
    if (!serverFiles.includes(file)) continue;
    const sources = patientSources(file);
    if (sources.length > 0) problems.push(`rule e: imports patient data: ${file} imports ${sources.join(", ")}`);
  }

  // Rule f: a patient source under app/ needs a class that says so.
  const unclassed = (cls: AuditClass | undefined) => cls === "none" || cls === "client";
  for (const file of routeFiles) {
    const sources = patientSources(file);
    if (sources.length === 0) continue;
    for (const key of handlersOf.get(file) ?? []) {
      const cls = inventory.handlers[key];
      if (unclassed(cls)) problems.push(`rule f: listed ${cls} but imports a patient source: ${key} imports ${sources.join(", ")}`);
    }
  }
  for (const file of appFiles) {
    const sources = patientSources(file);
    const cls = inventory.files[file];
    if (sources.length > 0 && unclassed(cls)) {
      problems.push(`rule f: listed ${cls} but imports a patient source: ${file} imports ${sources.join(", ")}`);
    }
  }

  // Rule g: only static named imports of db.ts and the patient modules.
  for (const file of scripts) {
    for (const imp of of(file).imports) {
      if (imp.typeOnly || imp.form === "named" || imp.form === "side-effect") continue;
      const id = targetOf(file, imp.spec);
      if (id === null || (id !== dbId && !patientModuleIds.has(id))) continue;
      problems.push(`rule g: unanalysable import: ${file} has a ${imp.form} import of ${id}`);
    }
  }

  // Rule h: server code stays behind app/.
  for (const file of scripts) {
    const serverIds = sorted(
      of(file)
        .imports.map((imp) => targetOf(file, imp.spec))
        .filter((id): id is string => id !== null && isServerId(id)),
    );
    const outsideApp = (file.startsWith("components/") || file.startsWith("lib/")) && !file.startsWith("lib/server/");
    const atRoot = !file.includes("/") && file.endsWith(".ts");
    for (const id of serverIds) {
      if (outsideApp) problems.push(`rule h: server code imported outside app/: ${file} imports ${id}`);
      if (atRoot && !(inventory.rootServerImports[file] ?? []).includes(id)) {
        problems.push(`rule h: root file imports server code: ${file} imports ${id}`);
      }
    }
    if (of(file).directives.includes("use server")) problems.push(`rule h: server action: ${file}`);
  }
  for (const [file, ids] of Object.entries(inventory.rootServerImports)) {
    const imported = file in tree ? of(file).imports.map((imp) => targetOf(file, imp.spec)) : [];
    for (const id of ids) {
      if (!imported.includes(id)) problems.push(`rule h: stale root server import: ${file} imports ${id}`);
    }
  }
  for (const file of files) {
    if (file.startsWith("pages/")) problems.push(`rule h: file under pages/: ${file}`);
    if (file.startsWith("src/")) problems.push(`rule h: file under src/: ${file}`);
  }

  // Rule i: each recorded handler goes through its gate, and nothing else does.
  for (const [cls, gate] of GATES) {
    const gateFiles = new Set<string>();
    for (const [key, keyClass] of Object.entries(inventory.handlers)) {
      if (keyClass !== cls) continue;
      const file = fileOfHandler.get(key);
      if (file === undefined) continue;
      gateFiles.add(file);
      if (!importsFromDb(file, gate)) problems.push(`rule i: recorded handler's file doesn't import ${gate}: ${key} (${file})`);
      if (cls === "session-list" && importsFromDb(file, "listSessions")) {
        problems.push(`rule i: session-list handler's file imports listSessions: ${key} (${file})`);
      }
    }
    for (const [file, fileClass] of Object.entries(inventory.files)) {
      if (fileClass !== cls) continue;
      gateFiles.add(file);
      if (file in tree && !importsFromDb(file, gate)) problems.push(`rule i: recorded file doesn't import ${gate}: ${file}`);
    }
    for (const file of scripts) {
      if (!file.startsWith("app/") || gateFiles.has(file)) continue;
      if (importsFromDb(file, gate)) problems.push(`rule i: ${gate} imported by another file under app/: ${file}`);
    }
  }

  // Rule j: the table's name. Text, not syntax: comments count.
  const NAME = `(?:"?public"?\\s*\\.\\s*)?"?${TABLE}"?`;
  for (const file of files) {
    if (file !== DB_FILE && tree[file].includes(TABLE)) problems.push(`rule j: ${TABLE} named outside ${DB_FILE}: ${file}`);
  }
  if (DB_FILE in tree) {
    const inserts = [...tree[DB_FILE].matchAll(new RegExp(`\\bINTO\\s+${NAME}`, "gi"))].length;
    if (inserts !== 1) problems.push(`rule j: INTO ${TABLE} occurs ${inserts} times in ${DB_FILE}, not once`);
    const reads = [...tree[DB_FILE].matchAll(new RegExp(`\\bFROM\\s+${NAME}`, "gi"))].length;
    if (reads === 0) problems.push(`rule j: no FROM ${TABLE} in ${DB_FILE}`);
    if (reads > 1) problems.push(`rule j: FROM ${TABLE} occurs more than once in ${DB_FILE}`);
    for (const m of tree[DB_FILE].matchAll(new RegExp(`\\b(UPDATE|JOIN|TRUNCATE|TABLE)\\s+${NAME}`, "gi"))) {
      problems.push(`rule j: ${m[1].toUpperCase()} directly before ${TABLE} in ${DB_FILE}`);
    }
  }

  // Rule k: the writes to patients and sessions. Text, not syntax: comments
  // count. Case-insensitive, with an optional `public.` and quotes as in rule
  // j, and a word boundary after the name, so `sessions_archive` is not
  // `sessions`.
  for (const [verb, table, inDb] of WRITES) {
    const statement = new RegExp(`\\b${verb.replace(" ", "\\s+")}\\s+(?:"?public"?\\s*\\.\\s*)?"?${table}\\b"?`, "gi");
    for (const file of files) {
      const times = [...tree[file].matchAll(statement)].length;
      if (file === DB_FILE) {
        if (times !== inDb) {
          problems.push(`rule k: ${verb} ${table} occurs ${times} ${times === 1 ? "time" : "times"} in ${DB_FILE}, not ${inDb}`);
        }
      } else if (times > 0) {
        problems.push(`rule k: ${verb} ${table} written outside ${DB_FILE}: ${file}`);
      }
    }
  }

  return sorted(problems);
}

/* ─── The tree, from disk ──────────────────────────────────────────────── */

/**
 * The tree `auditProblems` reads, from the repo at `root`: every `.ts`/`.tsx`
 * under app/, components/ and lib/, every other script file under app/, the
 * root `.ts` files, and every file under a root pages/ or src/.
 */
export function readTree(root: string): Tree {
  const tree: Tree = {};
  const walk = (dir: string, keep: (name: string) => boolean) => {
    if (!existsSync(path.join(root, dir))) return;
    for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel, keep);
      else if (entry.isFile() && keep(entry.name)) tree[rel] = readFileSync(path.join(root, rel), "utf8");
    }
  };
  walk("app", (name) => ANY_SCRIPT.test(name));
  walk("components", (name) => TS_FILE.test(name));
  walk("lib", (name) => TS_FILE.test(name));
  walk("pages", () => true);
  walk("src", () => true);
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".ts")) tree[entry.name] = readFileSync(path.join(root, entry.name), "utf8");
  }
  return tree;
}
