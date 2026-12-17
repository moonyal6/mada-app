import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import {
  SERVER_START_MS,
  createTestDb,
  makeDataDir,
  migrate,
  signIn,
  startServer,
  testDatabaseUrl,
  withCleanup,
  type Server,
  type TestDb,
} from "./pg/harness.mjs";

// T1–T7 of #132 (the owner exports all clinic data: GET /api/export), through
// `next start`, written before the implementation, in a separate session, from
// the approved spec (v2) and its clarifications. PR 132-0 ships them with no
// app code. T8 is in pg-export-client.test.ts; T9 (AE6) is in
// pg-audit-events.test.ts; T10 and T11 are the inventories and the ledgers.
//
// What each does on main, where there is no route, no migration 0020 and no
// clinic_exported kind (every test is red on main by design, until 132a
// merges):
//  - T1: step 1's GET /api/export answers 404, not 200.
//  - T2: the first request, o1 with Sec-Fetch-Site: cross-site, answers 404,
//    not 403 cross_origin.
//  - T3: the first export answers 404, not 200.
//  - T4: (a), with INSERT revoked, answers 404, not 503 access_not_recorded.
//  - T5: the first export, in read_only, answers 404, not 200.
//  - T6: the control export answers 404, not 200.
//  - T7: the 0001–0019 control passes, then reading
//    migrations/0020_audit_export.sql gives ENOENT, not "applied".
//
// In each test the step that is red on main has its own `expect`, before the
// test goes on. The steps after it are noted one by one and compared all at
// once at the end, so a failure after 132a shows the whole sequence.
//
// The fixture is written as admin with fixed values, and a unique planted
// string in every text column. EXPECTED_C1 is built from those constants, never
// from an answer. The tests import no app code: everything goes through HTTP or
// SQL (T7 reads the migration files as text). The helpers follow
// pg-read-only.test.ts and pg-audit-view.test.ts, and nothing is shared.

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** One server on a template copy: the first test in a run also pays for the migrating server start. */
const ONE_SERVER_MS = 2 * SERVER_START_MS + 120_000;
/** A test with no server: the template build still runs once. */
const NO_SERVER_MS = SERVER_START_MS + 120_000;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
/** The fixed "createdAt" and name of the accounts the harness's `signIn` inserts. */
const SIGNED_IN_AT = "2026-12-01T09:00:00.000Z";
const SIGNED_IN_NAME = "حساب اختبار";

const MIGRATION = "0020_audit_export.sql";
/** The migrations before 0020, in the runner's order. */
const BEFORE_0020 = [
  "0001_init.sql",
  "0002_clinics.sql",
  "0003_rls.sql",
  "0004_staff.sql",
  "0005_login_codes.sql",
  "0006_auth_sessions.sql",
  "0007_session_staff.sql",
  "0008_manage_staff.sql",
  "0009_invoice_amounts.sql",
  "0010_reactivate_staff.sql",
  "0011_staff_events.sql",
  "0012_seat_limit.sql",
  "0013_seat_enforce.sql",
  "0014_audit_events.sql",
  "0015_audit_changes.sql",
  "0016_audit_reads.sql",
  "0017_plans.sql",
  "0018_subscriptions.sql",
  "0019_seat_limit_follows_subscription.sql",
];

// The exact strings of spec v2 (D3's ABOUT).
const ABOUT =
  "ملف بيانات العيادة كما حفظته مدى: الفريق ومنه الحسابات الموقوفة، والمرضى، والجلسات وملاحظاتها، ونصوص التسجيلات، والفواتير، والمواعيد، وسجلات التمارين والألم التي أدخلها المرضى، والمخزون. لا يضم الملف التسجيلات الصوتية. الحقل suggestedDx اقتراحات النموذج للتشخيص، والتشخيص الذي اعتمده المعالج في الحقل dx.";

/** D3's top-level keys, in order. */
const TOP_KEYS = [
  "format",
  "version",
  "about",
  "exportedAt",
  "clinic",
  "exportedBy",
  "staff",
  "patients",
  "sessions",
  "recordings",
  "segments",
  "invoices",
  "appointments",
  "adherence",
  "painLogs",
  "inventory",
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Row = Record<string, unknown>;
type Defer = (cleanup: () => unknown) => void;

/** A template copy: its app URL, its owner URL, and one statement as admin. */
type Db = {
  name: string;
  /** `mada_app` on it. */
  url: string;
  /** The admin on it. */
  ownerUrl: string;
  /** One statement as admin, on its own connection. */
  query: (sql: string, params?: unknown[]) => Promise<Row[]>;
};

/* ─── Databases ────────────────────────────────────────────────────────── */

/** Runs one statement on its own connection. */
async function runOn(connectionString: string, sql: string, params?: unknown[]): Promise<Row[]> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    return (await client.query(sql, params)).rows as Row[];
  } finally {
    await client.end();
  }
}

/** The one database a server migrates in this file; every server test's database is a copy of it. */
let template: Promise<TestDb> | undefined;

function migratedTemplate(): Promise<TestDb> {
  template ??= (async () => {
    const db = await createTestDb();
    try {
      await withCleanup(async (defer) => {
        const dataDir = makeDataDir();
        defer(() => rmSync(dataDir, { recursive: true, force: true }));
        const server = await startServer({ dataDir, env: { DATABASE_URL: db.url } });
        defer(server.stop);
        await migrate(server.base);
      });
    } catch (e) {
      await db.drop();
      throw e;
    }
    return db;
  })();
  return template;
}

/** A copy of `db` (CREATE DATABASE … TEMPLATE): schema, grants, policies and rows. */
async function copyOf(db: TestDb, suffix: string): Promise<Db & { drop: () => Promise<unknown> }> {
  const admin = testDatabaseUrl();
  const name = `${db.name}_${suffix}`;
  // A connection that has just closed can still hold the template for a
  // moment (55006: "being accessed by other users").
  for (let tries = 0; ; tries++) {
    try {
      await runOn(admin, `CREATE DATABASE ${name} TEMPLATE ${db.name}`);
      break;
    } catch (e) {
      if ((e as { code?: string }).code !== "55006" || tries >= 20) throw e;
      await sleep(250);
    }
  }
  const withName = (url: string) => {
    const u = new URL(url);
    u.pathname = `/${name}`;
    return u.href;
  };
  const ownerUrl = withName(db.ownerUrl);
  return {
    name,
    url: withName(db.url),
    ownerUrl,
    query: (sql, params) => runOn(ownerUrl, sql, params),
    drop: () => runOn(admin, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`),
  };
}

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** One row inserted as admin: the keys are the column names. */
async function insertRow(db: Pick<Db, "query">, table: string, row: Row) {
  const keys = Object.keys(row);
  await db.query(
    `INSERT INTO ${quoteIdent(table)}(${keys.map(quoteIdent).join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`,
    keys.map((k) => row[k]),
  );
}

/**
 * The founder's hand edit, as admin, in one transaction: cause `founder`, then
 * the new status with a reason. `extra` is more SET clauses, such as the plan
 * an `active` or `past_due` status needs.
 */
async function flip(db: Db, clinicId: string, status: string, extra = "") {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
    await client.query(`UPDATE subscriptions SET status = $1, reason = $2${extra} WHERE clinic_id = $3`, [status, "اختبار", clinicId]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/* ─── The fixture ──────────────────────────────────────────────────────── */

/** Unique strings planted in c1's text columns: none may reach another clinic's export or a refusal. */
const C1_PLANTED: string[] = [];
/** A planted c1 string. */
function pl(tag: string): string {
  const s = `قيمة مزروعة PL[${tag}]`;
  if (!C1_PLANTED.includes(s)) C1_PLANTED.push(s);
  return s;
}
/** A planted c2 string. */
const c2 = (tag: string) => `C2-MARKER ${tag}`;

const TOK_A = "TOK_A_handout_c1_sA";
const TOK_B = "TOK_B_handout_c1_sB";
const TOK_L = "TOK_L_handout_c1_sL";
const TOK_C2 = "TOK_C2_handout_c2_sQ";
const TOK_S9 = "TOK_S9_handout_c1_s9";
const AUDIO_MARKER = "AUDIO-BYTES-c1";

/** What `GET /api/export` gives for a session: toSession's shape without `handoutToken`, plus `staffId`. */
type ExpSession = {
  id: string;
  patientId: string;
  status: "draft" | "final";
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
  selected: Record<string, unknown>;
  suggestedDx: string[];
  report: string;
  sealed: boolean;
  sealDate: string;
  consentAt: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  staffId: string | null;
};

function session(id: string, patientId: string, over: Partial<ExpSession>): ExpSession {
  return {
    id,
    patientId,
    status: "draft",
    therapistName: "",
    step: 0,
    dialogue: "",
    assessment: "",
    dx: "",
    date: "2026-11-01",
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
    consentAt: null,
    createdAt: "2026-11-01T08:00:00.000Z",
    updatedAt: "2026-11-01T08:00:00.000Z",
    finishedAt: null,
    staffId: null,
    ...over,
  };
}

/** A session as its sessions row. */
function sessionRow(s: ExpSession, token: string, clinic: string): Row {
  const { staffId, selected, suggestedDx, sealed, ...same } = s;
  return {
    ...same,
    selected: JSON.stringify(selected),
    suggestedDx: JSON.stringify(suggestedDx),
    sealed: sealed ? 1 : 0,
    handoutToken: token,
    clinic_id: clinic,
    staff_id: staffId,
  };
}

type ExpInvoice = { id: string; patientId: string; date: string; items: { desc: string; amount: number }[]; total: number; paid: boolean };
const invoiceRow = (i: ExpInvoice, clinic: string): Row => {
  const { items, paid, ...same } = i;
  return { ...same, items: JSON.stringify(items), paid: paid ? 1 : 0, clinic_id: clinic };
};

const T9 = "t9";
const T9_NAME = pl("t9.name");
const P9_NAME = pl("P9.name");
const T9_ADDED = "2026-11-15T09:00:00.000Z";
const T9_DEACTIVATED = "2026-11-20T10:00:00.000Z";

type Expected = Record<string, unknown>;

const C1_NAME = pl("c1.name");
const C2_NAME = c2("clinic name");
const C3_NAME = "عيادة اختبار ثالثة بلا مرضى";

/** c1's fixture, with o1 and t1 the accounts `signIn` made. */
function c1Fixture(o1: string, t1: string) {
  const patients = [
    {
      id: "p1",
      name: pl("p1.name"),
      phone: pl("p1.phone"),
      fileNo: pl("p1.fileNo"),
      age: 41,
      sex: pl("p1.sex"),
      caseKey: "back",
      complaint: pl("p1.complaint"),
      status: pl("p1.status"),
      createdAt: "2026-10-01T08:00:00.000Z",
    },
    {
      id: "p2",
      name: pl("p2.name"),
      phone: pl("p2.phone"),
      fileNo: pl("p2.fileNo"),
      age: null,
      sex: pl("p2.sex"),
      caseKey: "knee",
      complaint: pl("p2.complaint"),
      status: pl("p2.status"),
      createdAt: "2026-10-02T08:00:00.000Z",
    },
  ];
  const sA = session("sA", "p1", {
    status: "final",
    therapistName: pl("sA.therapistName"),
    step: 4,
    dialogue: pl("sA.dialogue"),
    assessment: pl("sA.assessment"),
    dx: pl("sA.dx"),
    date: "2026-11-02",
    sessionsCount: pl("sA.sessionsCount"),
    frequency: pl("sA.frequency"),
    home: pl("sA.home"),
    follow: pl("sA.follow"),
    pain: pl("sA.pain"),
    advice: pl("sA.advice"),
    planNotes: pl("sA.planNotes"),
    selected: {
      "back-bridge": { ar: pl("sA.ex.ar"), en: pl("sA.ex.en"), desc: pl("sA.ex.desc"), url: "https://example.test/PL-sA-url", source: "case" },
    },
    suggestedDx: [pl("sA.suggestedDx.0"), pl("sA.suggestedDx.1")],
    report: pl("sA.report"),
    sealed: true,
    sealDate: "2026-11-03",
    consentAt: "2026-11-02T09:00:00.000Z",
    createdAt: "2026-11-02T08:00:00.000Z",
    updatedAt: "2026-11-03T08:00:00.000Z",
    finishedAt: "2026-11-03T08:30:00.000Z",
    staffId: t1,
  });
  const sB = session("sB", "p2", {
    status: "draft",
    therapistName: pl("sB.therapistName"),
    step: 2,
    dialogue: pl("sB.dialogue"),
    assessment: pl("sB.assessment"),
    dx: pl("sB.dx"),
    date: "2026-11-04",
    sessionsCount: pl("sB.sessionsCount"),
    frequency: pl("sB.frequency"),
    home: pl("sB.home"),
    follow: pl("sB.follow"),
    pain: pl("sB.pain"),
    advice: pl("sB.advice"),
    planNotes: pl("sB.planNotes"),
    suggestedDx: [pl("sB.suggestedDx.0")],
    report: pl("sB.report"),
    createdAt: "2026-11-04T08:00:00.000Z",
    updatedAt: "2026-11-04T08:10:00.000Z",
    staffId: T9,
  });
  const sL = session("sL", "p1", {
    therapistName: pl("sL.therapistName"),
    dialogue: pl("sL.dialogue"),
    report: pl("sL.report"),
    date: "2026-10-15",
    createdAt: "2026-10-15T08:00:00.000Z",
    updatedAt: "2026-10-15T08:00:00.000Z",
    staffId: null,
  });
  const sessions = [sA, sB, sL];

  const recordings = [
    { id: "r1", sessionId: "sA", mime: "audio/webm;codecs=opus", startedAt: "2026-11-02T08:05:00.000Z" },
    { id: "r2", sessionId: "sB", mime: "audio/ogg", startedAt: "2026-11-04T08:05:00.000Z" },
  ];
  /** The segments as their rows: the internals too, which the file leaves out. */
  const segmentRows = [
    {
      recordingId: "r1",
      seq: 0,
      status: "done",
      text: pl("r1.0.text"),
      error: pl("r1.0.error"),
      bytes: 11111,
      preferred: pl("r1.0.preferred"),
      provider: pl("r1.0.provider"),
      note: pl("r1.0.note"),
      createdAt: "2026-11-02T08:06:00.000Z",
      updatedAt: "2026-11-02T08:07:00.000Z",
    },
    {
      recordingId: "r1",
      seq: 1,
      status: "failed",
      text: pl("r1.1.text"),
      error: pl("r1.1.error"),
      bytes: 22222,
      preferred: pl("r1.1.preferred"),
      provider: pl("r1.1.provider"),
      note: pl("r1.1.note"),
      createdAt: "2026-11-02T08:08:00.000Z",
      updatedAt: "2026-11-02T08:09:00.000Z",
    },
    {
      recordingId: "r2",
      seq: 0,
      status: "done",
      text: pl("r2.0.text"),
      error: pl("r2.0.error"),
      bytes: 33333,
      preferred: pl("r2.0.preferred"),
      provider: pl("r2.0.provider"),
      note: pl("r2.0.note"),
      createdAt: "2026-11-04T08:06:00.000Z",
      updatedAt: "2026-11-04T08:07:00.000Z",
    },
  ];
  const segments = segmentRows.map(({ recordingId, seq, status, text, createdAt, updatedAt }) => ({
    recordingId,
    seq,
    status,
    text,
    createdAt,
    updatedAt,
  }));

  const invoices: ExpInvoice[] = [
    {
      id: "i1",
      patientId: "p1",
      date: "2026-11-03",
      items: [
        { desc: pl("i1.item.0"), amount: 300 },
        { desc: pl("i1.item.1"), amount: 150.5 },
      ],
      total: 450.5,
      paid: false,
    },
    { id: "i2", patientId: "p2", date: "2026-11-05", items: [{ desc: pl("i2.item.0"), amount: 120 }], total: 120, paid: true },
  ];
  const appointments = [
    { id: "a1", patientId: "p1", date: "2026-11-09", time: "09:30", type: pl("a1.type"), status: pl("a1.status") },
  ];
  // In ascending (sessionId, day, exIdx).
  const adherence = [
    { sessionId: "sA", day: "2026-11-02", exIdx: 0, done: true, updatedAt: "2026-11-02T20:00:00.000Z" },
    { sessionId: "sA", day: "2026-11-02", exIdx: 2, done: false, updatedAt: "2026-11-02T20:01:00.000Z" },
    { sessionId: "sA", day: "2026-11-03", exIdx: 1, done: true, updatedAt: "2026-11-03T20:00:00.000Z" },
    { sessionId: "sB", day: "2026-11-04", exIdx: 0, done: true, updatedAt: "2026-11-04T20:00:00.000Z" },
  ];
  // In ascending (sessionId, day).
  const painLogs = [
    { sessionId: "sA", day: "2026-11-02", pain: 6, updatedAt: "2026-11-02T20:02:00.000Z" },
    { sessionId: "sA", day: "2026-11-03", pain: 4, updatedAt: "2026-11-03T20:02:00.000Z" },
    { sessionId: "sB", day: "2026-11-04", pain: 7, updatedAt: "2026-11-04T20:02:00.000Z" },
  ];
  // In ascending id, byte order: n1 < nB < na. n1 is the only one the spec's fixture names; the others
  // are inserted first so that insertion order, id order and a locale's order all differ.
  const inventory = [
    { id: "n1", name: pl("n1.name"), qty: 6, min: 10, unit: pl("n1.unit") },
    { id: "nB", name: pl("nB.name"), qty: 0, min: 2, unit: pl("nB.unit") },
    { id: "na", name: pl("na.name"), qty: 9, min: 3, unit: pl("na.unit") },
  ];

  const staff = [
    {
      id: T9,
      name: T9_NAME,
      phone: "+966500000132",
      email: "t9-planted@export.test",
      role: "therapist",
      active: false,
      createdAt: T9_ADDED,
      deactivatedAt: T9_DEACTIVATED,
      addedBy: o1,
      deactivatedBy: o1,
    },
    ...[
      { id: o1, role: "owner" },
      { id: t1, role: "therapist" },
    ]
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((a) => ({
        id: a.id,
        name: SIGNED_IN_NAME,
        phone: null,
        email: `${a.id}@gate.test`,
        role: a.role,
        active: true,
        createdAt: SIGNED_IN_AT,
        deactivatedAt: null,
        addedBy: null,
        deactivatedBy: null,
      })),
  ];

  const expected: Expected = {
    format: "mada-clinic-export",
    version: 1,
    about: ABOUT,
    clinic: { id: "c1", name: C1_NAME },
    exportedBy: o1,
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

  return { expected, patients, sessions, recordings, segmentRows, invoices, appointments, adherence, painLogs, inventory };
}

/** c2's fixture: every text holds C2-MARKER. */
function c2Fixture(o2: string) {
  const patients = [
    {
      id: "q1",
      name: c2("q1.name"),
      phone: c2("q1.phone"),
      fileNo: c2("q1.fileNo"),
      age: 33,
      sex: c2("q1.sex"),
      caseKey: "knee",
      complaint: c2("q1.complaint"),
      status: c2("q1.status"),
      createdAt: "2026-10-03T08:00:00.000Z",
    },
  ];
  const sessions = [
    session("sQ", "q1", {
      status: "final",
      therapistName: c2("sQ.therapistName"),
      dialogue: c2("sQ.dialogue"),
      report: c2("sQ.report"),
      dx: c2("sQ.dx"),
      suggestedDx: [c2("sQ.suggestedDx")],
      finishedAt: "2026-11-06T08:30:00.000Z",
    }),
  ];
  const invoices: ExpInvoice[] = [{ id: "iQ", patientId: "q1", date: "2026-11-06", items: [{ desc: c2("iQ.item"), amount: 80 }], total: 80, paid: false }];
  const appointments = [{ id: "aQ", patientId: "q1", date: "2026-11-10", time: "10:00", type: c2("aQ.type"), status: c2("aQ.status") }];
  const inventory = [{ id: "nQ", name: c2("nQ.name"), qty: 1, min: 1, unit: c2("nQ.unit") }];
  const expected: Expected = {
    format: "mada-clinic-export",
    version: 1,
    about: ABOUT,
    clinic: { id: "c2", name: C2_NAME },
    exportedBy: o2,
    staff: [
      {
        id: o2,
        name: SIGNED_IN_NAME,
        phone: null,
        email: `${o2}@gate.test`,
        role: "owner",
        active: true,
        createdAt: SIGNED_IN_AT,
        deactivatedAt: null,
        addedBy: null,
        deactivatedBy: null,
      },
    ],
    patients,
    sessions,
    recordings: [],
    segments: [],
    invoices,
    appointments,
    adherence: [],
    painLogs: [],
    inventory,
  };
  return { expected, patients, sessions, invoices, appointments, inventory };
}

/** c3's export: an owner and nothing else. */
function c3Expected(o3: string): Expected {
  return {
    format: "mada-clinic-export",
    version: 1,
    about: ABOUT,
    clinic: { id: "c3", name: C3_NAME },
    exportedBy: o3,
    staff: [
      {
        id: o3,
        name: SIGNED_IN_NAME,
        phone: null,
        email: `${o3}@gate.test`,
        role: "owner",
        active: true,
        createdAt: SIGNED_IN_AT,
        deactivatedAt: null,
        addedBy: null,
        deactivatedBy: null,
      },
    ],
    patients: [],
    sessions: [],
    recordings: [],
    segments: [],
    invoices: [],
    appointments: [],
    adherence: [],
    painLogs: [],
    inventory: [],
  };
}

/* ─── A running clinic ─────────────────────────────────────────────────── */

type Clinic = {
  db: Db;
  server: Server;
  /** o1 (owner of c1) and t1 (a therapist of c1): their Cookie header values and account ids. */
  o1: string;
  t1: string;
  o1Id: string;
  t1Id: string;
  o2: string;
  o2Id: string;
  /** EXPECTED_C1 and EXPECTED_C2: the D3 objects built from the fixture, minus `exportedAt`. */
  c1: Expected;
  c2: Expected;
};

/** `next start` on `db` as the app role, with the copy's owner URL, no model key and no Railway environment name. */
async function startOn(db: Db, defer: Defer): Promise<Server> {
  const dataDir = makeDataDir();
  defer(() => rmSync(dataDir, { recursive: true, force: true }));
  const server = await startServer({
    dataDir,
    env: {
      DATABASE_URL: db.url,
      DATABASE_OWNER_URL: db.ownerUrl,
      ANTHROPIC_API_KEY: "",
      RAILWAY_ENVIRONMENT_NAME: "",
      SENTRY_DEBUG_ROUTE: "",
      MADA_CLINIC_ID: undefined,
    },
  });
  defer(server.stop);
  return server;
}

/**
 * A template copy with a server on it, and the fixture of the spec's shared
 * setup: c1 (owner o1 and therapist t1 through `signIn`; t9, deactivated and
 * inserted as admin; patients p1 and p2; sessions sA, sB and sL; recordings
 * r1 and r2 with their segments; invoices i1 and i2; appointment a1;
 * adherence, pain logs and inventory; and an audio file under the data
 * directory), and c2 with owner o2 and one row in each of five tables. The
 * demo seed's c1 rows are removed once the server has started (the seed runs
 * only on an empty database).
 */
async function startClinic(defer: Defer, tag: string): Promise<Clinic> {
  const db = await copyOf(await migratedTemplate(), tag);
  defer(db.drop);
  for (const [id, name] of [
    ["c2", C2_NAME],
    ["c3", C3_NAME],
  ]) {
    await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [id, name, CREATED_AT]);
  }
  await db.query(`UPDATE clinics SET name = $1 WHERE id = 'c1'`, [C1_NAME]);
  const server = await startOn(db, defer);
  const o1 = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
  const t1 = await signIn(server.base, db, { clinicId: "c1", role: "therapist" });
  const o2 = await signIn(server.base, db, { clinicId: "c2", role: "owner" });

  // The demo seed's rows in c1 (the server has started: it won't seed again).
  for (const table of ["invoices", "appointments", "patients", "inventory"]) {
    await db.query(`DELETE FROM ${table} WHERE clinic_id = 'c1'`);
  }

  const f1 = c1Fixture(o1.staffId, t1.staffId);
  // c1's t9: a therapist, deactivated, with the events that say who added and deactivated it.
  await insertRow(db, "staff", { id: T9, name: T9_NAME, phone: "+966500000132", email: "t9-planted@export.test", createdAt: T9_ADDED });
  await insertRow(db, "memberships", { staff_id: T9, clinic_id: "c1", role: "therapist", createdAt: T9_ADDED, deactivated_at: T9_DEACTIVATED });
  await insertRow(db, "staff_events", { clinic_id: "c1", staff_id: T9, kind: "added", actor_id: o1.staffId, at: T9_ADDED });
  await insertRow(db, "staff_events", { clinic_id: "c1", staff_id: T9, kind: "deactivated", actor_id: o1.staffId, at: T9_DEACTIVATED });

  // Each array is inserted in the reverse of its export order, so a missing ORDER BY shows.
  for (const p of [...f1.patients].reverse()) await insertRow(db, "patients", { ...p, clinic_id: "c1" });
  const tokens: Record<string, string> = { sA: TOK_A, sB: TOK_B, sL: TOK_L };
  for (const s of [...f1.sessions].reverse()) await insertRow(db, "sessions", sessionRow(s, tokens[s.id], "c1"));
  for (const r of [...f1.recordings].reverse()) await insertRow(db, "recordings", { ...r, clinic_id: "c1" });
  for (const s of [...f1.segmentRows].reverse()) await insertRow(db, "segments", { ...s, clinic_id: "c1" });
  for (const i of [...f1.invoices].reverse()) await insertRow(db, "invoices", invoiceRow(i, "c1"));
  for (const a of f1.appointments) await insertRow(db, "appointments", { ...a, clinic_id: "c1" });
  for (const a of [...f1.adherence].reverse()) await insertRow(db, "adherence", { ...a, done: a.done ? 1 : 0, clinic_id: "c1" });
  for (const l of [...f1.painLogs].reverse()) await insertRow(db, "pain_logs", { ...l, clinic_id: "c1" });
  for (const n of [...f1.inventory].reverse()) await insertRow(db, "inventory", { ...n, clinic_id: "c1" });

  const f2 = c2Fixture(o2.staffId);
  for (const p of f2.patients) await insertRow(db, "patients", { ...p, clinic_id: "c2" });
  for (const s of f2.sessions) await insertRow(db, "sessions", sessionRow(s, TOK_C2, "c2"));
  for (const i of f2.invoices) await insertRow(db, "invoices", invoiceRow(i, "c2"));
  for (const a of f2.appointments) await insertRow(db, "appointments", { ...a, clinic_id: "c2" });
  for (const n of f2.inventory) await insertRow(db, "inventory", { ...n, clinic_id: "c2" });

  // A recording's audio file: the file must not reach the export.
  mkdirSync(path.join(server.dataDir, "recordings", "r1"), { recursive: true });
  writeFileSync(path.join(server.dataDir, "recordings", "r1", "0.webm"), AUDIO_MARKER);

  return { db, server, o1: o1.cookie, t1: t1.cookie, o1Id: o1.staffId, t1Id: t1.staffId, o2: o2.cookie, o2Id: o2.staffId, c1: f1.expected, c2: f2.expected };
}

/* ─── Requests ─────────────────────────────────────────────────────────── */

type Answer = {
  status: number;
  text: string;
  json: unknown;
  headers: Headers;
};

/** One GET with the given cookie (or none) and extra headers, as `redirect: "manual"`. Times out rather than hanging. */
async function get(server: Server, urlPath: string, cookie: string | null, headers: Record<string, string> = {}): Promise<Answer> {
  const all: Record<string, string> = { ...headers };
  if (cookie !== null) all.Cookie = cookie;
  let res: Response;
  try {
    res = await fetch(server.base + urlPath, { method: "GET", headers: all, redirect: "manual", signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    throw new Error(`GET ${urlPath} got no response within 30000 ms: ${(e as Error).message}`);
  }
  const text = await res.text();
  let json: unknown = undefined;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, text, json, headers: res.headers };
}

const told = (a: Answer) => ({ status: a.status, body: a.text.length > 200 ? `${a.text.slice(0, 200)}…` : a.text });
const noStore = (a: Answer) => (a.headers.get("cache-control") ?? "").includes("no-store");

/** A refusal as one value: status, exact body text and no-store. */
const shape = (a: Answer) => ({ status: a.status, body: a.text, "no-store": noStore(a) });
const refusal = (status: number, error: string) => ({ status, body: JSON.stringify({ error }), "no-store": true });

/** Calendar date in Asia/Riyadh, as the clinic's "today" is. */
const riyadhToday = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

/** The body without `exportedAt`, or a marker when it isn't a JSON object. */
function minusExportedAt(a: Answer): unknown {
  if (a.json === null || typeof a.json !== "object" || Array.isArray(a.json)) return `not a JSON object: ${told(a).body}`;
  const { exportedAt: _ignored, ...rest } = a.json as Row;
  void _ignored;
  return rest;
}

/** The strings of `strings` that `text` contains. */
const found = (text: string, strings: string[]) => strings.filter((s) => text.includes(s));

/** Whether an object has `key` at any depth. */
function hasKeyAnywhere(value: unknown, key: string): boolean {
  if (Array.isArray(value)) return value.some((v) => hasKeyAnywhere(v, key));
  if (value !== null && typeof value === "object") {
    return Object.entries(value as Row).some(([k, v]) => k === key || hasKeyAnywhere(v, key));
  }
  return false;
}

/** A test's steps, in order, each with what it gave and what the spec says it gives; `verify` compares them all at once. */
function steps() {
  const actual: Record<string, unknown> = {};
  const expected: Record<string, unknown> = {};
  let n = 0;
  return {
    note(label: string, got: unknown, want: unknown) {
      const key = `${String(++n).padStart(2, "0")}. ${label}`;
      actual[key] = got;
      expected[key] = want;
    },
    verify(message?: string) {
      expect(actual, message).toEqual(expected);
    },
  };
}

/* ─── The audit record ─────────────────────────────────────────────────── */

/** One audit_events row: [clinic, account, patient, kind, session]. */
type EventRow = [string, string, string, string, string | null];
type Events = EventRow[] | { error: string };
type PgErr = { code?: string; constraint?: string; message: string };

const toEventRow = (r: Row): EventRow => [
  r.clinic_id as string,
  r.staff_id as string,
  r.patient_id as string,
  r.kind as string,
  r.session_id as string | null,
];

const EVENT_COLUMNS = "clinic_id, staff_id, patient_id, kind, session_id";

/** Every audit row, as admin, in id order; `{ error: <SQLSTATE> }` when the query fails. */
async function events(db: Pick<Db, "query">): Promise<Events> {
  try {
    return (await db.query(`SELECT ${EVENT_COLUMNS} FROM audit_events ORDER BY id`)).map(toEventRow);
  } catch (e) {
    const err = e as PgErr;
    return { error: err.code ?? err.message };
  }
}

/** A clinic_exported row. */
const exported = (clinic: string, account: string, patient: string): EventRow => [clinic, account, patient, "clinic_exported", null];

/** The database clock, as text (compared in SQL, never as a JS Date). */
const dbClock = async (db: Db) => (await db.query(`SELECT clock_timestamp()::text AS t`))[0].t as string;

/** The highest audit row id so far (0 when there is none), as admin. */
const lastId = async (db: Db) => (await db.query(`SELECT coalesce(max(id), 0)::int AS id FROM audit_events`))[0].id as number;

/** The rows added since `sinceId`, in id order, and how many have `at` between two `dbClock` readings. */
async function addedSince(db: Db, sinceId: number, from: string, to: string) {
  const rows = await db.query(
    `SELECT ${EVENT_COLUMNS}, (at >= $2::timestamptz AND at <= $3::timestamptz) AS inside
     FROM audit_events WHERE id > $1 ORDER BY id`,
    [sinceId, from, to],
  );
  return {
    rows: rows.map(toEventRow),
    "rows with at between the two clock readings": rows.filter((r) => r.inside === true).length,
  };
}

/** The rows added since `sinceId`, in id order. */
async function newRows(db: Db, sinceId: number): Promise<EventRow[]> {
  return (await db.query(`SELECT ${EVENT_COLUMNS} FROM audit_events WHERE id > $1 ORDER BY id`, [sinceId])).map(toEventRow);
}

/**
 * Waits up to 5 s for a line of `read()` that contains every one of `parts`,
 * and gives it, or null. The server's output reaches the test through a pipe,
 * a moment after the answer.
 */
async function logLine(read: () => string, ...parts: string[]): Promise<string | null> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const line = read()
      .split("\n")
      .find((l) => parts.every((p) => l.includes(p)));
    if (line !== undefined) return line;
    if (Date.now() > deadline) return null;
    await sleep(100);
  }
}

/* ─── As mada_app, and migrations under a chosen owner (AV7's helpers) ─── */

type Statement = string | { sql: string; params?: unknown[] };
type AppOutcome = { rows: Row[] } | { code: string | undefined; constraint: string | undefined; message: string };

/**
 * One transaction as mada_app on its own connection: BEGIN, then
 * app.clinic_id (transaction-local) when `clinic` is given, then each
 * statement in order, then COMMIT. At the first failure it rolls back and
 * returns the error's code, constraint and message.
 */
async function asApp(db: Db | TestDb, clinic: string | null, statements: Statement[]): Promise<AppOutcome> {
  const client = new pg.Client({ connectionString: db.url });
  await client.connect();
  try {
    await client.query("BEGIN");
    if (clinic !== null) await client.query(`SELECT set_config('app.clinic_id', $1, true)`, [clinic]);
    let rows: Row[] = [];
    for (const s of statements) {
      const { sql, params } = typeof s === "string" ? { sql: s, params: undefined } : s;
      rows = (await client.query(sql, params)).rows as Row[];
    }
    await client.query("COMMIT");
    return { rows };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    const err = e as PgErr;
    return { code: err.code, constraint: err.constraint, message: err.message };
  } finally {
    await client.end();
  }
}

/** An `asApp` outcome in one word: "ok", or the SQLSTATE with the constraint's name when the error has one. */
const outcomeOf = (o: AppOutcome) => ("rows" in o ? "ok" : o.constraint ? `${o.code} ${o.constraint}` : String(o.code));

/** The one statement that writes a row, as 0014's columns; `at` is the database clock. */
const INSERT_EVENT = `INSERT INTO audit_events(clinic_id, staff_id, patient_id, kind, session_id, at) VALUES ($1, $2, $3, $4, $5, clock_timestamp())`;
const insertEvent = (row: EventRow): Statement => ({ sql: INSERT_EVENT, params: row });

/** The Postgres error a statement fails with, or null when it succeeds. */
async function pgError(run: () => Promise<unknown>): Promise<PgErr | null> {
  try {
    await run();
    return null;
  } catch (e) {
    const err = e as PgErr;
    return { code: err.code, constraint: err.constraint, message: err.message };
  }
}

/** Every row of every table in public, as text. */
async function snapshotRows(db: Pick<Db, "query">): Promise<Record<string, string[]>> {
  const tables = await db.query(
    `SELECT table_name AS name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`,
  );
  const out: Record<string, string[]> = {};
  for (const { name } of tables) {
    out[name as string] = (await db.query(`SELECT t::text AS r FROM ${quoteIdent(name as string)} t ORDER BY 1`)).map((r) => r.r as string);
  }
  return out;
}

function asRole(url: string, role: string) {
  const u = new URL(url);
  u.username = role;
  u.password = "";
  return u.href;
}

const readMigration = (file: string) => readFileSync(path.join(ROOT, "migrations", file), "utf8");

/** Applies one migration the way the runner does: the file's text in one `query` call, inside BEGIN … COMMIT. */
async function applyAs(url: string, sqlText: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(sqlText);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/**
 * A fresh database owned by a new, random-named role with the given
 * attributes. Roles are cluster-wide and test files run in parallel, hence
 * the random name. Cleanups run in reverse: the database is dropped first,
 * then the role, which by then owns nothing.
 */
async function dbOwnedByNewRole(defer: Defer, attributes: string) {
  const adminUrl = testDatabaseUrl();
  const role = `mada_test_owner_${randomBytes(4).toString("hex")}`;
  await runOn(adminUrl, `CREATE ROLE ${role} ${attributes}`);
  defer(() => runOn(adminUrl, `DROP ROLE IF EXISTS ${role}`));
  const db = await createTestDb();
  defer(db.drop);
  await runOn(adminUrl, `ALTER DATABASE ${db.name} OWNER TO ${role}`);
  return { db, role, url: asRole(db.ownerUrl, role) };
}

/** Applies the named files in order as `url`; "applied", or what the first failure said, per file. */
async function applyEach(url: string, files: string[]) {
  const out: Record<string, string> = {};
  for (const file of files) {
    const err = await pgError(() => applyAs(url, readMigration(file)));
    out[file] = err === null ? "applied" : `${err.code} ${err.message}`;
  }
  return out;
}

const applied = (files: string[]) => Object.fromEntries(files.map((f) => [f, "applied"]));

/* ─── Tests ────────────────────────────────────────────────────────────── */

const EXPORT = "/api/export";

describe("the owner's export of all clinic data (#132)", () => {
  afterAll(async () => {
    if (template === undefined) return;
    const db = await template.catch(() => null);
    await db?.drop();
  }, 60_000);

  it(
    "T1: the owner's export holds everything of the clinic, deactivated staff included, as one indented UTF-8 file with D2's headers, and nothing of another clinic, no handout token and no audio",
    () =>
      withCleanup(async (defer) => {
        // D1–D6. On main GET /api/export answers 404, not 200.
        const { server, o1, o2, c1, c2: expectedC2 } = await startClinic(defer, "t1");

        const before = Date.now();
        const day0 = riyadhToday();
        const a = await get(server, EXPORT, o1);
        const after = Date.now();
        const day1 = riyadhToday();
        expect(a.status, `GET ${EXPORT} as o1: ${JSON.stringify(told(a))}`).toBe(200);

        const s = steps();
        const days = [...new Set([day0, day1])];
        const disposition = a.headers.get("content-disposition");
        const wanted = days.map((d) => `attachment; filename="mada-export-${d}.json"`);
        s.note("Content-Type", a.headers.get("content-type"), "application/json; charset=utf-8");
        s.note("Content-Disposition (the filename date is Asia/Riyadh today)", disposition, wanted.includes(disposition ?? "") ? disposition : wanted[0]);
        s.note("Cache-Control", a.headers.get("cache-control"), "no-store");
        const parsed = a.json;
        s.note("the body is JSON.stringify(parsed, null, 2), Arabic unescaped", a.text, parsed === undefined ? "not JSON" : JSON.stringify(parsed, null, 2));
        s.note("the body holds no \\u escape of an Arabic letter", /\\u06[0-9a-f]{2}/i.test(a.text), false);
        s.note("the top-level keys, in order", parsed && typeof parsed === "object" ? Object.keys(parsed) : parsed, TOP_KEYS);
        s.note("the body minus exportedAt equals EXPECTED_C1", minusExportedAt(a), c1);
        const exportedAt = (parsed as { exportedAt?: unknown } | undefined)?.exportedAt;
        s.note(
          "exportedAt is ISO UTC with milliseconds",
          typeof exportedAt === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(exportedAt),
          true,
        );
        const at = typeof exportedAt === "string" ? Date.parse(exportedAt) : NaN;
        s.note("exportedAt is within the request window", at >= before && at <= after, true);
        const secrets = [TOK_A, TOK_B, TOK_L, TOK_C2, TOK_S9, AUDIO_MARKER, Buffer.from(AUDIO_MARKER).toString("base64"), "C2-MARKER"];
        s.note("the planted strings of another clinic, the handout tokens and the audio marker found in the body", found(a.text, secrets), []);
        s.note("a `handoutToken` key at any depth", hasKeyAnywhere(parsed, "handoutToken"), false);

        // o2's export: c2's rows only.
        const b = await get(server, EXPORT, o2);
        s.note("o2: the status", b.status, 200);
        s.note("o2: the body minus exportedAt equals EXPECTED_C2", minusExportedAt(b), expectedC2);
        s.note("o2: c1's planted strings and tokens found in the body", found(b.text, [...C1_PLANTED, TOK_A, TOK_B, TOK_L, AUDIO_MARKER]), []);
        s.note("o2: the body's `exportedBy`", (b.json as { exportedBy?: unknown } | undefined)?.exportedBy, expectedC2.exportedBy);
        s.verify("T1");
      }),
    ONE_SERVER_MS,
  );

  it(
    "T2: only the clinic's owner gets the file: a cross-site or same-site request is 403 cross_origin before anything else, a request with no cookie is 401, a therapist 403, none of them writes a row, and a request parameter never picks the clinic",
    () =>
      withCleanup(async (defer) => {
        // D1. On main the first request, o1 with Sec-Fetch-Site: cross-site,
        // answers 404, not 403 cross_origin.
        const { db, server, o1, t1, c1 } = await startClinic(defer, "t2");
        const rowsBefore = await events(db);

        const cross = await get(server, EXPORT, o1, { "Sec-Fetch-Site": "cross-site" });
        expect(
          { status: cross.status, body: cross.text, "Cache-Control": cross.headers.get("cache-control") },
          `GET ${EXPORT} as o1 with Sec-Fetch-Site: cross-site`,
        ).toEqual({ status: 403, body: '{"error":"cross_origin"}', "Cache-Control": "no-store" });

        const s = steps();
        const sameSite = await get(server, EXPORT, o1, { "Sec-Fetch-Site": "same-site" });
        const crossNoCookie = await get(server, EXPORT, null, { "Sec-Fetch-Site": "cross-site" });
        const noCookie = await get(server, EXPORT, null);
        const therapist = await get(server, EXPORT, t1);
        const crossOrigin = { status: 403, body: '{"error":"cross_origin"}', "Cache-Control": "no-store" };
        const header = (a: Answer) => ({ status: a.status, body: a.text, "Cache-Control": a.headers.get("cache-control") });
        s.note("o1, Sec-Fetch-Site: same-site", header(sameSite), crossOrigin);
        s.note("no cookie, Sec-Fetch-Site: cross-site (the check comes before the 401)", header(crossNoCookie), crossOrigin);
        s.note("the planted c1 strings found in the refused bodies", found(cross.text + sameSite.text + crossNoCookie.text, C1_PLANTED), []);
        s.note("no cookie", shape(noCookie), refusal(401, "signed_out"));
        s.note("t1", shape(therapist), refusal(403, "forbidden"));
        s.note("the audit rows after the refusals", await events(db), rowsBefore);

        // The same request from the same origin, or with no header, passes.
        const sameOrigin = await get(server, EXPORT, o1, { "Sec-Fetch-Site": "same-origin" });
        s.note("o1, Sec-Fetch-Site: same-origin: the status", sameOrigin.status, 200);
        s.note("o1, Sec-Fetch-Site: same-origin: the body equals EXPECTED_C1", minusExportedAt(sameOrigin), c1);
        const none = await get(server, EXPORT, o1, { "Sec-Fetch-Site": "none" });
        s.note("o1, Sec-Fetch-Site: none: the status", none.status, 200);
        s.note("o1, Sec-Fetch-Site: none: the body equals EXPECTED_C1", minusExportedAt(none), c1);

        // A request parameter never picks the clinic.
        const picked = await get(server, `${EXPORT}?clinicId=c2&clinic=c2`, o1);
        s.note("o1 with ?clinicId=c2&clinic=c2: the status", picked.status, 200);
        s.note("o1 with ?clinicId=c2&clinic=c2: the body equals EXPECTED_C1", minusExportedAt(picked), c1);
        s.note("o1 with ?clinicId=c2&clinic=c2: C2-MARKER found in the body", found(picked.text, ["C2-MARKER", TOK_C2]), []);
        s.verify("T2");
      }),
    ONE_SERVER_MS,
  );

  it(
    "T3: each export writes one clinic_exported row per patient of the clinic, in ascending patient id, none for another clinic or an empty clinic, and the rows show in the patient's audit view",
    () =>
      withCleanup(async (defer) => {
        // D8, D12. On main the first export answers 404, not 200.
        const { db, server, o1, o1Id, c1 } = await startClinic(defer, "t3");
        const base = await lastId(db);

        const from = await dbClock(db);
        const first = await get(server, EXPORT, o1);
        const to = await dbClock(db);
        expect(first.status, `GET ${EXPORT} as o1: ${JSON.stringify(told(first))}`).toBe(200);

        const s = steps();
        const both = [exported("c1", o1Id, "p1"), exported("c1", o1Id, "p2")];
        s.note("the first export's body equals EXPECTED_C1", minusExportedAt(first), c1);
        s.note(
          "the rows the first export wrote",
          await addedSince(db, base, from, to),
          { rows: both, "rows with at between the two clock readings": 2 },
        );

        const afterFirst = await lastId(db);
        const second = await get(server, EXPORT, o1);
        s.note("the second export's status", second.status, 200);
        s.note("the rows the second export wrote: the same two again", await newRows(db, afterFirst), both);
        s.note("every row of c2", (await events(db) as EventRow[]).filter((r) => r[0] === "c2"), []);

        // The rows show in the patient's audit view, under the view's own row.
        const view = await get(server, "/api/patients/p1/audit", o1);
        const entries = (view.json as { entries?: Row[] } | undefined)?.entries ?? [];
        const entryAt = async (kind: string) =>
          (
            await db.query(
              `SELECT to_char(e.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at FROM audit_events e
               WHERE e.kind = $1 AND e.patient_id = 'p1' ORDER BY e.at DESC, e.id DESC LIMIT 1`,
              [kind],
            )
          )[0]?.at;
        s.note("p1's audit view: the status", view.status, 200);
        s.note(
          "p1's audit view: entries[0] is the view's own audit_opened",
          entries[0],
          { at: await entryAt("audit_opened"), kind: "audit_opened", staffId: o1Id, staffName: SIGNED_IN_NAME, sessionId: null, sessionDate: null },
        );
        s.note(
          "p1's audit view: entries[1] is the latest clinic_exported",
          entries[1],
          { at: await entryAt("clinic_exported"), kind: "clinic_exported", staffId: o1Id, staffName: SIGNED_IN_NAME, sessionId: null, sessionDate: null },
        );

        // A clinic with no patients: 200, every array empty but staff, and no row.
        const o3 = await signIn(server.base, db, { clinicId: "c3", role: "owner" });
        const mark = await lastId(db);
        const empty = await get(server, EXPORT, o3.cookie);
        s.note("c3 (owner, no patients): the status", empty.status, 200);
        s.note("c3: the body minus exportedAt equals the empty export", minusExportedAt(empty), c3Expected(o3.staffId));
        s.note("c3: the rows it wrote", await newRows(db, mark), []);
        s.verify("T3");
      }),
    ONE_SERVER_MS,
  );

  it(
    "T4: an export that can't be recorded is refused whole with 503 access_not_recorded: no data, no row, a log line with the SQLSTATE and no patient, and no partial set of rows kept",
    () =>
      withCleanup(async (defer) => {
        // D8. On main (a) answers 404, not 503.
        const { db, server, o1, o1Id, c1 } = await startClinic(defer, "t4");
        const base = await lastId(db);
        const rowsBefore = await events(db);

        // (a) INSERT revoked from mada_app.
        await db.query(`REVOKE INSERT ON audit_events FROM mada_app`);
        defer(() => db.query(`GRANT INSERT ON audit_events TO mada_app`).catch(() => {}));
        const a = await get(server, EXPORT, o1);
        expect(shape(a), "(a) GET /api/export with INSERT revoked").toEqual(refusal(503, "access_not_recorded"));

        const s = steps();
        s.note("(a) the planted c1 strings found in the body", found(a.text, [...C1_PLANTED, TOK_A, TOK_B, TOK_L]), []);
        s.note("(a) the audit rows", await events(db), rowsBefore);
        const line = await logLine(() => server.log(), "[access] audit_events insert failed: 42501");
        s.note("(a) the log line", line === null ? null : line.trim().endsWith("[access] audit_events insert failed: 42501"), true);
        s.note("(a) the planted c1 strings found in the server log", found(server.log(), [...C1_PLANTED, TOK_A, TOK_B, TOK_L]), []);

        // (b) The grant is back; a trigger refuses p2's row, so p1's row is written and then undone.
        await db.query(`GRANT INSERT ON audit_events TO mada_app`);
        await db.query(`CREATE FUNCTION export_refuse_p2() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF NEW.patient_id = 'p2' THEN RAISE EXCEPTION 'refused' USING ERRCODE = '23514'; END IF;
            RETURN NEW;
          END $$`);
        await db.query(`CREATE TRIGGER export_refuse_p2 BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION export_refuse_p2()`);
        defer(async () => {
          await db.query(`DROP TRIGGER IF EXISTS export_refuse_p2 ON audit_events`).catch(() => {});
          await db.query(`DROP FUNCTION IF EXISTS export_refuse_p2()`).catch(() => {});
        });
        const b = await get(server, EXPORT, o1);
        s.note("(b) the second patient's row refused", shape(b), refusal(503, "access_not_recorded"));
        s.note("(b) the planted c1 strings found in the body", found(b.text, [...C1_PLANTED, TOK_A, TOK_B, TOK_L]), []);
        s.note("(b) the new audit rows: p1's was rolled back", await newRows(db, base), []);

        // (c) The trigger is gone: the export works and writes its two rows.
        await db.query(`DROP TRIGGER export_refuse_p2 ON audit_events`);
        await db.query(`DROP FUNCTION export_refuse_p2()`);
        const c = await get(server, EXPORT, o1);
        s.note("(c) the status", c.status, 200);
        s.note("(c) the body minus exportedAt equals EXPECTED_C1", minusExportedAt(c), c1);
        s.note("(c) the new audit rows", await newRows(db, base), [exported("c1", o1Id, "p1"), exported("c1", o1Id, "p2")]);
        s.verify("T4");
      }),
    ONE_SERVER_MS,
  );

  it(
    "T5: the export works in every subscription status, read-only included, and with no subscription row, and a therapist is still refused",
    () =>
      withCleanup(async (defer) => {
        // D1: classified `read` (#131 D11); the handler never reads the status.
        // On main the first export, in read_only, answers 404, not 200.
        const { db, server, o1, t1, o1Id, c1 } = await startClinic(defer, "t5");
        await flip(db, "c1", "read_only");
        let mark = await lastId(db);
        const first = await get(server, EXPORT, o1);
        expect(first.status, `GET ${EXPORT} as o1 with c1 read_only: ${JSON.stringify(told(first))}`).toBe(200);

        const s = steps();
        const both = [exported("c1", o1Id, "p1"), exported("c1", o1Id, "p2")];
        s.note("read_only: the body minus exportedAt equals EXPECTED_C1", minusExportedAt(first), c1);
        s.note("read_only: its two rows", await newRows(db, mark), both);
        s.note("read_only: t1", shape(await get(server, EXPORT, t1)), refusal(403, "forbidden"));

        await db.query(
          `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats,
                             report_allowance_per_seat, features, active, public, created_at)
           VALUES ('clinic', 1, 'خطة', 'Plan', 2000, 2, 50, NULL, '{impact_dashboard}'::text[], true, true, $1)`,
          [CREATED_AT],
        );
        // past_due and active need a plan: subscriptions_paid_plan_check refuses them without one.
        const PAID = `, plan_code = 'clinic', plan_version = 1, current_period_end = current_period_start + interval '30 days'`;
        const statuses: [string, string][] = [
          ["cancelled", ""],
          ["trialing", ""],
          ["active", PAID],
          ["past_due", PAID],
          ["comped", ""],
        ];
        for (const [status, extra] of statuses) {
          await flip(db, "c1", status, extra);
          mark = await lastId(db);
          const a = await get(server, EXPORT, o1);
          s.note(`${status}: the status`, a.status, 200);
          s.note(`${status}: the body minus exportedAt equals EXPECTED_C1`, minusExportedAt(a), c1);
          s.note(`${status}: its two rows`, await newRows(db, mark), both);
        }

        // No subscription row at all.
        await db.query(`ALTER TABLE subscriptions DISABLE TRIGGER subscriptions_no_delete`);
        await db.query(`DELETE FROM subscriptions WHERE clinic_id = 'c1'`);
        mark = await lastId(db);
        const none = await get(server, EXPORT, o1);
        s.note("no subscription row: the status", none.status, 200);
        s.note("no subscription row: the body minus exportedAt equals EXPECTED_C1", minusExportedAt(none), c1);
        s.note("no subscription row: its two rows", await newRows(db, mark), both);
        s.verify("T5");
      }),
    ONE_SERVER_MS,
  );

  it(
    "T6: the export is one snapshot: a patient and a session committed while it is running are in neither its data nor its audit rows",
    () =>
      withCleanup(async (defer) => {
        // D7. On main the control export answers 404, not 200.
        const { db, server, o1, o1Id, c1 } = await startClinic(defer, "t6");

        const control = await get(server, EXPORT, o1);
        expect(control.status, `control GET ${EXPORT} as o1: ${JSON.stringify(told(control))}`).toBe(200);

        // A transaction as admin that holds ACCESS EXCLUSIVE on sessions, released in a cleanup even on failure.
        const lock = new pg.Client({ connectionString: db.ownerUrl });
        await lock.connect();
        defer(async () => {
          await lock.query("ROLLBACK").catch(() => {});
          await lock.end().catch(() => {});
        });
        await lock.query("BEGIN");
        await lock.query("LOCK TABLE sessions IN ACCESS EXCLUSIVE MODE");

        const mark = await lastId(db);
        // Started, not awaited: it blocks on the first read of sessions.
        const pending = get(server, EXPORT, o1);
        pending.catch(() => {});

        // Wait until an app-role backend waits for the lock.
        const deadline = Date.now() + 20_000;
        for (;;) {
          const waiting = await db.query(
            `SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
             WHERE l.locktype = 'relation' AND NOT l.granted
               AND l.relation = 'sessions'::regclass
               AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
               AND a.usename = 'mada_app'`,
          );
          if ((waiting[0].n as number) > 0) break;
          if (Date.now() > deadline) throw new Error("T6: no mada_app backend waited for the lock on sessions within 20 s");
          await sleep(50);
        }

        // A patient and a session, committed while the export waits.
        await lock.query(
          `INSERT INTO patients(id, name, "caseKey", "createdAt", clinic_id) VALUES ('P9', $1, 'back', $2, 'c1')`,
          [P9_NAME, CREATED_AT],
        );
        await lock.query(
          `INSERT INTO sessions(id, "patientId", status, date, "handoutToken", "createdAt", "updatedAt", clinic_id)
           VALUES ('S9', 'P9', 'draft', '2026-12-02', $1, $2, $2, 'c1')`,
          [TOK_S9, CREATED_AT],
        );
        await lock.query("COMMIT");

        const answer = await pending;
        const s = steps();
        s.note("the export's status", answer.status, 200);
        s.note("the body minus exportedAt equals EXPECTED_C1: neither P9 nor S9", minusExportedAt(answer), c1);
        s.note("P9, S9, S9's token and P9's name found in the body", found(answer.text, ['"P9"', '"S9"', TOK_S9, P9_NAME]), []);
        s.note("the new audit rows name exactly the exported patients", await newRows(db, mark), [exported("c1", o1Id, "p1"), exported("c1", o1Id, "p2")]);
        s.verify("T6");
      }),
    ONE_SERVER_MS,
  );

  it(
    "T7: 0020_audit_export.sql applies under a BYPASSRLS owner that isn't a superuser to a database that already has audit rows of all nine kinds, changes no row, allows clinic_exported with no session and nothing else new, and changes nothing but the two CHECK constraints",
    () =>
      withCleanup(async (defer) => {
        // The upgrade path (D9). No server; AV7's pattern. On main the
        // 0001–0019 control passes, then reading
        // migrations/0020_audit_export.sql gives ENOENT, not "applied".
        const o = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
        expect(await applyEach(o.url, BEFORE_0020), `control: 0001–0019 as ${o.role}`).toEqual(applied(BEFORE_0020));

        // 1. As admin: c2, an owner, a patient and a session in each clinic
        // (c1 exists from 0002), and one row of each of the nine kinds in each.
        const NINE: [kind: string, withSession: boolean][] = [
          ["patient_opened", false],
          ["session_opened", true],
          ["patient_created", false],
          ["diagnosis_changed", true],
          ["report_changed", true],
          ["report_sealed", true],
          ["report_unsealed", true],
          ["session_finished", true],
          ["audit_opened", false],
        ];
        await o.db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('c2', $1, $2)`, [C2_NAME, CREATED_AT]);
        for (const clinic of ["c1", "c2"]) {
          const [staff, patient, sess] = [`o-${clinic}`, `p-${clinic}`, `s-${clinic}`];
          await o.db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, 'حساب قائم', NULL, $2, $3)`, [staff, `${staff}@t7.test`, CREATED_AT]);
          await o.db.query(`INSERT INTO memberships(staff_id, clinic_id, role, "createdAt") VALUES ($1, $2, 'owner', $3)`, [staff, clinic, CREATED_AT]);
          await o.db.query(`INSERT INTO patients(id, name, "caseKey", "createdAt", clinic_id) VALUES ($1, 'مريض قائم', 'back', $2, $3)`, [patient, CREATED_AT, clinic]);
          await o.db.query(
            `INSERT INTO sessions(id, "patientId", status, date, "handoutToken", "createdAt", "updatedAt", clinic_id, staff_id)
             VALUES ($1, $2, 'draft', '2026-12-01', $3, $4, $4, $5, $6)`,
            [sess, patient, `tok_t7_${sess}`, CREATED_AT, clinic, staff],
          );
          for (const [kind, withSession] of NINE) {
            await o.db.query(INSERT_EVENT, [clinic, staff, patient, kind, withSession ? sess : null]);
          }
        }

        const columns = () =>
          o.db.query(
            `SELECT attname AS name, format_type(atttypid, atttypmod) AS type, attnotnull AS "notNull"
             FROM pg_attribute WHERE attrelid = 'public.audit_events'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`,
          );
        const constraintNames = async () =>
          (await o.db.query(`SELECT conname FROM pg_constraint WHERE conrelid = 'public.audit_events'::regclass ORDER BY conname`)).map((r) => r.conname as string);
        const before = await snapshotRows(o.db);
        const columnsBefore = await columns();
        const namesBefore = await constraintNames();
        expect(before.audit_events?.length, "setup: eighteen audit rows").toBe(18);

        // 2. 0020, as the owner.
        expect(await applyEach(o.url, [MIGRATION]), `${MIGRATION} as ${o.role}`).toEqual(applied([MIGRATION]));

        const s = steps();
        s.note("2. every table's rows after 0020: unchanged", await snapshotRows(o.db), before);
        s.note("2. audit_events' columns: unchanged", await columns(), columnsBefore);
        s.note("2. audit_events' constraint names: unchanged", await constraintNames(), namesBefore);
        s.note(
          "2. the two CHECK constraints: 0016's, each array ending with 'clinic_exported'::text",
          await o.db.query(
            `SELECT conname, pg_get_constraintdef(oid) AS def, convalidated AS validated
             FROM pg_constraint WHERE conrelid = 'public.audit_events'::regclass AND contype = 'c' ORDER BY conname`,
          ),
          [
            {
              conname: "audit_events_kind_check",
              def: "CHECK ((kind = ANY (ARRAY['patient_opened'::text, 'session_opened'::text, 'patient_created'::text, 'diagnosis_changed'::text, 'report_changed'::text, 'report_sealed'::text, 'report_unsealed'::text, 'session_finished'::text, 'audit_opened'::text, 'clinic_exported'::text])))",
              validated: true,
            },
            {
              conname: "audit_events_session_check",
              def: "CHECK (((kind = ANY (ARRAY['patient_opened'::text, 'patient_created'::text, 'audit_opened'::text, 'clinic_exported'::text])) = (session_id IS NULL)))",
              validated: true,
            },
          ],
        );
        s.note(
          "2. the patient index",
          (await o.db.query(`SELECT pg_get_indexdef('public.audit_events_patient_idx'::regclass) AS def`).catch((e: PgErr) => [{ def: `${e.code} ${e.message}` }]))[0]?.def,
          "CREATE INDEX audit_events_patient_idx ON public.audit_events USING btree (patient_id, clinic_id, at)",
        );
        const held: Record<string, unknown> = {};
        for (const privilege of ["INSERT", "SELECT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
          held[privilege] = (await o.db.query(`SELECT has_table_privilege('mada_app', 'public.audit_events', $1) AS has`, [privilege]))[0].has;
        }
        s.note("2. mada_app's privileges on audit_events", held, {
          INSERT: true,
          SELECT: true,
          UPDATE: false,
          DELETE: false,
          TRUNCATE: false,
          REFERENCES: false,
          TRIGGER: false,
        });
        s.note(
          "2. its policies",
          await o.db.query(
            `SELECT policyname, permissive, cmd, qual, with_check FROM pg_policies
             WHERE schemaname = 'public' AND tablename = 'audit_events' ORDER BY policyname`,
          ),
          [
            {
              policyname: "clinic_isolation",
              permissive: "PERMISSIVE",
              cmd: "ALL",
              qual: "(clinic_id = current_setting('app.clinic_id'::text, true))",
              with_check: "(clinic_id = current_setting('app.clinic_id'::text, true))",
            },
          ],
        );

        // 3. As mada_app in c1.
        const inC1 = async (statement: Statement) => outcomeOf(await asApp(o.db, "c1", [statement]));
        s.note("3. c1 context: a clinic_exported row with no session", await inC1(insertEvent(["c1", "o-c1", "p-c1", "clinic_exported", null])), "ok");
        s.note(
          "3. c1 context: a clinic_exported row with session s-c1",
          await inC1(insertEvent(["c1", "o-c1", "p-c1", "clinic_exported", "s-c1"])),
          "23514 audit_events_session_check",
        );
        s.note(
          "3. c1 context: kind clinic_downloaded with session s-c1",
          await inC1(insertEvent(["c1", "o-c1", "p-c1", "clinic_downloaded", "s-c1"])),
          "23514 audit_events_kind_check",
        );
        s.verify("T7, after 0020");
      }),
    NO_SERVER_MS,
  );
});
