import "server-only";
import { Client, Pool, type ClientBase, type PoolClient } from "pg";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type {
  Appointment,
  AuditEntry,
  AuditKind,
  ClinicalSession,
  ClinicExport,
  ClinicIdentity,
  ClinicProfile,
  ExportAdherence,
  ExportPainLog,
  ExportRecording,
  ExportSegment,
  ExportSession,
  InventoryItem,
  Invoice,
  Patient,
  SegmentInfo,
  SegmentStatus,
  SelectedExercise,
  SeatUsage,
  SessionDraftPatch,
  StaffMember,
} from "@/lib/types";
import { amountFromDb } from "@/lib/amount";
import type { FirstRunSteps } from "@/lib/firstRun";
import type { WebhookEvent } from "@/lib/server/payments";
import type {
  BillingView,
  CancelView,
  CheckoutPlan,
  InvoiceDoc,
  InvoiceStatus,
  PlanChangeView,
  SubscriptionStatus,
} from "@/lib/subscription";

/** Recordings live under this directory (gitignored); everything else is in Postgres. */
export const DATA_DIR =
  process.env.MADA_DATA_DIR || path.join(process.cwd(), "data");
export const RECORDINGS_DIR = path.join(DATA_DIR, "recordings");

export function uid(prefix: string): string {
  return prefix + randomUUID().replaceAll("-", "").slice(0, 12);
}

/** Unguessable handout token (URL-safe, 128 bits). */
export function newToken(): string {
  return randomBytes(16).toString("base64url");
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** Calendar date in the clinic's timezone (Asia/Riyadh), as YYYY-MM-DD. */
export function clinicToday(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Riyadh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/* ─── Connection and startup ──────────────────────────────────────────── */

/** `next start` runs from the repo root, so this is the repo's migrations/. */
const MIGRATIONS_DIR = path.join(process.cwd(), "migrations");

/** Advisory-lock key that serialises startup across processes ("mada"). */
const STARTUP_LOCK = 0x6d616461;

/** A connection: the owner's startup client, or the pooled one a transaction runs on. */
type Queryable = ClientBase;

declare global {
  var __madaPool: Pool | undefined;
  var __madaReady: Promise<void> | undefined;
}

/**
 * The app's pool, as the app role (DATABASE_URL, `mada_app`), which row-level
 * security applies to (#10). One pool per process; survives dev HMR via
 * globalThis. Throws when DATABASE_URL is unset or empty: there is no
 * fallback store.
 */
function pool(): Pool {
  if (globalThis.__madaPool) return globalThis.__madaPool;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is not set. Mada keeps its data in Postgres and has no fallback.");
  }
  const p = new Pool({ connectionString });
  // An idle client can lose its connection (a database restart, a dropped
  // socket). Unhandled, that error crashes the process. The pool has already
  // discarded the client, so logging is all there is to do.
  p.on("error", (err) => console.error("[db] idle Postgres client failed:", err.message));
  globalThis.__madaPool = p;
  return p;
}

/**
 * The startup guard (#10, D3). Row-level security doesn't apply to a
 * superuser or a BYPASSRLS role, and a table's owner can turn it off, so a
 * DATABASE_URL that is any of those would silently serve every clinic's
 * rows. Refuse instead, naming the reason.
 */
async function guardAppRole(p: Pool): Promise<void> {
  const [r] = (
    await p.query<{ role: string; rolsuper: boolean; rolbypassrls: boolean; owned: number }>(
      `SELECT r.rolname AS role, r.rolsuper, r.rolbypassrls,
         (SELECT COUNT(*)::int FROM pg_class c
          WHERE c.relnamespace = 'public'::regnamespace AND c.relowner = r.oid) AS owned
       FROM pg_roles r WHERE r.rolname = current_user`,
    )
  ).rows;
  const reasons: string[] = [];
  if (r.rolsuper) reasons.push("is a superuser");
  if (r.rolbypassrls) reasons.push("has BYPASSRLS");
  if (r.owned > 0) reasons.push(`owns ${r.owned} relation(s) in schema public`);
  if (reasons.length > 0) {
    throw new Error(
      `Refusing to serve: DATABASE_URL connects as role "${r.role}", which ${reasons.join(" and ")}, ` +
        `so row-level security would not apply. Point DATABASE_URL at the app role (mada_app) ` +
        `and DATABASE_OWNER_URL at the owner.`,
    );
  }
}

/** Applies every migrations/*.sql not yet in schema_migrations, in name order. */
async function migrate(client: Queryable): Promise<void> {
  await client.query(
    `CREATE TABLE IF NOT EXISTS schema_migrations(
       name text PRIMARY KEY,
       "appliedAt" text NOT NULL
     )`,
  );
  const applied = new Set(
    (await client.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map(
      (r) => r.name,
    ),
  );
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    if (applied.has(file)) continue;
    await client.query(fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8"));
    await client.query(`INSERT INTO schema_migrations(name, "appliedAt") VALUES ($1, $2)`, [
      file,
      nowIso(),
    ]);
  }
}

/** The clinic the demo seed belongs to: 0002_clinics.sql's one row. */
const SEED_CLINIC_ID = "c1";

/** Runs in a c1 context: under FORCE, an owner that isn't a superuser sees only c1. */
async function seed(client: Queryable): Promise<void> {
  const count = (
    await client.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM patients")
  ).rows[0];
  if (count.n > 0) return;

  const today = clinicToday();
  const at = nowIso();
  // Demo data mirrors the prototype's seed — minus the hardcoded adherence
  // percentages, which now only ever come from real patient logs.
  const patients: Patient[] = [
    {
      id: "p1",
      name: "محمد عبدالله العتيبي",
      phone: "0551234567",
      fileNo: "1042",
      age: 38,
      sex: "ذكر",
      caseKey: "back",
      complaint: "ألم أسفل الظهر منذ شهر، يزداد مع الجلوس المطوّل.",
      status: "نشط",
      createdAt: at,
    },
    {
      id: "p2",
      name: "سارة أحمد الزهراني",
      phone: "0559876543",
      fileNo: "1043",
      age: 29,
      sex: "أنثى",
      caseKey: "neckstrain",
      complaint: "شدّ وتوتّر في الرقبة وأعلى الظهر.",
      status: "متابعة",
      createdAt: at,
    },
    {
      id: "p3",
      name: "فهد سعد القحطاني",
      phone: "0567778889",
      fileNo: "1044",
      age: 45,
      sex: "ذكر",
      caseKey: "knee",
      complaint: "ألم في الركبة بعد النشاط.",
      status: "نشط",
      createdAt: at,
    },
  ];
  const c = SEED_CLINIC_ID;
  for (const p of patients) await insertPatient(client, c, p);

  const insA = `INSERT INTO appointments(id,"patientId",date,time,type,status,clinic_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`;
  await client.query(insA, ["a1", "p1", today, "09:00", "متابعة", "محجوز", c]);
  await client.query(insA, ["a2", "p3", today, "10:30", "كشف", "محجوز", c]);
  await client.query(insA, ["a3", "p2", today, "12:00", "متابعة", "حضر", c]);

  await client.query(
    `INSERT INTO invoices(id,"patientId",date,items,total,paid,clinic_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    ["i1", "p2", today, JSON.stringify([{ desc: "جلسة علاج طبيعي", amount: 300 }]), 300, 1, c],
  );

  const insN = "INSERT INTO inventory(id,name,qty,min,unit,clinic_id) VALUES ($1,$2,$3,$4,$5,$6)";
  await client.query(insN, ["n1", "أقطاب كهربائية (Electrodes)", 6, 10, "عبوة", c]);
  await client.query(insN, ["n2", "جل الموجات فوق الصوتية", 12, 5, "عبوة", c]);
  await client.query(insN, ["n3", "أشرطة مقاومة", 3, 8, "قطعة", c]);
  await client.query(insN, ["n4", "كمادات جل", 15, 6, "قطعة", c]);
}

/**
 * Creates the recordings directory and checks the app role (the guard runs
 * first, so a refused server writes nothing). Then migrates and seeds as the
 * owner (DATABASE_OWNER_URL), on one client of its own, in one transaction
 * that holds an advisory lock, so processes starting together take turns and
 * the seed lands once. That client is closed afterwards: requests never use
 * the owner.
 */
async function startup(): Promise<void> {
  fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
  await guardAppRole(pool());
  const ownerUrl = process.env.DATABASE_OWNER_URL;
  if (!ownerUrl) {
    throw new Error(
      "DATABASE_OWNER_URL is not set. Migrations run as the owner role; DATABASE_URL is the app role and can't run them.",
    );
  }
  const client = new Client({ connectionString: ownerUrl });
  client.on("error", (err) => console.error("[db] owner connection failed:", err.message));
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [STARTUP_LOCK]);
    await migrate(client);
    await client.query("SELECT set_config('app.clinic_id', $1, true)", [SEED_CLINIC_ID]);
    await seed(client);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Startup runs once per process: every query waits on this one promise. A
 * failed startup is forgotten, so the next request tries again, and fails
 * loudly again while the database is still unusable.
 */
function ready(): Promise<void> {
  if (!globalThis.__madaReady) {
    const started = startup();
    globalThis.__madaReady = started;
    started.catch(() => {
      if (globalThis.__madaReady === started) globalThis.__madaReady = undefined;
    });
  }
  return globalThis.__madaReady;
}

/**
 * Runs `fn` between BEGIN and COMMIT on one pooled client, once startup has
 * finished. On any error the transaction is rolled back, and the client
 * always goes back to the pool. `isolation` is only for a transaction that
 * must read one snapshot (#132); every other caller sends plain BEGIN.
 */
async function transaction<T>(
  fn: (db: PoolClient) => Promise<T>,
  isolation?: "repeatable read",
): Promise<T> {
  await ready();
  const client = await pool().connect();
  let broken: Error | undefined;
  try {
    await client.query(isolation ? "BEGIN ISOLATION LEVEL REPEATABLE READ" : "BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK").catch((err: Error) => {
      broken = err;
    });
    throw e;
  } finally {
    // A client whose ROLLBACK failed is destroyed rather than reused.
    client.release(broken);
  }
}

/**
 * A transaction acting for one clinic (#10). set_config(…, true) is
 * `SET LOCAL` with a bind parameter (D8): it ends with the transaction, so
 * the pooled connection carries no clinic into the next request. Every query
 * on a clinic-scoped table runs inside one of these.
 */
function inClinic<T>(
  clinicId: string,
  fn: (db: PoolClient) => Promise<T>,
  isolation?: "repeatable read",
): Promise<T> {
  return transaction(async (db) => {
    // Under REPEATABLE READ the snapshot is taken by this first statement.
    await db.query("SELECT set_config('app.clinic_id', $1, true)", [clinicId]);
    return fn(db);
  }, isolation);
}

/** Rows of one query, as `clinicId`. */
function rows<R extends Row = Row>(clinicId: string, sql: string, params: unknown[] = []): Promise<R[]> {
  return inClinic(clinicId, async (db) => (await db.query<R>(sql, params)).rows);
}

/** Number of rows one write touched, as `clinicId`. */
function write(clinicId: string, sql: string, params: unknown[] = []): Promise<number> {
  return inClinic(clinicId, async (db) => (await db.query(sql, params)).rowCount ?? 0);
}

/** Rows of one query on `clinics`, which has no clinic_id and no RLS. */
async function clinicsRows<R extends Row = Row>(sql: string, params: unknown[] = []): Promise<R[]> {
  await ready();
  return (await pool().query<R>(sql, params)).rows;
}

/* ─── Row mapping ─────────────────────────────────────────────────────── */

type Row = Record<string, unknown>;

function toPatient(r: Row): Patient {
  return {
    id: r.id as string,
    name: r.name as string,
    phone: r.phone as string,
    fileNo: r.fileNo as string,
    age: (r.age as number | null) ?? null,
    sex: r.sex as string,
    caseKey: r.caseKey as Patient["caseKey"],
    complaint: r.complaint as string,
    status: r.status as string,
    createdAt: r.createdAt as string,
  };
}

function toInvoice(r: Row): Invoice {
  let items: Invoice["items"] = [];
  try {
    const parsed = JSON.parse(r.items as string);
    if (Array.isArray(parsed)) items = parsed;
  } catch {
    /* keep [] — a corrupt row must not take the screen down */
  }
  return {
    id: r.id as string,
    patientId: r.patientId as string,
    date: r.date as string,
    items,
    total: amountFromDb(r.total),
    paid: !!r.paid,
  };
}

function parseSelected(raw: unknown): Record<string, SelectedExercise> {
  try {
    const parsed = JSON.parse(raw as string);
    if (parsed && typeof parsed === "object") return parsed;
  } catch {
    /* {} below */
  }
  return {};
}

function toSession(r: Row): ClinicalSession {
  let suggestedDx: string[] = [];
  try {
    const parsed = JSON.parse(r.suggestedDx as string);
    if (Array.isArray(parsed)) {
      suggestedDx = parsed.filter((x): x is string => typeof x === "string");
    }
  } catch {
    /* keep [] */
  }
  return {
    id: r.id as string,
    patientId: r.patientId as string,
    status: r.status as ClinicalSession["status"],
    therapistName: (r.therapistName as string | null) ?? "",
    step: r.step as number,
    dialogue: r.dialogue as string,
    assessment: r.assessment as string,
    dx: r.dx as string,
    date: r.date as string,
    sessionsCount: r.sessionsCount as string,
    frequency: r.frequency as string,
    home: r.home as string,
    follow: r.follow as string,
    pain: r.pain as string,
    advice: r.advice as string,
    planNotes: r.planNotes as string,
    selected: parseSelected(r.selected),
    suggestedDx,
    report: r.report as string,
    sealed: !!r.sealed,
    sealDate: r.sealDate as string,
    handoutToken: r.handoutToken as string,
    consentAt: (r.consentAt as string | null) ?? null,
    createdAt: r.createdAt as string,
    updatedAt: r.updatedAt as string,
    finishedAt: (r.finishedAt as string | null) ?? null,
  };
}

/* ─── Clinics ─────────────────────────────────────────────────────────── */
// Where the current clinic comes from is lib/server/clinic.ts's business.
// Creates take it as `clinicId`; the composite FKs keep a child in its
// parent's clinic (#9, 9a). Every read and update on a clinic-scoped table
// takes `clinicId` too and filters on it, so another clinic's id looks
// exactly like a missing one (#9, 9b).
//
// Since #10 every such query also runs in a transaction acting for that
// clinic (`rows`, `write`, `inClinic`), so row-level security hides the other
// clinics' rows even from a query that forgets its filter. The filters stay:
// RLS is the backstop, not a replacement. The handout page and the
// transcription worker have no request clinic; they take theirs from the
// token's session (`withHandout`) and from the queued job.

/** A clinic's display name, read on every call (no cache, #47). */
export async function clinicName(id: string): Promise<string> {
  const [r] = await clinicsRows<{ name: string }>("SELECT name FROM clinics WHERE id=$1", [id]);
  if (!r) throw new Error(`No clinic "${id}" in clinics.`);
  return r.name;
}

/** A clinic's first steps (#274), read on every call. No patient field. */
export async function firstRunSteps(clinicId: string): Promise<FirstRunSteps> {
  const [r] = await rows<FirstRunSteps>(
    clinicId,
    `SELECT
       EXISTS (SELECT 1 FROM clinic_profiles WHERE clinic_id=$1) AS profile,
       EXISTS (SELECT 1 FROM patients WHERE clinic_id=$1) AS patient,
       EXISTS (SELECT 1 FROM sessions WHERE clinic_id=$1 AND status='final') AS session,
       EXISTS (SELECT 1 FROM memberships WHERE clinic_id=$1 AND role='therapist' AND deactivated_at IS NULL) AS therapist`,
    [clinicId],
  );
  return r;
}

/**
 * A clinic's subscription status, read on every call (no cache, #131), or null
 * when the clinic has no subscription row.
 */
export async function subscriptionStatus(clinicId: string): Promise<string | null> {
  const [r] = await rows<{ status: string }>(
    clinicId,
    "SELECT status FROM subscriptions WHERE clinic_id=$1",
    [clinicId],
  );
  return r ? r.status : null;
}

/**
 * Whether the clinic's subscription gives it the impact numbers (#276), read on
 * every call (no cache): it is trialing, it has no plan set, or its plan
 * version has `impact_dashboard`. A clinic with no subscription row is an error.
 */
export async function impactIncluded(clinicId: string): Promise<boolean> {
  const [r] = await rows<{ included: boolean }>(
    clinicId,
    `SELECT s.status = 'trialing' OR s.plan_code IS NULL
            OR COALESCE(p.features @> ARRAY['impact_dashboard']::text[], false) AS included
       FROM subscriptions s
       LEFT JOIN plans p ON p.code = s.plan_code AND p.version = s.plan_version
      WHERE s.clinic_id = $1`,
    [clinicId],
  );
  if (!r) throw new Error(`No subscription for clinic "${clinicId}".`);
  return r.included;
}

/**
 * The subscription's status and period end for the clinic banners (#134), read
 * through RLS on every call (no cache). Null when the clinic has no row.
 */
export async function subscriptionBanner(
  clinicId: string,
): Promise<{ status: string; periodEnd: Date | null } | null> {
  const [r] = await rows<{ status: string; current_period_end: Date | null }>(
    clinicId,
    "SELECT status, current_period_end FROM subscriptions WHERE clinic_id=$1",
    [clinicId],
  );
  return r ? { status: r.status, periodEnd: r.current_period_end } : null;
}

/** An account's display name, as seen from `clinicId`, read on every call (no cache, #48). */
export async function staffName(clinicId: string, staffId: string): Promise<string> {
  const [r] = await rows<{ name: string }>(clinicId, "SELECT name FROM staff WHERE id=$1", [staffId]);
  if (!r) throw new Error(`No staff "${staffId}" in clinic "${clinicId}".`);
  return r.name;
}

/** Every clinic, for the worker's recovery (D6). */
export async function listClinicIds(): Promise<string[]> {
  return (await clinicsRows<{ id: string }>(`SELECT id FROM clinics ORDER BY id COLLATE "C"`)).map((r) => r.id);
}

/* ─── Patients ────────────────────────────────────────────────────────── */
// Text sorts use COLLATE "C": byte order, as SQLite compared, whatever
// locale the database was created with.

export async function listPatients(clinicId: string): Promise<Patient[]> {
  return (
    await rows(
      clinicId,
      `SELECT * FROM patients WHERE clinic_id=$1 ORDER BY "createdAt" COLLATE "C" DESC, id COLLATE "C"`,
      [clinicId],
    )
  ).map(toPatient);
}

export async function getPatient(clinicId: string, id: string): Promise<Patient | null> {
  return inClinic(clinicId, (db) => patientOn(db, clinicId, id));
}

/** Shared with the handout path, which reads on its own transaction. */
async function patientOn(db: Queryable, clinicId: string, id: string): Promise<Patient | null> {
  const [r] = (await db.query("SELECT * FROM patients WHERE id=$1 AND clinic_id=$2", [id, clinicId])).rows;
  return r ? toPatient(r) : null;
}

/**
 * A new patient in `actor`'s clinic, recorded as created by `actor` (#112):
 * the patient's row and its `patient_created` audit row in one transaction.
 * `unrecorded` when the audit row can't be written; no patient is kept then.
 */
export async function createPatient(
  actor: Actor,
  p: Omit<Patient, "id" | "createdAt">,
): Promise<{ status: "created"; patient: Patient } | { status: "unrecorded" }> {
  const patient: Patient = { ...p, id: uid("p"), createdAt: nowIso() };
  return inClinic(actor.clinicId, async (db) => {
    await insertPatient(db, actor.clinicId, patient);
    if (!(await recordEvent(db, actor, patient.id, "patient_created", null))) return { status: "unrecorded" };
    return { status: "created", patient };
  });
}

/** Shared with the seed, which runs on startup's own client. */
async function insertPatient(db: Queryable, clinicId: string, p: Patient): Promise<void> {
  await db.query(
    `INSERT INTO patients(id,name,phone,"fileNo",age,sex,"caseKey",complaint,status,"createdAt",clinic_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [p.id, p.name, p.phone, p.fileNo, p.age, p.sex, p.caseKey, p.complaint, p.status, p.createdAt, clinicId],
  );
}

/** Per clinic: each clinic numbers its patients from 1042 (D3). */
export async function nextFileNo(clinicId: string): Promise<string> {
  // ::int, or pg returns the bigint count as a string and this concatenates.
  const [{ n }] = await rows<{ n: number }>(
    clinicId,
    "SELECT COUNT(*)::int AS n FROM patients WHERE clinic_id=$1",
    [clinicId],
  );
  return String(1042 + n);
}

/* ─── Appointments ────────────────────────────────────────────────────── */

/** Named columns: the rows go to the API as they are, so clinic_id must stay out. */
const APPOINTMENT_COLUMNS = `id,"patientId",date,time,type,status`;

/* ─── Sessions ────────────────────────────────────────────────────────── */

export async function listSessions(
  clinicId: string,
  patientId?: string,
): Promise<ClinicalSession[]> {
  const list = patientId
    ? await rows(
        clinicId,
        `SELECT * FROM sessions WHERE clinic_id=$1 AND "patientId"=$2 ORDER BY "createdAt" COLLATE "C" DESC`,
        [clinicId, patientId],
      )
    : await rows(clinicId, `SELECT * FROM sessions WHERE clinic_id=$1 ORDER BY "createdAt" COLLATE "C" DESC`, [
        clinicId,
      ]);
  return list.map(toSession);
}

export async function getSession(clinicId: string, id: string): Promise<ClinicalSession | null> {
  const [r] = await rows(clinicId, "SELECT * FROM sessions WHERE id=$1 AND clinic_id=$2", [id, clinicId]);
  return r ? toSession(r) : null;
}

/** The handout page's view of the database: one session, in that session's clinic. */
export type Handout = {
  session: ClinicalSession;
  patient: () => Promise<Patient | null>;
  adherence: () => Promise<AdherenceLog[]>;
  painLogs: () => Promise<PainLog[]>;
  identity: () => Promise<ClinicIdentity>;
  logo: () => Promise<{ contentType: string; image: Buffer } | null>;
  setAdherence: (day: string, exIdx: number, done: boolean) => Promise<void>;
  setPainLog: (day: string, pain: number) => Promise<void>;
};

/**
 * The handout-token path (D5). The token is the credential, and the handout
 * page has no clinic of its own. One transaction sets `app.handout_token`,
 * which the token policy on `sessions` lets read that one session, then sets
 * `app.clinic_id` to the session's clinic, and runs `fn` on that transaction.
 * Both settings end with it. Null, without calling `fn`, when no session has
 * this token.
 */
export async function withHandout<T>(token: string, fn: (h: Handout) => Promise<T>): Promise<T | null> {
  return transaction(async (db) => {
    await db.query("SELECT set_config('app.handout_token', $1, true)", [token]);
    const [r] = (await db.query(`SELECT * FROM sessions WHERE "handoutToken"=$1`, [token])).rows;
    if (!r) return null;
    const clinicId = r.clinic_id as string;
    await db.query("SELECT set_config('app.clinic_id', $1, true)", [clinicId]);
    const session = toSession(r);
    return fn({
      session,
      patient: () => patientOn(db, clinicId, session.patientId),
      adherence: () => adherenceOn(db, clinicId, session.id),
      painLogs: () => painLogsOn(db, clinicId, session.id),
      identity: () => identityOn(db, clinicId),
      logo: () => logoOn(db, clinicId),
      setAdherence: (day, exIdx, done) => setAdherenceOn(db, clinicId, session.id, day, exIdx, done),
      setPainLog: (day, pain) => setPainLogOn(db, clinicId, session.id, day, pain),
    });
  });
}

/** What a handout shows of its clinic: never the address or the id. */
async function identityOn(db: PoolClient, clinicId: string): Promise<ClinicIdentity> {
  const [r] = (
    await db.query<ClinicIdentity>(
      `SELECT c.name, p.phone,
  EXISTS (SELECT 1 FROM clinic_logos l WHERE l.clinic_id = c.id) AS logo
FROM clinics c LEFT JOIN clinic_profiles p ON p.clinic_id = c.id
WHERE c.id = $1`,
      [clinicId],
    )
  ).rows;
  if (!r) throw new Error(`No clinic "${clinicId}" in clinics.`);
  return { name: r.name, phone: r.phone, logo: r.logo };
}

async function logoOn(db: PoolClient, clinicId: string): Promise<{ contentType: string; image: Buffer } | null> {
  const [r] = (
    await db.query<{ contentType: string; image: Buffer }>(
      'SELECT content_type AS "contentType", image FROM clinic_logos WHERE clinic_id = $1',
      [clinicId],
    )
  ).rows;
  return r ?? null;
}

/**
 * A new draft session for `patientId`, created by the signed-in account
 * `staffId` (#48). One transaction acting for the clinic reads the account's
 * name (RLS shows an account only from a clinic it belongs to) and inserts
 * the row with `staff_id` and `therapistName` set from it. The name is a
 * snapshot: stamped here and never patched, so a later rename doesn't change
 * it. `staff_id` never leaves the server (`toSession` doesn't map it).
 */
export async function createSession(
  clinicId: string,
  patientId: string,
  staffId: string,
): Promise<ClinicalSession> {
  return inClinic(clinicId, async (db) => {
    const [account] = (await db.query<{ name: string }>("SELECT name FROM staff WHERE id=$1", [staffId])).rows;
    if (!account) throw new Error(`No staff "${staffId}" in clinic "${clinicId}".`);
    const at = nowIso();
    const session: ClinicalSession = {
      id: uid("s"),
      patientId,
      status: "draft",
      therapistName: account.name,
      step: 0,
      dialogue: "",
      assessment: "",
      dx: "",
      date: clinicToday(),
      sessionsCount: "",
      frequency: "",
      home: "",
      follow: "",
      pain: "",
      advice: "",
      planNotes: "",
      selected: {},
      suggestedDx: [],
      report: "",
      sealed: false,
      sealDate: "",
      handoutToken: newToken(),
      consentAt: null,
      createdAt: at,
      updatedAt: at,
      finishedAt: null,
    };
    await db.query(
      `INSERT INTO sessions(id,"patientId",status,"therapistName",step,dialogue,assessment,dx,date,"sessionsCount",frequency,home,follow,pain,advice,"planNotes",selected,"suggestedDx",report,sealed,"sealDate","handoutToken","consentAt","createdAt","updatedAt","finishedAt",clinic_id,staff_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28)`,
      [
        session.id,
        session.patientId,
        session.status,
        session.therapistName,
        session.step,
        session.dialogue,
        session.assessment,
        session.dx,
        session.date,
        session.sessionsCount,
        session.frequency,
        session.home,
        session.follow,
        session.pain,
        session.advice,
        session.planNotes,
        JSON.stringify(session.selected),
        JSON.stringify(session.suggestedDx),
        session.report,
        session.sealed ? 1 : 0,
        session.sealDate,
        session.handoutToken,
        session.consentAt,
        session.createdAt,
        session.updatedAt,
        session.finishedAt,
        clinicId,
        staffId,
      ],
    );
    return session;
  });
}

const DRAFT_FIELDS = [
  "step",
  "dialogue",
  "assessment",
  "dx",
  "date",
  "sessionsCount",
  "frequency",
  "home",
  "follow",
  "pain",
  "advice",
  "planNotes",
  "selected",
  "suggestedDx",
  "report",
  "sealed",
  "sealDate",
] as const;

/**
 * Autosave: applies only whitelisted fields to a draft and returns the row as
 * saved, recording for `actor` what the save changed (#112). One transaction
 * reads the row under a lock, updates it and compares the stored values
 * before and after. The patch is never compared: the wizard sends every field
 * on every save. One audit row is written for each of the diagnosis, the
 * report and the report's seal whose stored value changed, in that order; a
 * save that changes none of them writes none. `unrecorded` when a row can't
 * be written: nothing of the save is kept then.
 *
 * 'not_draft' when the session is finished: decided under the row's lock, and
 * again by the UPDATE's own `status='draft'` condition, so a finish that
 * commits first, or concurrently, is never answered as saved (#27). A patch
 * with no fields takes no lock, writes nothing and reads the row instead.
 */
export async function patchSession(
  actor: Actor,
  id: string,
  patch: SessionDraftPatch,
): Promise<
  { status: "patched"; session: ClinicalSession } | { status: "not_draft" | "not_found" | "unrecorded" }
> {
  const clinicId = actor.clinicId;
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const f of DRAFT_FIELDS) {
    if (!(f in patch)) continue;
    const v = patch[f];
    if (f === "selected") params.push(JSON.stringify(v ?? {}));
    else if (f === "suggestedDx") params.push(JSON.stringify(v ?? []));
    else if (f === "sealed") params.push(v ? 1 : 0);
    else params.push(v);
    // `f` comes from DRAFT_FIELDS, never from the request; quoted for camelCase.
    sets.push(`"${f}"=$${params.length}`);
  }
  if (!sets.length) {
    const session = await getSession(clinicId, id);
    if (!session) return { status: "not_found" };
    if (session.status !== "draft") return { status: "not_draft" };
    return { status: "patched", session };
  }
  params.push(nowIso(), id, clinicId);
  const n = params.length;
  return inClinic(clinicId, async (db) => {
    // The lock is the one the UPDATE below takes anyway. A second save of this
    // session waits here and then compares against what the first committed.
    // An open's audit insert holds only a key-share lock on this row, which
    // this lock doesn't conflict with; FOR UPDATE would make saves wait for it.
    const [before] = (
      await db.query<Row>("SELECT * FROM sessions WHERE id=$1 AND clinic_id=$2 FOR NO KEY UPDATE", [id, clinicId])
    ).rows;
    if (!before) return { status: "not_found" };
    if (before.status !== "draft") return { status: "not_draft" };
    const [after] = (
      await db.query<Row>(
        `UPDATE sessions SET ${sets.join(",")}, "updatedAt"=$${n - 2} WHERE id=$${n - 1} AND clinic_id=$${n} AND status='draft' RETURNING *`,
        params,
      )
    ).rows;
    if (!after) return { status: "not_draft" };

    // Plain string inequality on the stored text, with no trimming. A seal is
    // recorded when the report becomes sealed, and when the date printed
    // beside a seal changes while it stays sealed.
    const kinds: AuditKind[] = [];
    if (before.dx !== after.dx) kinds.push("diagnosis_changed");
    if (before.report !== after.report) kinds.push("report_changed");
    if (!!after.sealed && (!before.sealed || before.sealDate !== after.sealDate)) kinds.push("report_sealed");
    if (!!before.sealed && !after.sealed) kinds.push("report_unsealed");
    // The audit inserts are the transaction's last statements, and the first
    // one that fails ends it: see `recordEvent`.
    for (const kind of kinds) {
      if (!(await recordEvent(db, actor, after.patientId as string, kind, after.id as string))) {
        return { status: "unrecorded" };
      }
    }
    return { status: "patched", session: toSession(after) };
  });
}

export async function setSessionConsent(
  clinicId: string,
  id: string,
): Promise<ClinicalSession | null> {
  await write(
    clinicId,
    `UPDATE sessions SET "consentAt"=$1, "updatedAt"=$2 WHERE id=$3 AND clinic_id=$4 AND "consentAt" IS NULL`,
    [nowIso(), nowIso(), id, clinicId],
  );
  return getSession(clinicId, id);
}

/**
 * Finish: marks final and records the finish for `actor` (#112), atomically,
 * in one transaction acting for the clinic. A session that is already final
 * changes nothing: no audit row. `unrecorded` when the audit row can't be
 * written: the session stays a draft. The session in the answer is read after
 * the transaction, and is null for an unknown id.
 */
export async function finishSession(
  actor: Actor,
  id: string,
): Promise<{ status: "done"; session: ClinicalSession | null } | { status: "unrecorded" }> {
  const clinicId = actor.clinicId;
  const recorded = await inClinic(clinicId, async (client) => {
    const at = nowIso();
    const [finished] = (
      await client.query<{ patientId: string }>(
        `UPDATE sessions SET status='final', "finishedAt"=$1, "updatedAt"=$2 WHERE id=$3 AND clinic_id=$4 AND status='draft' RETURNING "patientId"`,
        [at, at, id, clinicId],
      )
    ).rows;
    if (!finished) return true;
    // The transaction's last statement: see `recordEvent`.
    return recordEvent(client, actor, finished.patientId, "session_finished", id);
  });
  if (!recorded) return { status: "unrecorded" };
  return { status: "done", session: await getSession(clinicId, id) };
}

/* ─── Recordings & segments ───────────────────────────────────────────── */

export async function createRecording(
  clinicId: string,
  sessionId: string,
  mime: string,
): Promise<string> {
  const id = uid("r");
  await write(
    clinicId,
    `INSERT INTO recordings(id,"sessionId",mime,"startedAt",clinic_id) VALUES ($1,$2,$3,$4,$5)`,
    [id, sessionId, mime, nowIso(), clinicId],
  );
  fs.mkdirSync(path.join(RECORDINGS_DIR, id), { recursive: true });
  return id;
}

type RecordingRow = { id: string; sessionId: string; mime: string; startedAt: string };

/** Named columns, so clinic_id stays out of the row. */
const RECORDING_COLUMNS = `id,"sessionId",mime,"startedAt"`;

export async function getRecording(clinicId: string, id: string): Promise<RecordingRow | null> {
  const [r] = await rows<RecordingRow>(
    clinicId,
    `SELECT ${RECORDING_COLUMNS} FROM recordings WHERE id=$1 AND clinic_id=$2`,
    [id, clinicId],
  );
  return r ?? null;
}

export function segmentPath(recordingId: string, seq: number, ext: string): string {
  return path.join(RECORDINGS_DIR, recordingId, `${seq}.${ext}`);
}

export async function segmentAudioExists(recordingId: string, seq: number, ext: string): Promise<boolean> {
  try {
    await fs.promises.stat(segmentPath(recordingId, seq, ext));
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return !(code === "ENOENT" || code === "ENOTDIR");
  }
}

export type RemoveOutcome = { outcome: "deleted" } | { outcome: "missing" } | { outcome: "failed"; code: string };

/**
 * The one place a recording file is removed (#265). Never rejects, logs
 * nothing: the caller decides what a failure means.
 */
export async function removeRecordingFile(dir: string, name: string): Promise<RemoveOutcome> {
  const bad = (v: string) => v === "" || v === "." || v === ".." || /[/\\\0]/.test(v);
  if (bad(dir) || bad(name)) return { outcome: "failed", code: "invalid_name" };
  try {
    await fs.promises.unlink(path.join(RECORDINGS_DIR, dir, name));
    return { outcome: "deleted" };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { outcome: "missing" };
    return { outcome: "failed", code: typeof code === "string" ? code : "unknown" };
  }
}

/**
 * Remove a segment's audio file once its text is stored. Never rejects: a
 * missing file is fine, any other failure is logged by code only.
 */
export async function deleteSegmentAudio(recordingId: string, seq: number, ext: string): Promise<void> {
  const r = await removeRecordingFile(recordingId, `${seq}.${ext}`);
  if (r.outcome === "failed") console.error(`[audio] could not delete ${recordingId}/${seq}: ${r.code}`);
}

/**
 * For the audio cleanup (#265): every recording of one clinic among `recordingIds`,
 * with its segments' states (seq and status are null for a recording with none).
 */
export async function segmentFileStates(
  clinicId: string,
  recordingIds: string[],
): Promise<{ recordingId: string; mime: string; seq: number | null; status: SegmentStatus | null }[]> {
  return inClinic(clinicId, async (db) => {
    await db.query("SELECT set_config('statement_timeout','30s',true)");
    const res = await db.query<{ recordingId: string; mime: string; seq: number | null; status: SegmentStatus | null }>(
      `SELECT r.id AS "recordingId", r.mime, s.seq, s.status FROM recordings r LEFT JOIN segments s ON s."recordingId"=r.id AND s.clinic_id=r.clinic_id WHERE r.clinic_id=$1 AND r.id = ANY($2::text[])`,
      [clinicId, recordingIds],
    );
    return res.rows;
  });
}

/**
 * `preferred` is the device's transcription choice at upload time, stored
 * opaquely (the transcribe module interprets it) so a switch mid-recording
 * applies from the next segment on.
 */
export async function upsertSegment(
  clinicId: string,
  recordingId: string,
  seq: number,
  bytes: number,
  preferred = "",
): Promise<number> {
  const at = nowIso();
  return write(
    clinicId,
    `INSERT INTO segments("recordingId",seq,status,text,error,bytes,preferred,"createdAt","updatedAt",clinic_id)
     VALUES ($1,$2,'uploaded','','',$3,$4,$5,$6,$7)
     ON CONFLICT("recordingId",seq) DO UPDATE SET status='uploaded', error='', bytes=excluded.bytes, preferred=excluded.preferred, "updatedAt"=excluded."updatedAt"
     WHERE segments.clinic_id=excluded.clinic_id AND segments.status <> 'done'`,
    [recordingId, seq, bytes, preferred, at, at, clinicId],
  );
}

/**
 * The transcription worker's clinic is the job's; the retry route passes the
 * request's.
 */
export async function setSegmentStatus(
  clinicId: string,
  recordingId: string,
  seq: number,
  status: SegmentStatus,
  fields: { text?: string; error?: string; provider?: string; note?: string; preferred?: string } = {},
): Promise<number> {
  return write(
    clinicId,
    `UPDATE segments SET status=$1, text=COALESCE($2, text), error=COALESCE($3, error),
       provider=COALESCE($4, provider), note=COALESCE($5, note), preferred=COALESCE($6, preferred), "updatedAt"=$7
     WHERE "recordingId"=$8 AND seq=$9 AND clinic_id=$10 AND (status <> 'done' OR $1 = 'done')`,
    [
      status,
      fields.text ?? null,
      fields.error ?? null,
      fields.provider ?? null,
      fields.note ?? null,
      fields.preferred ?? null,
      nowIso(),
      recordingId,
      seq,
      clinicId,
    ],
  );
}

/** The transcription worker's, as the job's clinic. */
export async function segmentPreference(clinicId: string, recordingId: string, seq: number): Promise<string> {
  const [row] = await rows<{ preferred: string }>(
    clinicId,
    `SELECT preferred FROM segments WHERE "recordingId"=$1 AND seq=$2 AND clinic_id=$3`,
    [recordingId, seq, clinicId],
  );
  return row?.preferred ?? "";
}

export async function listSegments(clinicId: string, recordingId: string): Promise<SegmentInfo[]> {
  return rows<SegmentInfo>(
    clinicId,
    `SELECT seq,status,text,error,provider,note FROM segments WHERE "recordingId"=$1 AND clinic_id=$2 ORDER BY seq`,
    [recordingId, clinicId],
  );
}

export async function getSegment(
  clinicId: string,
  recordingId: string,
  seq: number,
): Promise<SegmentInfo | null> {
  const [r] = await rows<SegmentInfo>(
    clinicId,
    `SELECT seq,status,text,error,provider,note FROM segments WHERE "recordingId"=$1 AND seq=$2 AND clinic_id=$3`,
    [recordingId, seq, clinicId],
  );
  return r ?? null;
}

/**
 * Tail of the transcript before `seq` — context prompt for continuity.
 * The transcription worker's, as the job's clinic.
 */
export async function transcriptTailBefore(clinicId: string, recordingId: string, seq: number): Promise<string> {
  const list = await rows<{ text: string }>(
    clinicId,
    `SELECT text FROM segments WHERE "recordingId"=$1 AND seq<$2 AND status='done' AND clinic_id=$3 ORDER BY seq`,
    [recordingId, seq, clinicId],
  );
  return list
    .map((r) => r.text)
    .join(" ")
    .slice(-300);
}

/**
 * One clinic's segments left `uploaded` or `transcribing` when the server
 * last stopped. The worker's recovery asks once per clinic (D6).
 */
export async function listPendingSegments(clinicId: string): Promise<{ recordingId: string; seq: number }[]> {
  return rows<{ recordingId: string; seq: number }>(
    clinicId,
    `SELECT "recordingId", seq FROM segments WHERE status IN ('uploaded','transcribing') AND clinic_id=$1
     ORDER BY "recordingId" COLLATE "C", seq`,
    [clinicId],
  );
}

/* ─── Adherence (patient-logged) ──────────────────────────────────────── */
// The handout page writes these through `withHandout`, in the token's
// session's clinic. The clinic screens read them through
// lib/server/adherence.ts, in the request's.

export type AdherenceLog = { day: string; exIdx: number; done: boolean };
export type PainLog = { day: string; pain: number; updatedAt: string };

async function setAdherenceOn(
  db: Queryable,
  clinicId: string,
  sessionId: string,
  day: string,
  exIdx: number,
  done: boolean,
): Promise<void> {
  await db.query(
    `INSERT INTO adherence("sessionId",day,"exIdx",done,"updatedAt",clinic_id)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT("sessionId",day,"exIdx") DO UPDATE SET done=excluded.done, "updatedAt"=excluded."updatedAt"`,
    [sessionId, day, exIdx, done ? 1 : 0, nowIso(), clinicId],
  );
}

async function setPainLogOn(
  db: Queryable,
  clinicId: string,
  sessionId: string,
  day: string,
  pain: number,
): Promise<void> {
  await db.query(
    `INSERT INTO pain_logs("sessionId",day,pain,"updatedAt",clinic_id)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT("sessionId",day) DO UPDATE SET pain=excluded.pain, "updatedAt"=excluded."updatedAt"`,
    [sessionId, day, pain, nowIso(), clinicId],
  );
}

async function adherenceOn(db: Queryable, clinicId: string, sessionId: string): Promise<AdherenceLog[]> {
  return (
    await db.query<{ day: string; exIdx: number; done: number }>(
      `SELECT day,"exIdx",done FROM adherence WHERE "sessionId"=$1 AND clinic_id=$2 ORDER BY day COLLATE "C","exIdx"`,
      [sessionId, clinicId],
    )
  ).rows.map((r) => ({ day: r.day, exIdx: r.exIdx, done: !!r.done }));
}

async function painLogsOn(db: Queryable, clinicId: string, sessionId: string): Promise<PainLog[]> {
  return (
    await db.query<PainLog>(
      `SELECT day,pain,"updatedAt" FROM pain_logs WHERE "sessionId"=$1 AND clinic_id=$2 ORDER BY day COLLATE "C"`,
      [sessionId, clinicId],
    )
  ).rows;
}

export function listAdherence(clinicId: string, sessionId: string): Promise<AdherenceLog[]> {
  return inClinic(clinicId, (db) => adherenceOn(db, clinicId, sessionId));
}

export function listPainLogs(clinicId: string, sessionId: string): Promise<PainLog[]> {
  return inClinic(clinicId, (db) => painLogsOn(db, clinicId, sessionId));
}

/** Latest adherence or pain log for a session (ISO text), or null when none. */
export async function lastLogAt(clinicId: string, sessionId: string): Promise<string | null> {
  const [{ t }] = await rows<{ t: string | null }>(
    clinicId,
    `SELECT MAX(t COLLATE "C") AS t FROM (
       SELECT MAX("updatedAt" COLLATE "C") AS t FROM adherence WHERE "sessionId"=$1 AND clinic_id=$2
       UNION ALL
       SELECT MAX("updatedAt" COLLATE "C") AS t FROM pain_logs WHERE "sessionId"=$1 AND clinic_id=$2
     ) AS logs`,
    [sessionId, clinicId],
  );
  return t ?? null;
}

/* ─── Impact numbers (#275) ───────────────────────────────────────────── */

export type ImpactRows = {
  sessions: Pick<
    ClinicalSession,
    "id" | "patientId" | "status" | "createdAt" | "finishedAt" | "date" | "selected"
  >[];
  ticks: { sessionId: string; day: string }[];
  pains: { sessionId: string; day: string; pain: number; updatedAt: string }[];
};

/**
 * What the impact numbers are computed from, in one snapshot: every finished
 * session, newest created first as `listSessions` orders them, and the ticks
 * and pain readings dated `from` to `to`. No name, contact or token.
 */
export function impactRows(clinicId: string, from: string, to: string): Promise<ImpactRows> {
  return inClinic(
    clinicId,
    async (db) => {
      const sessions = await db.query<Row>(
        `SELECT id,"patientId","createdAt","finishedAt",date,selected FROM sessions
          WHERE clinic_id=$1 AND status='final' ORDER BY "createdAt" COLLATE "C" DESC`,
        [clinicId],
      );
      const ticks = await db.query<ImpactRows["ticks"][number]>(
        `SELECT "sessionId",day FROM adherence
          WHERE clinic_id=$1 AND done=1 AND day COLLATE "C" >= $2 AND day COLLATE "C" <= $3`,
        [clinicId, from, to],
      );
      const pains = await db.query<ImpactRows["pains"][number]>(
        `SELECT "sessionId",day,pain,"updatedAt" FROM pain_logs
          WHERE clinic_id=$1 AND day COLLATE "C" >= $2 AND day COLLATE "C" <= $3`,
        [clinicId, from, to],
      );
      return {
        sessions: sessions.rows.map((r) => ({
          id: r.id as string,
          patientId: r.patientId as string,
          status: "final",
          createdAt: r.createdAt as string,
          finishedAt: (r.finishedAt as string | null) ?? null,
          date: r.date as string,
          selected: parseSelected(r.selected),
        })),
        ticks: ticks.rows,
        pains: pains.rows,
      };
    },
    "repeatable read",
  );
}

/* ─── Audit record (#111, #112, #113) ─────────────────────────────────── */
// Who opened a patient's data (0014), who changed it (0015), and who viewed
// its record (0016). The four open gates below, and `createPatient`,
// `patchSession` and `finishSession` above, are the only writers. An open
// gate reads what its route hands over and inserts the record's rows in one
// transaction acting for the account's clinic, so data is never returned
// without a committed row. A change is written and its rows inserted in one
// such transaction, the inserts last, so a change is never kept without its
// row, nor a row without its change. The app role may insert and, since
// 0016, read its own clinic's rows under row-level security. The app reads
// them through `openPatientAudit` alone, and still changes or removes none.
//
// If a row can't be written the function answers `unrecorded`, with nothing
// it read and nothing it wrote kept, and the route refuses the request (#111
// D11, #112 D10). Only the insert's own error is caught. A failed read, a
// failed change, COMMIT or connection stays an error, and a 500, as
// everywhere else in this file.

/** The signed-in account a row is recorded for: the request's sign-in, never a value the request sent. */
type Actor = { staffId: string; clinicId: string };

/** The same account, as the open gates name it. */
type Opener = Actor;

/**
 * The clinic's owner, as the audit view's gate takes it. `role` is the
 * literal "owner", so a route has to refuse every other role before it can
 * call the gate (#113 D2). The gate doesn't check the role again (D18).
 */
type Viewer = { staffId: string; clinicId: string; role: "owner" };

/**
 * Inserts one row of the audit record on the caller's own transaction and
 * says whether it was written. This is the only statement that writes the
 * table.
 *
 * A failed insert leaves the Postgres transaction aborted: the caller returns
 * at once and runs nothing more on `db` (any statement would throw 25P02 and
 * turn the refusal into a 500). `transaction()` then sends COMMIT, which
 * Postgres answers with ROLLBACK, so nothing of this request is kept: no row,
 * and no change made earlier in the same transaction. Every failure is
 * treated alike, whatever its SQLSTATE. The log line carries the code and
 * nothing else: a pg error's detail can hold the row.
 */
async function recordEvent(
  db: Queryable,
  actor: Actor,
  patientId: string,
  kind: AuditKind,
  sessionId: string | null,
): Promise<boolean> {
  try {
    await db.query(
      "INSERT INTO audit_events(clinic_id, staff_id, patient_id, kind, session_id, at) VALUES ($1, $2, $3, $4, $5, clock_timestamp())",
      [actor.clinicId, actor.staffId, patientId, kind, sessionId],
    );
    return true;
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    console.error(`[access] audit_events insert failed: ${typeof code === "string" ? code : "unknown"}`);
    return false;
  }
}

/**
 * Opens one patient for `opener`: reads the row and records the open in one
 * transaction. An unknown id, or another clinic's, is `not_found` and records
 * nothing. The read comes first, so it stays `not_found` when no row can be
 * written.
 */
export async function openPatient(
  opener: Opener,
  patientId: string,
): Promise<{ status: "opened"; patient: Patient } | { status: "not_found" } | { status: "unrecorded" }> {
  return inClinic(opener.clinicId, async (db) => {
    const patient = await patientOn(db, opener.clinicId, patientId);
    if (!patient) return { status: "not_found" };
    if (!(await recordEvent(db, opener,patient.id, "patient_opened", null))) return { status: "unrecorded" };
    return { status: "opened", patient };
  });
}

/**
 * Opens one session for `opener`: reads the session and its patient and
 * records the open in one transaction. The row's patient and session ids both
 * come from the session row read here; no constraint binds a session to its
 * patient in the record (#111 D7).
 */
export async function openSession(
  opener: Opener,
  sessionId: string,
): Promise<
  { status: "opened"; session: ClinicalSession; patient: Patient } | { status: "not_found" } | { status: "unrecorded" }
> {
  return inClinic(opener.clinicId, async (db) => {
    const [r] = (await db.query("SELECT * FROM sessions WHERE id=$1 AND clinic_id=$2", [sessionId, opener.clinicId]))
      .rows;
    if (!r) return { status: "not_found" };
    const session = toSession(r);
    const patient = await patientOn(db, opener.clinicId, session.patientId);
    // Unreachable while sessions' foreign key to patients holds.
    if (!patient) throw new Error("A session's patient is missing from its clinic.");
    if (!(await recordEvent(db, opener,session.patientId, "session_opened", session.id))) {
      return { status: "unrecorded" };
    }
    return { status: "opened", session, patient };
  });
}

/**
 * Lists sessions for `opener` as `listSessions` does (the same two queries,
 * the same choice between them: an empty `patientId` is the whole list) and
 * records one patient open for each distinct patient listed, in ascending
 * patient-id order, all in one transaction: every row is kept or none is. An
 * empty list records nothing. The first failed insert ends the loop.
 */
export async function openSessionList(
  opener: Opener,
  patientId?: string,
): Promise<{ status: "opened"; sessions: ClinicalSession[] } | { status: "unrecorded" }> {
  return inClinic(opener.clinicId, async (db) => {
    const list = patientId
      ? await db.query(
          `SELECT * FROM sessions WHERE clinic_id=$1 AND "patientId"=$2 ORDER BY "createdAt" COLLATE "C" DESC`,
          [opener.clinicId, patientId],
        )
      : await db.query(`SELECT * FROM sessions WHERE clinic_id=$1 ORDER BY "createdAt" COLLATE "C" DESC`, [
          opener.clinicId,
        ]);
    const sessions = list.rows.map(toSession);
    // Plain string comparison, not the locale's: the order is the same on every host.
    const patientIds = [...new Set(sessions.map((s) => s.patientId))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const id of patientIds) {
      if (!(await recordEvent(db, opener,id, "patient_opened", null))) return { status: "unrecorded" };
    }
    return { status: "opened", sessions };
  });
}

/**
 * Opens one patient's audit record for its clinic's owner (#113): reads the
 * patient, records the view as an `audit_opened` row, then reads every row of
 * the patient's record in the viewer's clinic, newest first, all in one
 * transaction. The answer therefore holds the row just written, first. An
 * unknown id, or another clinic's, is `not_found` and records nothing; the
 * read comes first, so it stays `not_found` when no row can be written. A
 * failed read of the entries, COMMIT or connection is not caught: a 500, and
 * the view's row rolls back with it. This is the only reader of the record.
 */
export async function openPatientAudit(
  viewer: Viewer,
  patientId: string,
): Promise<
  | { status: "viewed"; patient: { id: string; name: string }; entries: AuditEntry[] }
  | { status: "not_found" }
  | { status: "unrecorded" }
> {
  return inClinic(viewer.clinicId, async (db) => {
    const patient = await patientOn(db, viewer.clinicId, patientId);
    if (!patient) return { status: "not_found" };
    if (!(await recordEvent(db, viewer, patient.id, "audit_opened", null))) return { status: "unrecorded" };
    const entries = (
      await db.query<AuditEntry>(
        `SELECT to_char(e.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,
                e.kind, e.staff_id AS "staffId", s.name AS "staffName",
                e.session_id AS "sessionId", x.date AS "sessionDate"
         FROM audit_events e
         LEFT JOIN staff s ON s.id = e.staff_id
         LEFT JOIN sessions x ON x.id = e.session_id AND x.clinic_id = e.clinic_id
         WHERE e.clinic_id = $1 AND e.patient_id = $2
         ORDER BY e.at DESC, e.id DESC`,
        [viewer.clinicId, patient.id],
      )
    ).rows;
    return { status: "viewed", patient: { id: patient.id, name: patient.name }, entries };
  });
}

/** Shown in the file's `about`: what the file holds and doesn't (#132 D3). */
const EXPORT_ABOUT =
  "ملف بيانات العيادة كما حفظته مدى: الفريق ومنه الحسابات الموقوفة، والمرضى، والجلسات وملاحظاتها، ونصوص التسجيلات، والفواتير، والمواعيد، وسجلات التمارين والألم التي أدخلها المرضى، والمخزون. لا يضم الملف التسجيلات الصوتية. الحقل suggestedDx اقتراحات النموذج للتشخيص، والتشخيص الذي اعتمده المعالج في الحقل dx.";

/**
 * Everything the clinic holds, for its owner (#132): one transaction acting
 * for the clinic at REPEATABLE READ, so the file is one snapshot. All reads
 * come first, then one `clinic_exported` row per patient in ascending
 * patient-id order. The first failed insert returns `unrecorded` with nothing
 * more run on the client: the data is not handed out and no row is kept. A
 * clinic with no patients writes no row. The handout token, audio, the audit
 * record and the sign-in and subscription tables are not read.
 */
export async function exportClinic(
  viewer: Viewer,
): Promise<{ status: "exported"; data: ClinicExport } | { status: "unrecorded" }> {
  const exportedAt = nowIso();
  const id = viewer.clinicId;
  return inClinic(
    id,
    async (db) => {
      const [clinic] = (await db.query<{ id: string; name: string }>("SELECT id, name FROM clinics WHERE id=$1", [id]))
        .rows;
      if (!clinic) throw new Error(`No clinic "${id}" in clinics.`);
      const staff = (
        await db.query(`${STAFF_SELECT} ORDER BY m."createdAt" COLLATE "C", s.id COLLATE "C"`, [id])
      ).rows.map(toStaffMember);
      const patients = (
        await db.query(`SELECT * FROM patients WHERE clinic_id=$1 ORDER BY id COLLATE "C"`, [id])
      ).rows.map(toPatient);
      const sessions = (
        await db.query(`SELECT * FROM sessions WHERE clinic_id=$1 ORDER BY id COLLATE "C"`, [id])
      ).rows.map((r): ExportSession => {
        const exported = { ...toSession(r), staffId: (r.staff_id as string | null) ?? null };
        delete (exported as Partial<ClinicalSession>).handoutToken;
        return exported;
      });
      const recordings = (
        await db.query<ExportRecording>(
          `SELECT ${RECORDING_COLUMNS} FROM recordings WHERE clinic_id=$1 ORDER BY id COLLATE "C"`,
          [id],
        )
      ).rows;
      const segments = (
        await db.query<ExportSegment>(
          `SELECT "recordingId", seq, status, text, "createdAt", "updatedAt" FROM segments WHERE clinic_id=$1
           ORDER BY "recordingId" COLLATE "C", seq`,
          [id],
        )
      ).rows;
      const invoices = (
        await db.query(`SELECT * FROM invoices WHERE clinic_id=$1 ORDER BY id COLLATE "C"`, [id])
      ).rows.map(toInvoice);
      const appointments = (
        await db.query<Appointment>(
          `SELECT ${APPOINTMENT_COLUMNS} FROM appointments WHERE clinic_id=$1 ORDER BY id COLLATE "C"`,
          [id],
        )
      ).rows;
      const adherence = (
        await db.query<Omit<ExportAdherence, "done"> & { done: number }>(
          `SELECT "sessionId", day, "exIdx", done, "updatedAt" FROM adherence WHERE clinic_id=$1
           ORDER BY "sessionId" COLLATE "C", day COLLATE "C", "exIdx"`,
          [id],
        )
      ).rows.map((r): ExportAdherence => ({ ...r, done: !!r.done }));
      const painLogs = (
        await db.query<ExportPainLog>(
          `SELECT "sessionId", day, pain, "updatedAt" FROM pain_logs WHERE clinic_id=$1
           ORDER BY "sessionId" COLLATE "C", day COLLATE "C"`,
          [id],
        )
      ).rows;
      const inventory = (
        await db.query<InventoryItem>(
          `SELECT id, name, qty, min, unit FROM inventory WHERE clinic_id=$1 ORDER BY id COLLATE "C"`,
          [id],
        )
      ).rows;
      for (const p of patients) {
        if (!(await recordEvent(db, viewer, p.id, "clinic_exported", null))) return { status: "unrecorded" };
      }
      const data: ClinicExport = {
        format: "mada-clinic-export",
        version: 1,
        about: EXPORT_ABOUT,
        exportedAt,
        clinic: { id: clinic.id, name: clinic.name },
        exportedBy: viewer.staffId,
        staff,
        patients,
        sessions,
        recordings,
        segments,
        invoices,
        appointments,
        adherence,
        painLogs,
        inventory,
      };
      return { status: "exported", data };
    },
    "repeatable read",
  );
}

/* ─── Login codes (#45) ───────────────────────────────────────────────── */
// login_code_issue and login_code_check (0005) are SECURITY DEFINER: the app
// role has no access to their tables. Each is called as one statement on the
// pool, never inside transaction() or inClinic(): in autocommit the
// statement is its own READ COMMITTED transaction, so each count in the
// functions takes its snapshot after their advisory locks. Under REPEATABLE
// READ the snapshot would come first, and calls sent together would get
// past the caps (45a review, note 1). No clinic context: a code is asked for
// before a clinic is known. Error messages here hold no argument.

export async function loginCodeIssue(
  identifier: string,
  ip: string,
  codeHash: string,
): Promise<"issued" | "none" | "limited"> {
  await ready();
  const [r] = (
    await pool().query<{ result: string }>("SELECT public.login_code_issue($1, $2, $3) AS result", [
      identifier,
      ip,
      codeHash,
    ])
  ).rows;
  if (r?.result === "issued" || r?.result === "none" || r?.result === "limited") return r.result;
  throw new Error("login_code_issue returned an unexpected result");
}

export async function loginCodeCheck(
  identifier: string,
  ip: string,
  codeHash: string,
): Promise<
  | { outcome: "ok"; staffId: string; clinicId: string; role: "owner" | "therapist" }
  | { outcome: "invalid" }
  | { outcome: "blocked" }
> {
  await ready();
  const [r] = (
    await pool().query<{ outcome: string; staff_id: string | null; clinic_id: string | null; role: string | null }>(
      "SELECT outcome, staff_id, clinic_id, role FROM public.login_code_check($1, $2, $3)",
      [identifier, ip, codeHash],
    )
  ).rows;
  if (r?.outcome === "invalid" || r?.outcome === "blocked") return { outcome: r.outcome };
  if (r?.outcome === "ok" && r.staff_id && r.clinic_id && (r.role === "owner" || r.role === "therapist")) {
    return { outcome: "ok", staffId: r.staff_id, clinicId: r.clinic_id, role: r.role };
  }
  throw new Error("login_code_check returned an unexpected result");
}

/* ─── Clinic sign-up (#271) ───────────────────────────────────────────── */
// signup_code_issue and signup_complete (0036) are SECURITY DEFINER too, and
// are called like the login-code functions above: one autocommit statement on
// the pool, for the same reason. A database error is rethrown with its
// SQLSTATE only: a pg error's detail can hold the email.

async function signupCall(name: "signup_code_issue" | "signup_complete", sql: string, values: string[]): Promise<unknown> {
  await ready();
  try {
    const [r] = (await pool().query<{ outcome: unknown }>(sql, values)).rows;
    return r?.outcome;
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    throw new Error(`${name} failed: ${typeof code === "string" ? code : "unknown"}`);
  }
}

export async function signupCodeIssue(email: string, ip: string, codeHash: string): Promise<"issued" | "limited"> {
  const outcome = await signupCall("signup_code_issue", "SELECT public.signup_code_issue($1, $2, $3) AS outcome", [
    email,
    ip,
    codeHash,
  ]);
  if (outcome === "issued" || outcome === "limited") return outcome;
  throw new Error("signup_code_issue returned an unexpected result");
}

/** Checks the code and creates the clinic and its owner, or nothing. The ids are the founder's shape. */
export async function signupComplete(input: {
  email: string;
  ip: string;
  codeHash: string;
  clinicName: string;
  ownerName: string;
  termsVersion: string;
}): Promise<{ outcome: "created"; staffId: string } | { outcome: "invalid" | "blocked" }> {
  const clinicId = uid("c");
  const staffId = uid("u");
  const outcome = await signupCall(
    "signup_complete",
    "SELECT public.signup_complete($1, $2, $3, $4, $5, $6, $7, $8) AS outcome",
    [input.email, input.ip, input.codeHash, clinicId, input.clinicName, staffId, input.ownerName, input.termsVersion],
  );
  if (outcome === "created") return { outcome, staffId };
  if (outcome === "invalid" || outcome === "blocked") return { outcome };
  throw new Error("signup_complete returned an unexpected result");
}

/* ─── Sign-in sessions (#46) ──────────────────────────────────────────── */
// auth_session_create, auth_session_lookup and auth_session_revoke (0006)
// are SECURITY DEFINER: the app role has no access to auth_sessions. Each is
// one autocommit statement on the pool, never inside transaction() or
// inClinic(), with no clinic context: the session says which clinic it is.
// Only token hashes reach here, never a token. Error messages hold no
// argument.

export async function authSessionCreate(tokenHash: string, staffId: string): Promise<void> {
  await ready();
  await pool().query("SELECT public.auth_session_create($1, $2)", [tokenHash, staffId]);
}

export async function authSessionLookup(
  tokenHash: string,
): Promise<{ staffId: string; clinicId: string; role: "owner" | "therapist" } | null> {
  await ready();
  const { rows } = await pool().query<{ staff_id: string | null; clinic_id: string | null; role: string | null }>(
    "SELECT staff_id, clinic_id, role FROM public.auth_session_lookup($1)",
    [tokenHash],
  );
  if (rows.length > 1) throw new Error("auth_session_lookup returned an unexpected result");
  const [r] = rows;
  if (!r) return null;
  if (r.staff_id && r.clinic_id && (r.role === "owner" || r.role === "therapist")) {
    return { staffId: r.staff_id, clinicId: r.clinic_id, role: r.role };
  }
  throw new Error("auth_session_lookup returned an unexpected result");
}

export async function authSessionRevoke(tokenHash: string): Promise<boolean> {
  await ready();
  const [r] = (
    await pool().query<{ revoked: unknown }>("SELECT public.auth_session_revoke($1) AS revoked", [tokenHash])
  ).rows;
  if (typeof r?.revoked === "boolean") return r.revoked;
  throw new Error("auth_session_revoke returned an unexpected result");
}

/* ─── Staff (#49) ─────────────────────────────────────────────────────── */
// The owner's staff screen. The list is read under the clinic's row-level
// security. The three writes are staff_add and staff_deactivate (0008) and
// staff_reactivate (0010, which also replaces staff_add). They are SECURITY
// DEFINER and check inside the database that the actor is an active owner of
// the clinic: the app role has no write grant on staff, memberships,
// auth_sessions, login_codes or staff_events. Each is one autocommit
// statement on the pool, like the sign-in functions. Each successful call
// also writes one staff_events row with that actor (0011, #70); the list
// reads those rows, under the same row-level security, as addedBy and
// deactivatedBy. No error message here holds a name, a phone or an email.
//
// Seats (#109): a seat is an active membership of the clinic (deactivated_at
// IS NULL), owners included, counted from memberships and never from staff.
// The limit is a column on clinics that only the owner role can write (0012).
// staff_add and staff_reactivate enforce it (0013, #110): each locks the
// clinic's clinics row, then counts with this predicate, and answers
// 'seat_limit_reached' when used >= limit, with nothing written. Each must
// stay one autocommit statement on the pool, never inside transaction() or
// inClinic(), for the reason the login-code comment above gives: under READ
// COMMITTED the count's snapshot is taken after the lock, and under
// REPEATABLE READ two calls sent together would both get the last seat.

/** The columns of one listed account; `$1` is the clinic. */
const STAFF_SELECT = `SELECT s.id, s.name, s.phone, s.email, m.role, m."createdAt",
  to_char(m.deactivated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "deactivatedAt",
  (SELECT e.actor_id FROM staff_events e
    WHERE e.staff_id = m.staff_id AND e.clinic_id = m.clinic_id AND e.kind = 'added'
    ORDER BY e.id LIMIT 1) AS "addedBy",
  (SELECT e.actor_id FROM staff_events e
    WHERE e.staff_id = m.staff_id AND e.clinic_id = m.clinic_id AND e.kind = 'deactivated'
      AND e.at = m.deactivated_at
    ORDER BY e.id DESC LIMIT 1) AS "deactivatedBy"
  FROM memberships m JOIN staff s ON s.id = m.staff_id
  WHERE m.clinic_id = $1`;

function toStaffMember(r: Row): StaffMember {
  if (r.role !== "owner" && r.role !== "therapist") throw new Error("memberships holds an unexpected role");
  const deactivatedAt = (r.deactivatedAt as string | null) ?? null;
  return {
    id: r.id as string,
    name: r.name as string,
    phone: (r.phone as string | null) ?? null,
    email: (r.email as string | null) ?? null,
    role: r.role,
    active: deactivatedAt === null,
    createdAt: r.createdAt as string,
    deactivatedAt,
    addedBy: (r.addedBy as string | null) ?? null,
    deactivatedBy: (r.deactivatedBy as string | null) ?? null,
  };
}

/** The clinic's accounts, owners included, oldest first (then by id, byte order). */
export async function listStaff(clinicId: string): Promise<StaffMember[]> {
  return (
    await rows(clinicId, `${STAFF_SELECT} ORDER BY m."createdAt" COLLATE "C", s.id COLLATE "C"`, [clinicId])
  ).map(toStaffMember);
}

/**
 * The clinic's seats used and its limit (#109), read under the clinic's
 * row-level security, so only its own memberships are counted.
 */
export async function clinicSeats(clinicId: string): Promise<SeatUsage> {
  const [r] = await rows(
    clinicId,
    `SELECT c.seat_limit AS "limit",
  (SELECT count(*)::int FROM memberships m
    WHERE m.clinic_id = c.id AND m.deactivated_at IS NULL) AS used
FROM clinics c WHERE c.id = $1`,
    [clinicId],
  );
  if (!r) throw new Error(`No clinic "${clinicId}" in clinics.`);
  const { used, limit } = r;
  if (!Number.isInteger(used) || !Number.isInteger(limit)) throw new Error("clinics or memberships gave a non-integer seat count");
  return { used: used as number, limit: limit as number };
}

const ISO = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;

/**
 * What the owner's subscription page shows (#137): the subscription with its
 * plan, the seats in use and the invoices, newest first. One READ COMMITTED
 * transaction that writes nothing; every query filters on the clinic as well
 * as through row-level security. `void_reason` is never selected.
 */
export async function ownerBilling(clinicId: string): Promise<BillingView> {
  return inClinic(clinicId, async (db) => {
    const sub = (
      await db.query(
        `SELECT s.status, p.name_ar AS plan_name,
  COALESCE(s.price_per_seat_override_halalas, p.price_per_seat_halalas) AS unit_price,
  s.seats, to_char(s.current_period_end AT TIME ZONE 'UTC', ${ISO}) AS period_end
FROM subscriptions s
LEFT JOIN plans p ON p.code = s.plan_code AND p.version = s.plan_version
WHERE s.clinic_id = $1`,
        [clinicId],
      )
    ).rows[0];
    if (!sub) throw new Error(`No subscription for clinic "${clinicId}".`);
    const used = (
      await db.query("SELECT count(*)::int AS n FROM memberships WHERE clinic_id = $1 AND deactivated_at IS NULL", [clinicId])
    ).rows[0].n as number;
    const invoices = (
      await db.query(
        `SELECT number, to_char(issued_at AT TIME ZONE 'UTC', ${ISO}) AS issued_at,
  to_char(period_start AT TIME ZONE 'UTC', ${ISO}) AS period_start,
  to_char(period_end AT TIME ZONE 'UTC', ${ISO}) AS period_end, total_halalas, status
FROM subscription_invoices WHERE clinic_id = $1 ORDER BY number DESC`,
        [clinicId],
      )
    ).rows;
    const card = (
      await db.query(
        "SELECT brand, last4, exp_month, exp_year FROM subscription_cards WHERE clinic_id = $1",
        [clinicId],
      )
    ).rows[0];
    const rep = (await db.query("SELECT public.report_allowance_state($1) AS r", [clinicId])).rows[0]?.r as
      | Record<string, unknown>
      | undefined;
    if (!rep || typeof rep.limited !== "boolean") throw new Error("report_allowance_state returned an unexpected result");
    let reports: { used: number; allowed: number } | null = null;
    if (rep.limited) {
      if (typeof rep.used !== "number" || typeof rep.allowed !== "number") {
        throw new Error("report_allowance_state returned an unexpected result");
      }
      reports = { used: rep.used, allowed: rep.allowed };
    }
    return {
      status: sub.status as SubscriptionStatus,
      planName: (sub.plan_name as string | null) ?? null,
      unitPriceHalalas: sub.unit_price === null ? null : Number(sub.unit_price),
      seats: Number(sub.seats),
      seatsUsed: used,
      periodEnd: (sub.period_end as string | null) ?? null,
      invoices: invoices.map((r) => ({
        number: Number(r.number),
        issuedAt: r.issued_at as string,
        periodStart: r.period_start as string,
        periodEnd: r.period_end as string,
        totalHalalas: Number(r.total_halalas),
        status: r.status as InvoiceStatus,
      })),
      card: card
        ? {
            brand: card.brand as string,
            last4: card.last4 as string,
            expMonth: Number(card.exp_month),
            expYear: Number(card.exp_year),
          }
        : null,
      reports,
    };
  });
}

/** The active, public plans an owner can start (#138), cheapest range first. */
export async function checkoutPlans(): Promise<CheckoutPlan[]> {
  const found = await clinicsRows(
    "SELECT code, name_ar, price_per_seat_halalas, min_seats, max_seats FROM plans WHERE active AND public ORDER BY min_seats, code",
  );
  return found.map((r) => ({
    code: r.code as string,
    nameAr: r.name_ar as string,
    pricePerSeatHalalas: Number(r.price_per_seat_halalas),
    minSeats: Number(r.min_seats),
    maxSeats: Number(r.max_seats),
  }));
}

/**
 * One of the clinic's subscription invoices with its lines, for the owner's
 * download (#137), or null when the clinic has no such number. The clinic
 * filter is explicit on both queries as well as through row-level security,
 * so another clinic's number reads as absent. `void_reason` is never selected.
 */
export async function ownerInvoice(clinicId: string, number: number): Promise<InvoiceDoc | null> {
  return inClinic(clinicId, async (db) => {
    const inv = (
      await db.query(
        `SELECT i.number, c.name AS clinic_name,
  to_char(i.issued_at AT TIME ZONE 'UTC', ${ISO}) AS issued_at,
  to_char(i.period_start AT TIME ZONE 'UTC', ${ISO}) AS period_start,
  to_char(i.period_end AT TIME ZONE 'UTC', ${ISO}) AS period_end,
  i.subtotal_halalas, i.vat_rate_basis_points, i.vat_halalas, i.total_halalas, i.status,
  to_char(i.paid_at AT TIME ZONE 'UTC', ${ISO}) AS paid_at
FROM subscription_invoices i JOIN clinics c ON c.id = i.clinic_id
WHERE i.number = $1 AND i.clinic_id = $2`,
        [number, clinicId],
      )
    ).rows[0];
    if (!inv) return null;
    const lines = (
      await db.query(
        `SELECT line_no, description, quantity, unit_price_halalas, amount_halalas
FROM subscription_invoice_lines WHERE invoice_number = $1 AND clinic_id = $2 ORDER BY line_no`,
        [number, clinicId],
      )
    ).rows;
    return {
      number: Number(inv.number),
      clinicName: inv.clinic_name as string,
      issuedAt: inv.issued_at as string,
      periodStart: inv.period_start as string,
      periodEnd: inv.period_end as string,
      lines: lines.map((l) => ({
        lineNo: Number(l.line_no),
        description: l.description as string,
        quantity: Number(l.quantity),
        unitPriceHalalas: Number(l.unit_price_halalas),
        amountHalalas: Number(l.amount_halalas),
      })),
      subtotalHalalas: Number(inv.subtotal_halalas),
      vatRateBasisPoints: Number(inv.vat_rate_basis_points),
      vatHalalas: Number(inv.vat_halalas),
      totalHalalas: Number(inv.total_halalas),
      status: inv.status as InvoiceStatus,
      paidAt: (inv.paid_at as string | null) ?? null,
    };
  });
}

/**
 * A new therapist account in `clinicId`, added by `actorId`. 'forbidden'
 * unless the actor is an active owner of that clinic; when the phone or email
 * belongs to an account, 'taken_deactivated' if every account holding it is
 * a deactivated therapist of this clinic (#69), otherwise 'taken'. Before
 * either of those, 'seat_limit_reached' when the clinic has no free seat
 * (#110). A database error is rethrown with its SQLSTATE only: a pg error's
 * detail can hold the whole row.
 */
export async function addTherapist(
  clinicId: string,
  actorId: string,
  input: { name: string; phone: string | null; email: string | null },
): Promise<
  { status: "added"; staff: StaffMember } | { status: "forbidden" | "seat_limit_reached" | "taken" | "taken_deactivated" }
> {
  const id = uid("u");
  await ready();
  let result: unknown;
  try {
    const [r] = (
      await pool().query<{ result: unknown }>("SELECT public.staff_add($1, $2, $3, $4, $5, $6) AS result", [
        clinicId,
        actorId,
        id,
        input.name,
        input.phone,
        input.email,
      ])
    ).rows;
    result = r?.result;
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    throw new Error(`staff_add failed: ${typeof code === "string" ? code : "unknown"}`);
  }
  if (result === "forbidden" || result === "seat_limit_reached" || result === "taken" || result === "taken_deactivated") {
    return { status: result };
  }
  if (result !== "added") throw new Error("staff_add returned an unexpected result");
  const [r] = await rows(clinicId, `${STAFF_SELECT} AND m.staff_id = $2`, [clinicId, id]);
  if (!r) throw new Error("staff_add's account is missing after it was added");
  return { status: "added", staff: toStaffMember(r) };
}

/**
 * Deactivates a therapist of `clinicId`, as `actorId`, and revokes every
 * session the account has. 'already' changes nothing.
 */
export async function deactivateStaff(
  clinicId: string,
  actorId: string,
  staffId: string,
): Promise<"deactivated" | "already" | "forbidden" | "not_found" | "not_therapist"> {
  await ready();
  const [r] = (
    await pool().query<{ result: unknown }>("SELECT public.staff_deactivate($1, $2, $3) AS result", [
      clinicId,
      actorId,
      staffId,
    ])
  ).rows;
  const result = r?.result;
  if (
    result === "deactivated" ||
    result === "already" ||
    result === "forbidden" ||
    result === "not_found" ||
    result === "not_therapist"
  ) {
    return result;
  }
  throw new Error("staff_deactivate returned an unexpected result");
}

/**
 * Reactivates a deactivated therapist of `clinicId`, as `actorId` (#69): the
 * same account, with every session it still has revoked and its unused login
 * codes retired first. 'already' (an active account) changes nothing, and
 * neither does 'seat_limit_reached', when the clinic has no free seat (#110).
 */
export async function reactivateStaff(
  clinicId: string,
  actorId: string,
  staffId: string,
): Promise<"reactivated" | "already" | "forbidden" | "not_found" | "not_therapist" | "seat_limit_reached"> {
  await ready();
  const [r] = (
    await pool().query<{ result: unknown }>("SELECT public.staff_reactivate($1, $2, $3) AS result", [
      clinicId,
      actorId,
      staffId,
    ])
  ).rows;
  const result = r?.result;
  if (
    result === "reactivated" ||
    result === "already" ||
    result === "forbidden" ||
    result === "not_found" ||
    result === "not_therapist" ||
    result === "seat_limit_reached"
  ) {
    return result;
  }
  throw new Error("staff_reactivate returned an unexpected result");
}

/* ─── Clinic profile (#267) ───────────────────────────────────────────── */
// The owner's settings screen. The name is clinics.name; the phone and the
// address are in clinic_profiles (0034), under row-level security. The one
// write is clinic_profile_save, SECURITY DEFINER, which checks inside the
// database that the actor is an active owner of the clinic: the app role has
// no write grant on either table.

/** The clinic's name, phone and address; phone and address null until first saved. */
export async function clinicProfile(clinicId: string): Promise<ClinicProfile> {
  const [r] = await rows<{ name: string; phone: string | null; address: string | null }>(
    clinicId,
    `SELECT c.name, p.phone, p.address
FROM clinics c LEFT JOIN clinic_profiles p ON p.clinic_id = c.id
WHERE c.id = $1`,
    [clinicId],
  );
  if (!r) throw new Error(`No clinic "${clinicId}" in clinics.`);
  return { name: r.name, phone: r.phone, address: r.address };
}

/**
 * Saves the clinic's profile as `actorId`. The values are already normalised.
 * 'forbidden' unless the actor is an active owner of the clinic; 'unchanged'
 * writes nothing. A database error is rethrown with its SQLSTATE only.
 */
export async function saveClinicProfile(
  clinicId: string,
  actorId: string,
  input: { name: string; phone: string; address: string },
): Promise<"saved" | "unchanged" | "forbidden"> {
  return inClinic(clinicId, async (db) => {
    const result = await callCheckoutFn(db, "clinic_profile_save", [
      clinicId,
      actorId,
      input.name,
      input.phone,
      input.address,
    ]);
    if (result === "saved" || result === "unchanged" || result === "forbidden") return result;
    throw new Error("clinic_profile_save returned an unexpected result");
  });
}

/* ─── Clinic logo (#268) ──────────────────────────────────────────────── */
// One row per clinic in clinic_logos (0035), under row-level security. The one
// write is clinic_logo_set, SECURITY DEFINER, which checks inside the database
// that the actor is an active owner: the app role may only read the table.

/** The stored logo's SHA-256 in hex, or null without a logo. */
export async function clinicLogoVersion(clinicId: string): Promise<string | null> {
  const [r] = await rows<{ version: string }>(
    clinicId,
    "SELECT encode(sha256(image),'hex') AS version FROM clinic_logos WHERE clinic_id = $1",
    [clinicId],
  );
  return r?.version ?? null;
}

/** The stored logo, or null without one. */
export async function clinicLogo(clinicId: string): Promise<{ contentType: string; image: Buffer } | null> {
  const [r] = await rows<{ contentType: string; image: Buffer }>(
    clinicId,
    'SELECT content_type AS "contentType", image FROM clinic_logos WHERE clinic_id = $1',
    [clinicId],
  );
  return r ?? null;
}

/**
 * Saves the logo as `actorId`, or removes it when `logo` is null. 'forbidden'
 * unless the actor is an active owner of the clinic; otherwise the new SHA-256,
 * null after a removal. A database error is rethrown with its SQLSTATE only.
 */
export async function setClinicLogo(
  clinicId: string,
  actorId: string,
  logo: { contentType: string; image: Uint8Array } | null,
): Promise<string | null> {
  return inClinic(clinicId, async (db) => {
    const result = await callCheckoutFn(db, "clinic_logo_set", [
      clinicId,
      actorId,
      logo?.contentType ?? null,
      logo ? Buffer.from(logo.image) : null,
    ]);
    if (result === "forbidden") return result;
    if (result === "saved" || result === "unchanged") {
      return logo ? createHash("sha256").update(logo.image).digest("hex") : null;
    }
    throw new Error("clinic_logo_set returned an unexpected result");
  });
}

/* ─── Checkout (#138) ─────────────────────────────────────────────────── */
// checkout_begin, checkout_record, checkout_paid and checkout_declined (0023)
// are SECURITY DEFINER and write the invoice, attempt, subscription and card
// together. The app role reaches them only through these three exports. A
// database error is rethrown with its SQLSTATE and nothing else: a pg error's
// detail can hold a card token.

/** Runs `SELECT public.<fn>(...)`, rethrowing a database error as `<fn> failed: <SQLSTATE>`. */
async function callCheckoutFn(db: Pick<ClientBase, "query">, fn: string, args: unknown[]): Promise<unknown> {
  const marks = args.map((_, i) => `$${i + 1}`).join(", ");
  try {
    return ((await db.query<{ result: unknown }>(`SELECT public.${fn}(${marks}) AS result`, args)).rows[0] ?? {}).result;
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    throw new Error(`${fn} failed: ${typeof code === "string" ? code : "unknown"}`);
  }
}

export type ReportReserve = { answer: "unlimited" } | { answer: "reserved"; id: number } | { answer: "used_up" };

/**
 * Takes one report slot for the clinic (#144): READ COMMITTED, the lock lives
 * inside report_reserve. An unexpected answer throws.
 */
export async function reserveReport(clinicId: string, kind: "session_report"): Promise<ReportReserve> {
  return inClinic(clinicId, async (db) => {
    const raw = await callCheckoutFn(db, "report_reserve", [clinicId, kind]);
    const v = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
    if (v.answer === "unlimited") return { answer: "unlimited" };
    if (v.answer === "used_up") return { answer: "used_up" };
    if (v.answer === "reserved" && typeof v.id === "number" && Number.isSafeInteger(v.id) && v.id > 0) {
      return { answer: "reserved", id: v.id };
    }
    throw new Error("report_reserve returned an unexpected result");
  });
}

/** Counts or releases a reserved report slot (#144). An unexpected answer throws. */
export async function settleReport(
  clinicId: string,
  id: number,
  outcome: "counted" | "released",
): Promise<"settled" | "already" | "unknown"> {
  return inClinic(clinicId, async (db) => {
    const r = await callCheckoutFn(db, "report_settle", [clinicId, id, outcome]);
    if (r === "settled" || r === "already" || r === "unknown") return r;
    throw new Error("report_settle returned an unexpected result");
  });
}

export type CheckoutStart =
  | { status: "redirect"; redirectUrl: string }
  | { status: "forbidden" | "not_allowed" | "invalid_plan" | "changed" }
  | { status: "seats_out_of_range"; min: number; max: number };

/**
 * Starts a hosted payment for the owner's clinic (#138, D3): checkout_begin,
 * then `open` (the provider call) for a `ready` answer, then checkout_record,
 * in one READ COMMITTED transaction. An `open` throw rolls everything back and
 * is rethrown, so no invoice number is used.
 */
export async function startCheckout(
  clinicId: string,
  actorId: string,
  choice: { planCode: string; seats: number },
  open: (payment: { amountHalalas: number; description: string }) => Promise<{ paymentId: string; redirectUrl: string }>,
): Promise<CheckoutStart> {
  return transaction(async (db) => {
    const begun = (await callCheckoutFn(db, "checkout_begin", [clinicId, actorId, choice.planCode, choice.seats])) as
      | Record<string, unknown>
      | undefined;
    const result = begun?.result;
    if (result === "existing") return { status: "redirect", redirectUrl: String(begun?.redirect_url) } as const;
    if (result === "forbidden" || result === "not_allowed" || result === "invalid_plan") return { status: result } as const;
    if (result === "seats_out_of_range") {
      return { status: "seats_out_of_range", min: Number(begun?.min), max: Number(begun?.max) } as const;
    }
    if (result !== "ready") throw new Error("checkout_begin returned an unexpected result");

    const started = await open({ amountHalalas: Number(begun?.amount_halalas), description: String(begun?.description) });
    const recorded = (await callCheckoutFn(db, "checkout_record", [
      clinicId,
      actorId,
      choice.planCode,
      Number(begun?.plan_version),
      choice.seats,
      started.paymentId,
      started.redirectUrl,
    ])) as Record<string, unknown> | undefined;
    const outcome = recorded?.result;
    if (outcome === "recorded") return { status: "redirect", redirectUrl: started.redirectUrl } as const;
    if (outcome === "plan_changed") return { status: "changed" } as const;
    if (outcome === "forbidden" || outcome === "not_allowed" || outcome === "invalid_plan") return { status: outcome } as const;
    if (outcome === "seats_out_of_range") {
      return { status: "seats_out_of_range", min: Number(recorded?.min), max: Number(recorded?.max) } as const;
    }
    throw new Error("checkout_record returned an unexpected result");
  });
}

export type RenewalPaymentStart =
  | { status: "redirect"; redirectUrl: string }
  | { status: "forbidden" | "nothing_due" | "in_progress" | "changed" };

/**
 * Starts a hosted payment of the open renewal invoice (#140): renewal_pay_begin,
 * then `open` (the provider call) for a `ready` answer, then renewal_pay_record,
 * in one READ COMMITTED transaction, as startCheckout does. An `open` throw
 * rolls everything back and is rethrown.
 */
export async function startRenewalPayment(
  clinicId: string,
  actorId: string,
  open: (payment: { amountHalalas: number; description: string }) => Promise<{ paymentId: string; redirectUrl: string }>,
): Promise<RenewalPaymentStart> {
  return transaction(async (db) => {
    const begun = (await callCheckoutFn(db, "renewal_pay_begin", [clinicId, actorId])) as Record<string, unknown> | undefined;
    const result = begun?.result;
    if (result === "existing") return { status: "redirect", redirectUrl: String(begun?.redirect_url) } as const;
    if (result === "forbidden" || result === "nothing_due" || result === "in_progress") return { status: result } as const;
    if (result !== "ready") throw new Error("renewal_pay_begin returned an unexpected result");

    const started = await open({ amountHalalas: Number(begun?.amount_halalas), description: String(begun?.description) });
    const recorded = (await callCheckoutFn(db, "renewal_pay_record", [
      clinicId,
      actorId,
      Number(begun?.invoice_number),
      started.paymentId,
      started.redirectUrl,
    ])) as Record<string, unknown> | undefined;
    const outcome = recorded?.result;
    if (outcome === "recorded") return { status: "redirect", redirectUrl: started.redirectUrl } as const;
    if (outcome === "existing") return { status: "redirect", redirectUrl: String(recorded?.redirect_url) } as const;
    if (outcome === "changed") return { status: "changed" } as const;
    if (outcome === "forbidden" || outcome === "nothing_due" || outcome === "in_progress") return { status: outcome } as const;
    throw new Error("renewal_pay_record returned an unexpected result");
  });
}

export type RenewalPaymentState =
  | { state: "payable"; invoiceNumber: number; amountHalalas: number }
  | { state: "in_progress" }
  | { state: "none" };

/**
 * What the subscription page offers the owner for a past_due or read_only
 * clinic (#140): one renewal_pay_begin call, which writes nothing. It runs in
 * a short transaction whose first statement sets a 2 second lock_timeout
 * (SET LOCAL, via set_config), because renewal_pay_begin locks the
 * subscription row and a pay start holds that row across the provider call. A
 * page load must not queue behind it: on a lock timeout (SQLSTATE 55P03) the
 * page answers `none`, which shows the plain page. Any other error is rethrown.
 */
export async function renewalPaymentState(clinicId: string, actorId: string): Promise<RenewalPaymentState> {
  let r: Record<string, unknown> | undefined;
  try {
    r = await transaction(async (db) => {
      await db.query("SELECT set_config('lock_timeout', '2000', true)");
      return (await callCheckoutFn(db, "renewal_pay_begin", [clinicId, actorId])) as Record<string, unknown> | undefined;
    });
  } catch (e) {
    if (e instanceof Error && e.message === "renewal_pay_begin failed: 55P03") return { state: "none" };
    throw e;
  }
  const result = r?.result;
  if (result === "ready" || result === "existing") {
    return { state: "payable", invoiceNumber: Number(r?.invoice_number), amountHalalas: Number(r?.amount_halalas) };
  }
  if (result === "in_progress") return { state: "in_progress" };
  return { state: "none" };
}

/* ─── Change seats or plan (#141) ─────────────────────────────────────── */
// plan_change_state, plan_change_begin, plan_change_schedule, plan_change_record
// and plan_change_undo (0027, 0028) are SECURITY DEFINER; the app reaches them
// only through these three exports.

/** What the subscription page offers an owner who can change the plan (#141): one autocommit call that writes nothing. */
export async function planChangeState(clinicId: string, actorId: string): Promise<PlanChangeView | null> {
  await ready();
  const r = (await callCheckoutFn(pool(), "plan_change_state", [clinicId, actorId])) as Record<string, unknown> | undefined;
  const result = r?.result;
  if (result === "forbidden" || result === "not_allowed") return null;
  if (result !== "ok") throw new Error("plan_change_state returned an unexpected result");
  const options = (r?.options as Record<string, unknown>[]).map((o) => ({
    code: String(o.code),
    version: Number(o.version),
    nameAr: String(o.name_ar),
    pricePerSeatHalalas: Number(o.price_per_seat_halalas),
    minSeats: Number(o.min_seats),
    maxSeats: Number(o.max_seats),
    current: o.current === true,
  }));
  const s = r?.scheduled as Record<string, unknown> | null | undefined;
  return {
    seats: Number(r?.seats),
    periodEnd: new Date(String(r?.period_end)).toISOString(),
    daysLeft: Number(r?.days_left),
    periodDays: Number(r?.period_days),
    options,
    scheduled:
      s === null || s === undefined
        ? null
        : {
            planCode: String(s.plan_code),
            planVersion: Number(s.plan_version),
            nameAr: String(s.name_ar),
            seats: Number(s.seats),
            unitPriceHalalas: Number(s.price_per_seat_halalas),
          },
  };
}

export type PlanChangeStart =
  | { status: "redirect"; redirectUrl: string }
  | { status: "scheduled" }
  | { status: "forbidden" | "not_allowed" | "invalid_plan" | "no_change" | "changed" }
  | { status: "seats_out_of_range"; min: number; max: number };

/**
 * Starts a plan or seat change for the owner's clinic (#141): plan_change_begin,
 * then plan_change_schedule for a `schedule` answer, or `open` (the provider
 * call) and plan_change_record for a `ready` one, in one READ COMMITTED
 * transaction, as startCheckout does. An `open` throw rolls everything back
 * and is rethrown.
 */
export async function startPlanChange(
  clinicId: string,
  actorId: string,
  choice: { planCode: string; seats: number },
  open: (payment: { amountHalalas: number; description: string }) => Promise<{ paymentId: string; redirectUrl: string }>,
): Promise<PlanChangeStart> {
  return transaction(async (db): Promise<PlanChangeStart> => {
    const begun = (await callCheckoutFn(db, "plan_change_begin", [clinicId, actorId, choice.planCode, choice.seats])) as
      | Record<string, unknown>
      | undefined;
    const result = begun?.result;
    if (result === "existing") return { status: "redirect", redirectUrl: String(begun?.redirect_url) };
    if (result === "forbidden" || result === "not_allowed" || result === "invalid_plan" || result === "no_change") {
      return { status: result };
    }
    if (result === "seats_out_of_range") {
      return { status: "seats_out_of_range", min: Number(begun?.min), max: Number(begun?.max) };
    }
    if (result === "schedule") {
      const scheduled = (await callCheckoutFn(db, "plan_change_schedule", [
        clinicId,
        actorId,
        choice.planCode,
        choice.seats,
      ])) as Record<string, unknown> | undefined;
      const outcome = scheduled?.result;
      if (outcome === "scheduled") return { status: "scheduled" };
      if (outcome === "forbidden" || outcome === "not_allowed" || outcome === "invalid_plan" || outcome === "no_change") {
        return { status: outcome };
      }
      if (outcome === "seats_out_of_range") {
        return { status: "seats_out_of_range", min: Number(scheduled?.min), max: Number(scheduled?.max) };
      }
      if (outcome === "ready" || outcome === "existing") return { status: "changed" };
      throw new Error("plan_change_schedule returned an unexpected result");
    }
    if (result !== "ready") throw new Error("plan_change_begin returned an unexpected result");

    const started = await open({ amountHalalas: Number(begun?.amount_halalas), description: String(begun?.description) });
    const recorded = (await callCheckoutFn(db, "plan_change_record", [
      clinicId,
      actorId,
      choice.planCode,
      Number(begun?.plan_version),
      choice.seats,
      Number(begun?.amount_halalas),
      started.paymentId,
      started.redirectUrl,
    ])) as Record<string, unknown> | undefined;
    const outcome = recorded?.result;
    if (outcome === "recorded") return { status: "redirect", redirectUrl: started.redirectUrl };
    if (outcome === "changed" || outcome === "schedule" || outcome === "ready" || outcome === "existing") {
      return { status: "changed" };
    }
    if (outcome === "forbidden" || outcome === "not_allowed" || outcome === "invalid_plan" || outcome === "no_change") {
      return { status: outcome };
    }
    if (outcome === "seats_out_of_range") {
      return { status: "seats_out_of_range", min: Number(recorded?.min), max: Number(recorded?.max) };
    }
    throw new Error("plan_change_record returned an unexpected result");
  });
}

/** Cancels the clinic's scheduled change (#141): one autocommit call. */
export async function undoPlanChange(
  clinicId: string,
  actorId: string,
): Promise<"undone" | "nothing_scheduled" | "forbidden" | "not_allowed"> {
  await ready();
  const r = (await callCheckoutFn(pool(), "plan_change_undo", [clinicId, actorId])) as Record<string, unknown> | undefined;
  const result = r?.result;
  if (result === "undone" || result === "nothing_scheduled" || result === "forbidden" || result === "not_allowed") return result;
  throw new Error("plan_change_undo returned an unexpected result");
}

/** What the subscription page offers an owner about cancelling (#142): one autocommit call that writes nothing. */
export async function cancellationState(clinicId: string, actorId: string): Promise<CancelView | null> {
  await ready();
  const r = (await callCheckoutFn(pool(), "cancellation_state", [clinicId, actorId])) as Record<string, unknown> | undefined;
  if (r?.result === "forbidden") return null;
  if (r?.result !== "ok") throw new Error("cancellation_state returned an unexpected result");
  if (r.state === "none") return null;
  if (r.state !== "cancellable" && r.state !== "cancelled") throw new Error("cancellation_state returned an unexpected result");
  return { state: r.state, periodEnd: new Date(String(r.period_end)).toISOString() };
}

/** Cancels the subscription at the period end (#142), for its owner: one autocommit call. */
export async function cancelSubscription(
  clinicId: string,
  actorId: string,
): Promise<"cancelled" | "forbidden" | "not_allowed" | "payment_in_progress"> {
  await ready();
  const r = (await callCheckoutFn(pool(), "cancellation_request", [clinicId, actorId])) as Record<string, unknown> | undefined;
  const result = r?.result;
  if (result === "cancelled" || result === "forbidden" || result === "not_allowed" || result === "payment_in_progress") return result;
  throw new Error("cancellation_request returned an unexpected result");
}

/** Takes back a cancellation before the period ends (#142), for its owner: one autocommit call. */
export async function undoCancellation(
  clinicId: string,
  actorId: string,
): Promise<"resumed" | "forbidden" | "not_allowed"> {
  await ready();
  const r = (await callCheckoutFn(pool(), "cancellation_undo", [clinicId, actorId])) as Record<string, unknown> | undefined;
  const result = r?.result;
  if (result === "resumed" || result === "forbidden" || result === "not_allowed") return result;
  throw new Error("cancellation_undo returned an unexpected result");
}

export type CheckoutPaidResult =
  | "activated"
  | "already_activated"
  | "not_applied"
  | "already_not_applied"
  | "amount_mismatch"
  | "conflict"
  | "unknown_payment";

/**
 * Settles a paid hosted payment (#138, D4): one autocommit call, so the
 * attempt, invoice, subscription and card change together or not at all.
 */
export async function recordCheckoutPaid(
  paymentId: string,
  paid: { amountHalalas: number; token: string; card: { brand: string; last4: string; expMonth: number; expYear: number } },
): Promise<CheckoutPaidResult> {
  await ready();
  const result = await callCheckoutFn(pool(), "checkout_paid", [
    paymentId,
    paid.amountHalalas,
    paid.token,
    paid.card.brand,
    paid.card.last4,
    paid.card.expMonth,
    paid.card.expYear,
  ]);
  if (
    result === "activated" ||
    result === "already_activated" ||
    result === "not_applied" ||
    result === "already_not_applied" ||
    result === "amount_mismatch" ||
    result === "conflict" ||
    result === "unknown_payment"
  ) {
    return result;
  }
  throw new Error("checkout_paid returned an unexpected result");
}

export type CheckoutDeclinedResult = "declined" | "already" | "conflict_paid" | "conflict" | "unknown_payment";

/** Settles a declined hosted payment (#138): the attempt fails, nothing else changes. */
export async function recordCheckoutDeclined(paymentId: string, code: string): Promise<CheckoutDeclinedResult> {
  await ready();
  const result = await callCheckoutFn(pool(), "checkout_declined", [paymentId, code]);
  if (
    result === "declined" ||
    result === "already" ||
    result === "conflict_paid" ||
    result === "conflict" ||
    result === "unknown_payment"
  ) {
    return result;
  }
  throw new Error("checkout_declined returned an unexpected result");
}

/* ─── Renewals (#139) ─────────────────────────────────────────────────── */
// renewal_due, renewal_begin, renewal_paid and renewal_declined (0024) are
// SECURITY DEFINER. Errors keep only the SQLSTATE, as for checkout.

/** The clinics whose renewal is due now. */
export async function renewalsDue(): Promise<string[]> {
  await ready();
  const result = await callCheckoutFn(pool(), "renewal_due", []);
  if (Array.isArray(result) && result.every((x) => typeof x === "string")) return result as string[];
  throw new Error("renewal_due returned an unexpected result");
}

/** The clinics whose cancelled subscription still has a saved card to remove (#142). */
export async function cancelCardsDue(): Promise<string[]> {
  await ready();
  const result = await callCheckoutFn(pool(), "cancellation_cards_due", []);
  if (Array.isArray(result) && result.every((x) => typeof x === "string")) return result as string[];
  throw new Error("cancellation_cards_due returned an unexpected result");
}

/**
 * Removes the saved card of a clinic whose cancellation has taken effect
 * (#142, D9). One READ COMMITTED transaction: cancellation_card_begin takes the
 * subscription row lock and returns the token; `remove` (the provider call)
 * runs under that lock; cancellation_card_removed then deletes the rows. A
 * `remove` throw rolls back (nothing was written) and is rethrown, so the card
 * rows stay. The token is never logged or put in an error.
 */
export async function removeCancelledCard(
  clinicId: string,
  remove: (token: string) => Promise<void>,
): Promise<"removed" | "not_due" | "changed"> {
  return transaction(async (db) => {
    const begun = await callCheckoutFn(db, "cancellation_card_begin", [clinicId]);
    const b = (typeof begun === "object" && begun !== null ? begun : {}) as Record<string, unknown>;
    if (b.result === "not_due") return "not_due" as const;
    if (b.result !== "remove" || !nonEmpty(b.token)) throw new Error("cancellation_card_begin returned an unexpected result");
    const token = b.token;
    await remove(token);
    const done = await callCheckoutFn(db, "cancellation_card_removed", [clinicId, token]);
    if (done === "removed" || done === "changed" || done === "not_due") return done;
    throw new Error("cancellation_card_removed returned an unexpected result");
  });
}

export type RenewalBegin =
  | {
      status: "charge";
      attemptId: number;
      idempotencyKey: string;
      amountHalalas: number;
      description: string;
      token: string;
      invoiceNumber: number;
    }
  | { status: "no_card"; invoiceNumber: number }
  | { status: "not_due" }
  | { status: "settled" }
  | { status: "already_failed" }
  | { status: "not_billable" };

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v !== "";
const whole = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

/** Opens or resumes this clinic's renewal attempt (#139). The answer is checked field by field and never printed. */
export async function beginRenewal(clinicId: string): Promise<RenewalBegin> {
  await ready();
  const raw = await callCheckoutFn(pool(), "renewal_begin", [clinicId]);
  const v = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const result = v.result;
  if (result === "not_due" || result === "settled" || result === "already_failed" || result === "not_billable") {
    return { status: result } as RenewalBegin;
  }
  if (result === "no_card" && whole(v.invoice_number)) return { status: "no_card", invoiceNumber: v.invoice_number };
  if (
    result === "charge" &&
    typeof v.attempt_id === "number" &&
    typeof v.amount_halalas === "number" &&
    nonEmpty(v.idempotency_key) &&
    nonEmpty(v.description) &&
    nonEmpty(v.token) &&
    whole(v.invoice_number)
  ) {
    return {
      status: "charge",
      attemptId: v.attempt_id,
      idempotencyKey: v.idempotency_key,
      amountHalalas: v.amount_halalas,
      description: v.description,
      token: v.token,
      invoiceNumber: v.invoice_number,
    };
  }
  throw new Error("renewal_begin returned an unexpected result");
}

export type RenewalPaidResult = "renewed" | "already_paid" | "not_applied" | "amount_mismatch" | "conflict" | "unknown_attempt";

/** Settles a paid renewal charge: one autocommit call. */
export async function recordRenewalPaid(attemptId: number, paymentId: string, amountHalalas: number): Promise<RenewalPaidResult> {
  await ready();
  const result = await callCheckoutFn(pool(), "renewal_paid", [attemptId, paymentId, amountHalalas]);
  if (
    result === "renewed" ||
    result === "already_paid" ||
    result === "not_applied" ||
    result === "amount_mismatch" ||
    result === "conflict" ||
    result === "unknown_attempt"
  ) {
    return result;
  }
  throw new Error("renewal_paid returned an unexpected result");
}

export type RenewalDeclinedResult = "past_due" | "declined" | "already" | "conflict" | "unknown_attempt";

/** Settles a declined renewal charge: one autocommit call. */
export async function recordRenewalDeclined(attemptId: number, paymentId: string | null, code: string): Promise<RenewalDeclinedResult> {
  await ready();
  const result = await callCheckoutFn(pool(), "renewal_declined", [attemptId, paymentId, code]);
  if (result === "past_due" || result === "declined" || result === "already" || result === "conflict" || result === "unknown_attempt") {
    return result;
  }
  throw new Error("renewal_declined returned an unexpected result");
}

/**
 * Runs `fn` while holding the renewals advisory lock on a session of its own,
 * or answers "running" when another pass holds it. The connection is destroyed
 * on release unless the lock was never taken, so a held lock can't return to
 * the pool.
 */
export async function withRenewalsLock<T>(fn: () => Promise<T>): Promise<T | "running"> {
  await ready();
  const client = await pool().connect();
  let destroy = true;
  try {
    const got = await client.query<{ got: boolean }>("SELECT pg_try_advisory_lock(4, 0) AS got");
    if (got.rows[0]?.got !== true) {
      destroy = false;
      return "running";
    }
    return await fn();
  } finally {
    client.release(destroy);
  }
}

export type WebhookReceipt =
  | { delivery: "mismatch"; processed: boolean }
  | { delivery: "new" | "repeat"; kind: "checkout" | "renewal" | "unknown"; processed: false }
  | { delivery: "new" | "repeat"; kind?: "checkout" | "renewal" | "unknown"; processed: true; outcome: string };

/** Records one verified webhook delivery (webhook_receive, 0024): one autocommit call. */
export async function receiveWebhook(event: WebhookEvent): Promise<WebhookReceipt> {
  await ready();
  const at = Date.parse(event.occurredAt);
  const raw = await callCheckoutFn(pool(), "webhook_receive", [
    event.id,
    event.type,
    event.paymentId,
    event.amountHalalas,
    Number.isFinite(at) ? new Date(at).toISOString() : null,
  ]);
  if (raw !== null && typeof raw === "object") {
    const r = raw as { delivery?: unknown; processed?: unknown; kind?: unknown; outcome?: unknown };
    const delivery = r.delivery === "new" || r.delivery === "repeat" || r.delivery === "mismatch" ? r.delivery : null;
    if (delivery && typeof r.processed === "boolean") {
      if (delivery === "mismatch") return { delivery, processed: r.processed };
      const kind = r.kind === "checkout" || r.kind === "renewal" || r.kind === "unknown" ? r.kind : undefined;
      if (r.processed) {
        if (typeof r.outcome === "string" && r.outcome !== "") {
          return { delivery, ...(kind ? { kind } : {}), processed: true, outcome: r.outcome };
        }
      } else if (kind) {
        return { delivery, kind, processed: false };
      }
    }
  }
  throw new Error("webhook_receive returned an unexpected result");
}

export type WebhookProcessedResult = "recorded" | "already" | "unknown_event";

/** Marks a received webhook processed with its outcome (webhook_processed, 0024). */
export async function markWebhookProcessed(eventId: string, outcome: string): Promise<WebhookProcessedResult> {
  await ready();
  const result = await callCheckoutFn(pool(), "webhook_processed", [eventId, outcome]);
  if (result === "recorded" || result === "already" || result === "unknown_event") return result;
  throw new Error("webhook_processed returned an unexpected result");
}
