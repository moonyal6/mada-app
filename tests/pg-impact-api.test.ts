import pg from "pg";
import { describe, expect, it } from "vitest";
import {
  SERVER_START_MS,
  UNKNOWN_SESSION_COOKIE,
  migrate,
  request,
  signIn,
  withServerOnFreshDb,
  type Server,
  type TestDb,
} from "./pg/harness.mjs";

// T1-T11 of #275 (Calculate the impact numbers), part 275-0: GET /api/impact
// through `next start` on a fresh database, written before the implementation,
// in a separate session, from the approved spec (v2). PR 275-0 ships them with
// no app code, so T1-T10 are red on main by design, until 275a merges: the
// route does not exist, so every request to it is 404. T11 guards the
// follow-up screen's 7-day window: green on main, and it must stay green.
//
// Each test starts its own server on a fresh database (`withServerOnFreshDb`).
// The clinics, patients, sessions and their logs are inserted as admin with
// SQL, in clinics of their own (not c1, which carries the demo seed). The
// tests import no app code: everything goes through HTTP or SQL.

const TIMEOUT = SERVER_START_MS + 120_000;

type Ctx = { db: TestDb; server: Server; defer: (cleanup: () => unknown) => void };
type Answer = { status: number; body: unknown; text: string; cacheControl: string };

const SIGNED_OUT_BODY = { error: "signed_out" };
const FORBIDDEN_BODY = { error: "forbidden" };
const INVALID_PERIOD_BODY = { error: "invalid_period", message: "اختر فترة صحيحة لا تتجاوز اليوم ولا تزيد على ٣٦٦ يوماً." };
const NOT_ENOUGH = { status: "not_enough_data" };

/** Period P of the spec. */
const P = { from: "2026-03-01", to: "2026-03-10" };

/* ─── Requests ─────────────────────────────────────────────────────────── */

async function get(server: Server, path: string, cookie?: string): Promise<Answer> {
  const res = await fetch(server.base + path, {
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
    headers: cookie === undefined ? {} : { cookie },
  });
  const text = await res.text();
  const json = (res.headers.get("content-type") ?? "").includes("application/json");
  return { status: res.status, body: json ? JSON.parse(text) : text, text, cacheControl: res.headers.get("cache-control") ?? "" };
}

const impactPath = (from: string, to: string) => `/api/impact?from=${from}&to=${to}`;

/** GET /api/impact for a period, which must answer 200. The body. */
async function impact(server: Server, cookie: string, period: { from: string; to: string } = P): Promise<unknown> {
  const res = await get(server, impactPath(period.from, period.to), cookie);
  expect(res.status, `GET ${impactPath(period.from, period.to)}: ${res.text.slice(0, 200)}`).toBe(200);
  return res.body;
}

/** The status, body and no-store of an answer, for one comparison. */
const told = (a: Answer) => ({ status: a.status, body: a.body, noStore: a.cacheControl.includes("no-store") });

/* ─── Seeding, as admin ────────────────────────────────────────────────── */

async function addClinic(db: TestDb, id: string): Promise<void> {
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [id, `عيادة ${id}`, new Date().toISOString()]);
}

/** A new clinic with a signed-in owner. The cookie and the owner's account id. */
async function clinicAndOwner({ db, server }: Ctx, id: string): Promise<{ cookie: string; staffId: string }> {
  await migrate(server.base);
  await addClinic(db, id);
  return signIn(server.base, db, { clinicId: id, role: "owner" });
}

type PatientSeed = { id: string; name: string; phone?: string; fileNo?: string };

async function addPatient(db: TestDb, clinic: string, p: PatientSeed): Promise<void> {
  await db.query(
    `INSERT INTO patients(id, name, phone, "fileNo", "caseKey", status, "createdAt", clinic_id)
     VALUES ($1, $2, $3, $4, 'back', 'نشط', '2026-01-01T09:00:00.000Z', $5)`,
    [p.id, p.name, p.phone ?? "", p.fileNo ?? "", clinic],
  );
}

type SessionSeed = {
  id: string;
  patientId: string;
  /** null is a draft. */
  finishedAt: string | null;
  createdAt?: string;
  exercises: number;
  token?: string;
  therapistName?: string;
  staffId?: string | null;
};

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** A session. Unless given, "createdAt" is an hour before "finishedAt", so the two orders agree. */
async function addSession(db: TestDb, clinic: string, s: SessionSeed): Promise<void> {
  const selected: Record<string, unknown> = {};
  for (let i = 0; i < s.exercises; i++) selected[`ex${i}`] = { sets: 1 };
  const createdAt = s.createdAt ?? new Date(Date.parse(s.finishedAt as string) - HOUR_MS).toISOString();
  await db.query(
    `INSERT INTO sessions(id, "patientId", status, "therapistName", date, selected, "handoutToken", "createdAt", "updatedAt", "finishedAt", clinic_id, staff_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9, $10, $11)`,
    [
      s.id,
      s.patientId,
      s.finishedAt === null ? "draft" : "final",
      s.therapistName ?? "معالج",
      (s.finishedAt ?? createdAt).slice(0, 10),
      JSON.stringify(selected),
      s.token ?? `tok_${s.id}`,
      createdAt,
      s.finishedAt,
      clinic,
      s.staffId ?? null,
    ],
  );
}

/** One adherence cell. `day` is YYYY-MM-DD. */
async function addTick(db: TestDb, clinic: string, sessionId: string, day: string, exIdx: number, done = 1): Promise<void> {
  await db.query(`INSERT INTO adherence("sessionId", day, "exIdx", done, "updatedAt", clinic_id) VALUES ($1, $2, $3, $4, $5, $6)`, [
    sessionId,
    day,
    exIdx,
    done,
    `${day}T12:00:00.000Z`,
    clinic,
  ]);
}

async function addPain(db: TestDb, clinic: string, sessionId: string, day: string, pain: number, updatedAt = `${day}T12:00:00.000Z`): Promise<void> {
  await db.query(`INSERT INTO pain_logs("sessionId", day, pain, "updatedAt", clinic_id) VALUES ($1, $2, $3, $4, $5)`, [
    sessionId,
    day,
    pain,
    updatedAt,
    clinic,
  ]);
}

/* ─── Fixture F ────────────────────────────────────────────────────────── */

type Naming = {
  patient: (key: string) => PatientSeed;
  sessionId: (key: string) => string;
  token?: (key: string) => string;
  therapistName?: string;
  staffId?: string;
};

const plainNaming = (clinic: string): Naming => ({
  patient: (k) => ({ id: `${clinic}_${k}`, name: `مريض ${k}` }),
  sessionId: (k) => `${clinic}_${k}`,
});

/** Fixture F of the spec, in one clinic. */
async function seedF(db: TestDb, clinic: string, naming: Naming = plainNaming(clinic)): Promise<void> {
  const pid = (k: string) => naming.patient(k).id;
  const sid = naming.sessionId;
  for (const k of ["P1", "P2", "P3", "P4", "P5", "P6", "P7"]) await addPatient(db, clinic, naming.patient(k));

  const session = (key: string, patient: string, finishedAt: string | null, exercises: number, createdAt?: string) =>
    addSession(db, clinic, {
      id: sid(key),
      patientId: pid(patient),
      finishedAt,
      exercises,
      createdAt,
      token: naming.token?.(key),
      therapistName: naming.therapistName,
      staffId: naming.staffId,
    });
  await session("S1", "P1", "2026-02-28T21:00:00.000Z", 2);
  await session("S1b", "P1", "2026-03-04T09:00:00.000Z", 0);
  await session("S2", "P2", "2026-03-10T20:59:59.999Z", 4);
  await session("S3", "P3", "2026-03-05T09:00:00.000Z", 3);
  await session("S4", "P4", "2026-02-10T09:00:00.000Z", 1);
  await session("S4b", "P4", "2026-03-07T09:00:00.000Z", 2);
  await session("S5", "P5", "2026-03-02T09:00:00.000Z", 0);
  await session("S6", "P6", "2026-03-03T09:00:00.000Z", 1);
  await session("SD", "P6", null, 2, "2026-03-03T10:00:00.000Z");
  await session("S7a", "P7", "2026-02-28T20:59:59.999Z", 0);
  await session("S7b", "P7", "2026-03-10T21:00:00.000Z", 2);

  const tick = (key: string, day: string, exIdx: number, done = 1) => addTick(db, clinic, sid(key), `2026-${day}`, exIdx, done);
  const pain = (key: string, day: string, value: number, at?: string) => addPain(db, clinic, sid(key), `2026-${day}`, value, at);

  for (const day of ["03-01", "03-02", "03-03", "03-04", "03-05"]) {
    await tick("S1", day, 0);
    await tick("S1", day, 1);
  }
  await tick("S1", "03-06", 0, 0);
  await tick("S1", "03-11", 0);
  await pain("S1", "03-01", 8);
  await pain("S1", "03-05", 6);
  await pain("S1", "03-10", 3);
  await pain("S1", "03-11", 10);

  await tick("S2", "03-10", 0);
  await tick("S2", "03-10", 1);
  await pain("S2", "03-10", 5);

  await tick("S3", "03-04", 0);
  await tick("S3", "03-06", 0, 0); // undone: S3 is still not "used"
  await tick("S3", "03-11", 0);
  await pain("S3", "03-04", 9);
  await pain("S3", "03-11", 1);

  for (const day of ["02-28", "03-02", "03-03", "03-08"]) await tick("S4", day, 0);
  await tick("S4b", "03-07", 0);
  await tick("S4b", "03-07", 1);
  // The later reading of 03-09 goes in first: "updatedAt" decides, not the row order.
  await pain("S4b", "03-09", 7, "2026-03-09T11:00:00.000Z");
  await pain("S4", "02-28", 10);
  await pain("S4", "03-02", 4);
  await pain("S4", "03-09", 2, "2026-03-09T10:00:00.000Z");

  await pain("S5", "03-02", 5);
  await pain("S5", "03-04", 5);

  await pain("S6", "03-03", 6);
  await pain("S6", "03-06", 4);
  await tick("SD", "03-08", 0);
  await tick("SD", "03-08", 1);
  await pain("SD", "03-08", 10);
}

/** What T2 adds to F: two readings for S3. */
async function addS3Pain(db: TestDb, clinic: string, sessionId: string): Promise<void> {
  await addPain(db, clinic, sessionId, "2026-03-06", 2);
  await addPain(db, clinic, sessionId, "2026-03-08", 3);
}

/** The answer on F over P: the spec's response example. */
const F_ANSWER = {
  period: P,
  minPatients: 5,
  sessionsDocumented: { status: "ok", sessions: 7, patients: 6 },
  handoutsUsed: { status: "ok", percent: 80, used: 4, sessions: 5, patients: 5 },
  adherence: { status: "ok", percent: 25, checked: 16, expected: 64, patients: 5 },
  painChange: NOT_ENOUGH,
};

/** The answer on F with T2's readings: all four numbers are `ok`. */
const F_T2_ANSWER = {
  ...F_ANSWER,
  handoutsUsed: { status: "ok", percent: 100, used: 5, sessions: 5, patients: 5 },
  painChange: { status: "ok", change: -0.6, patients: 5 },
};

/** Clinic B of the spec: five patients, one 1-exercise session each; only the first ticks 03-05..03-10. */
async function seedB(db: TestDb, clinic: string): Promise<void> {
  for (let i = 1; i <= 5; i++) {
    const id = `${clinic}_p${i}`;
    await addPatient(db, clinic, { id, name: `مريض ب ${i}` });
    await addSession(db, clinic, { id: `s_${id}`, patientId: id, finishedAt: "2026-03-05T09:00:00.000Z", exercises: 1 });
  }
  for (const day of ["05", "06", "07", "08", "09", "10"]) await addTick(db, clinic, `s_${clinic}_p1`, `2026-03-${day}`, 0);
}

/* ─── Days and subscriptions ───────────────────────────────────────────── */

/** The clinicToday() formula, for the instant `ms`. */
function riyadhDay(ms: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}

/** The founder's hand edit as tests/pg-read-only.test.ts does it: cause `founder`, new status with a reason, one transaction as admin. */
async function flip(db: TestDb, clinicId: string, status: string): Promise<void> {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
    await client.query(`UPDATE subscriptions SET status = $1, reason = 'اختبار' WHERE clinic_id = $2`, [status, clinicId]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/** Every row of every table in public, as text. */
async function snapshotRows(db: TestDb): Promise<Record<string, string[]>> {
  const tables = await db.query(
    `SELECT table_name AS name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`,
  );
  const out: Record<string, string[]> = {};
  for (const { name } of tables) {
    out[name as string] = (await db.query(`SELECT t::text AS r FROM "${name as string}" t ORDER BY 1`)).map((r) => r.r as string);
  }
  return out;
}

/** The sorted keys of the answer and of each object in it. */
function keySets(body: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const walk = (v: unknown, at: string) => {
    if (!v || typeof v !== "object") return;
    out[at] = Object.keys(v).sort();
    for (const [k, x] of Object.entries(v)) walk(x, `${at}.${k}`);
  };
  walk(body, "body");
  return out;
}

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("#275 GET /api/impact", () => {
  it(
    "T1: on fixture F, with a second clinic seeded, the body is exactly the spec's example",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const { cookie } = await clinicAndOwner(ctx, "t1a");
        await addClinic(ctx.db, "t1b");
        await seedF(ctx.db, "t1a");
        await seedB(ctx.db, "t1b");

        expect(await impact(ctx.server, cookie)).toStrictEqual(F_ANSWER);
      }),
    TIMEOUT,
  );

  it(
    "T2: with exactly five patients, pain change is -0.6 and a pain-only handout counts as used",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const { cookie } = await clinicAndOwner(ctx, "t2");
        await seedF(ctx.db, "t2");
        await addS3Pain(ctx.db, "t2", "t2_S3");

        expect(await impact(ctx.server, cookie)).toStrictEqual(F_T2_ANSWER);
      }),
    TIMEOUT,
  );

  it(
    "T3: the second clinic's owner gets only its own numbers, and a clinicId parameter changes nothing",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const a = await clinicAndOwner(ctx, "t3a");
        const b = await clinicAndOwner(ctx, "t3b");
        await seedF(ctx.db, "t3a");
        await seedB(ctx.db, "t3b");

        expect(await impact(ctx.server, b.cookie)).toStrictEqual({
          period: P,
          minPatients: 5,
          sessionsDocumented: { status: "ok", sessions: 5, patients: 5 },
          handoutsUsed: { status: "ok", percent: 20, used: 1, sessions: 5, patients: 5 },
          adherence: { status: "ok", percent: 20, checked: 6, expected: 30, patients: 5 },
          painChange: NOT_ENOUGH,
        });

        const plain = await impact(ctx.server, a.cookie);
        const named = await get(ctx.server, `${impactPath(P.from, P.to)}&clinicId=t3b`, a.cookie);
        expect(named.status).toBe(200);
        expect(named.body).toStrictEqual(plain);
        expect(named.body).toStrictEqual(F_ANSWER);
      }),
    TIMEOUT,
  );

  it(
    "T4: with four patients no number is given, and with a fifth all four are",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const { cookie } = await clinicAndOwner(ctx, "t4");
        const addOne = async (i: number) => {
          const id = `t4_p${i}`;
          await addPatient(ctx.db, "t4", { id, name: `مريض ${i}` });
          await addSession(ctx.db, "t4", { id: `t4_s${i}`, patientId: id, finishedAt: "2026-03-05T09:00:00.000Z", exercises: 1 });
          await addTick(ctx.db, "t4", `t4_s${i}`, "2026-03-05", 0);
          await addPain(ctx.db, "t4", `t4_s${i}`, "2026-03-05", 6);
          await addPain(ctx.db, "t4", `t4_s${i}`, "2026-03-07", 4);
        };
        for (let i = 1; i <= 4; i++) await addOne(i);
        await addSession(ctx.db, "t4", { id: "t4_s1x", patientId: "t4_p1", finishedAt: "2026-03-05T08:00:00.000Z", exercises: 1 });

        expect(await impact(ctx.server, cookie)).toStrictEqual({
          period: P,
          minPatients: 5,
          sessionsDocumented: NOT_ENOUGH,
          handoutsUsed: NOT_ENOUGH,
          adherence: NOT_ENOUGH,
          painChange: NOT_ENOUGH,
        });

        await addOne(5);
        expect(await impact(ctx.server, cookie)).toStrictEqual({
          period: P,
          minPatients: 5,
          sessionsDocumented: { status: "ok", sessions: 6, patients: 5 },
          handoutsUsed: { status: "ok", percent: 83, used: 5, sessions: 6, patients: 5 },
          adherence: { status: "ok", percent: 17, checked: 5, expected: 30, patients: 5 },
          painChange: { status: "ok", change: -2, patients: 5 },
        });
      }),
    TIMEOUT,
  );

  it(
    "T5: zero is a number, not missing data",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const { cookie } = await clinicAndOwner(ctx, "t5");
        for (let i = 1; i <= 5; i++) {
          await addPatient(ctx.db, "t5", { id: `t5_p${i}`, name: `مريض ${i}` });
          await addSession(ctx.db, "t5", { id: `t5_s${i}`, patientId: `t5_p${i}`, finishedAt: "2026-03-05T09:00:00.000Z", exercises: 1 });
        }
        const sessionsDocumented = { status: "ok", sessions: 5, patients: 5 };
        const adherence = { status: "ok", percent: 0, checked: 0, expected: 30, patients: 5 };

        expect(await impact(ctx.server, cookie)).toStrictEqual({
          period: P,
          minPatients: 5,
          sessionsDocumented,
          handoutsUsed: { status: "ok", percent: 0, used: 0, sessions: 5, patients: 5 },
          adherence,
          painChange: NOT_ENOUGH,
        });

        for (let i = 1; i <= 5; i++) {
          await addPain(ctx.db, "t5", `t5_s${i}`, "2026-03-05", 5);
          await addPain(ctx.db, "t5", `t5_s${i}`, "2026-03-06", 5);
        }
        expect(await impact(ctx.server, cookie)).toStrictEqual({
          period: P,
          minPatients: 5,
          sessionsDocumented,
          handoutsUsed: { status: "ok", percent: 100, used: 5, sessions: 5, patients: 5 },
          adherence,
          painChange: { status: "ok", change: 0, patients: 5 },
        });
      }),
    TIMEOUT,
  );

  it(
    "T6: a pain change of -2.25 rounds half away from zero to -2.3",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const { cookie } = await clinicAndOwner(ctx, "t6");
        for (let i = 1; i <= 8; i++) {
          await addPatient(ctx.db, "t6", { id: `t6_p${i}`, name: `مريض ${i}` });
          await addSession(ctx.db, "t6", { id: `t6_s${i}`, patientId: `t6_p${i}`, finishedAt: "2026-03-01T09:00:00.000Z", exercises: 0 });
          await addPain(ctx.db, "t6", `t6_s${i}`, "2026-03-01", 8);
          await addPain(ctx.db, "t6", `t6_s${i}`, "2026-03-02", i <= 6 ? 6 : 5);
        }

        expect(await impact(ctx.server, cookie)).toStrictEqual({
          period: P,
          minPatients: 5,
          sessionsDocumented: { status: "ok", sessions: 8, patients: 8 },
          handoutsUsed: NOT_ENOUGH,
          adherence: NOT_ENOUGH,
          painChange: { status: "ok", change: -2.3, patients: 8 },
        });
      }),
    TIMEOUT,
  );

  it(
    "T7: adherence follows the follow-up screen's rule, today and the finish day included",
    () =>
      withServerOnFreshDb(async (ctx) => {
        // The Riyadh day must be the same when the rows are seeded and when the
        // answers arrive, or the days shift. Take it once and re-seed if it changed.
        let last = "";
        for (let attempt = 0; attempt < 2; attempt++) {
          const now = Date.now();
          const today = riyadhDay(now);
          const c = `t7_${attempt}`;
          const { cookie } = await clinicAndOwner(ctx, c);
          const at = (daysAgo: number) => new Date(now - daysAgo * DAY_MS).toISOString();
          // Distinct cells [days ago, exercise]; patient i takes the first i.
          const cells = [
            [0, 0],
            [0, 1],
            [1, 0],
            [1, 1],
            [3, 0],
          ];
          for (let i = 1; i <= 5; i++) {
            await addPatient(ctx.db, c, { id: `${c}_p${i}`, name: `مريض ${i}` });
            await addSession(ctx.db, c, { id: `${c}_s${i}`, patientId: `${c}_p${i}`, createdAt: at(3), finishedAt: at(3), exercises: 2 });
            for (const [daysAgo, exIdx] of cells.slice(0, i)) {
              await addTick(ctx.db, c, `${c}_s${i}`, riyadhDay(now - daysAgo * DAY_MS), exIdx);
            }
          }
          // Created before patient 5's plan, finished after it: "createdAt" orders the plans.
          await addSession(ctx.db, c, { id: `${c}_s5x`, patientId: `${c}_p5`, createdAt: at(4), finishedAt: at(1), exercises: 3 });

          const res = await get(ctx.server, impactPath(riyadhDay(now - 6 * DAY_MS), today), cookie);
          const followup = await request(ctx.server.base, "GET", "/api/followup", { cookie });
          if (riyadhDay(Date.now()) !== today) {
            last = `the Riyadh day changed from ${today} during attempt ${attempt}`;
            continue;
          }
          expect(res.status, res.text.slice(0, 200)).toBe(200);
          const { adherence } = res.body as { adherence: { checked: number; expected: number } };
          expect(adherence).toStrictEqual({ status: "ok", percent: 38, checked: 15, expected: 40, patients: 5 });

          expect(followup.status).toBe(200);
          const rows = followup.body.rows as { adherence: { checked: number; slots: number } }[];
          expect(rows).toHaveLength(5);
          expect(adherence.checked).toBe(rows.reduce((n, r) => n + r.adherence.checked, 0));
          expect(adherence.expected).toBe(rows.reduce((n, r) => n + r.adherence.slots, 0));
          return;
        }
        throw new Error(last);
      }),
    TIMEOUT,
  );

  it(
    "T8: a bad period is 400 invalid_period with no-store; 366 days and a single day are accepted",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const { cookie } = await clinicAndOwner(ctx, "t8");
        await seedF(ctx.db, "t8");

        const today = riyadhDay(Date.now());
        const tomorrow = riyadhDay(Date.now() + DAY_MS);
        const bad = [
          "",
          "?from=2026-03-01",
          "?to=2026-03-10",
          ...["2026-3-1", "2026-02-30", "2026-13-01", "abc", ""].flatMap((v) => [
            `?from=${v}&to=2026-03-10`,
            `?from=2026-01-01&to=${v}`,
          ]),
          "?from=2026-03-10&to=2026-03-09",
          `?from=${today}&to=${tomorrow}`,
          "?from=2025-01-01&to=2026-01-02",
        ];
        const got: Record<string, unknown> = {};
        for (const query of bad) got[query] = told(await get(ctx.server, `/api/impact${query}`, cookie));
        const want = { status: 400, body: INVALID_PERIOD_BODY, noStore: true };
        expect(got).toStrictEqual(Object.fromEntries(bad.map((q) => [q, want])));

        for (const [from, to] of [
          ["2025-01-01", "2026-01-01"],
          ["2026-01-15", "2026-01-15"],
        ]) {
          const res = await get(ctx.server, impactPath(from, to), cookie);
          expect(res.status, `${from}..${to}: ${res.text.slice(0, 200)}`).toBe(200);
        }

        const oneDay = { from: "2026-03-10", to: "2026-03-10" };
        expect(await impact(ctx.server, cookie, oneDay)).toStrictEqual({
          period: oneDay,
          minPatients: 5,
          sessionsDocumented: NOT_ENOUGH,
          handoutsUsed: NOT_ENOUGH,
          adherence: { status: "ok", percent: 17, checked: 2, expected: 12, patients: 5 },
          painChange: NOT_ENOUGH,
        });
      }),
    TIMEOUT,
  );

  it(
    "T9: signed out is 401, a therapist 403, and the owner of a read-only clinic gets the same numbers, all no-store",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const { cookie } = await clinicAndOwner(ctx, "t9");
        await seedF(ctx.db, "t9");
        const therapist = await signIn(ctx.server.base, ctx.db, { clinicId: "t9", role: "therapist" });
        const second = await signIn(ctx.server.base, ctx.db, { clinicId: "t9", role: "owner" });
        const before = await get(ctx.server, "/api/auth/session", second.cookie);
        expect(before.status, "the second owner is signed in before the deactivation").toBe(200);
        await ctx.db.query(`UPDATE memberships SET deactivated_at = now() WHERE staff_id = $1`, [second.staffId]);

        const good = impactPath(P.from, P.to);
        const badPeriod = impactPath("abc", P.to);
        const signedOut = { status: 401, body: SIGNED_OUT_BODY, noStore: true };
        const forbidden = { status: 403, body: FORBIDDEN_BODY, noStore: true };
        expect({
          "no cookie": told(await get(ctx.server, good)),
          "unknown cookie": told(await get(ctx.server, good, UNKNOWN_SESSION_COOKIE)),
          "deactivated owner": told(await get(ctx.server, good, second.cookie)),
          "therapist, good period": told(await get(ctx.server, good, therapist.cookie)),
          "therapist, bad period": told(await get(ctx.server, badPeriod, therapist.cookie)),
          "owner, active": told(await get(ctx.server, good, cookie)),
        }).toStrictEqual({
          "no cookie": signedOut,
          "unknown cookie": signedOut,
          "deactivated owner": signedOut,
          "therapist, good period": forbidden,
          "therapist, bad period": forbidden,
          "owner, active": { status: 200, body: F_ANSWER, noStore: true },
        });

        await flip(ctx.db, "t9", "read_only");
        const status = await ctx.db.query(`SELECT status FROM subscriptions WHERE clinic_id = 't9'`);
        expect(status).toEqual([{ status: "read_only" }]);
        expect(told(await get(ctx.server, good, cookie))).toStrictEqual({ status: 200, body: F_ANSWER, noStore: true });
      }),
    TIMEOUT,
  );

  it(
    "T10: the answer carries no identifier and no extra key, and the request writes nothing",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const clinic = "zzclinic_impact_a";
        const other = "zzclinic_impact_b";
        const owner = await clinicAndOwner(ctx, clinic);
        await addClinic(ctx.db, other);
        await seedB(ctx.db, other);
        const therapist = await signIn(ctx.server.base, ctx.db, { clinicId: clinic, role: "therapist" });
        const therapistName = "معالج-مزروع-فريد";
        await ctx.db.query(`UPDATE staff SET name = $1 WHERE id = $2`, [therapistName, therapist.staffId]);

        const patientKeys = ["P1", "P2", "P3", "P4", "P5", "P6", "P7"];
        const sessionKeys = ["S1", "S1b", "S2", "S3", "S4", "S4b", "S5", "S6", "SD", "S7a", "S7b"];
        const naming: Naming = {
          patient: (k) => ({ id: `zzpat_${k}`, name: `مريض-مزروع-${k}`, phone: `+96650999000${k.slice(1)}`, fileNo: `ZZFILE-${k}` }),
          sessionId: (k) => `zzses_${k}`,
          token: (k) => `zztok_${k}`,
          therapistName,
          staffId: therapist.staffId,
        };
        await seedF(ctx.db, clinic, naming);
        await addS3Pain(ctx.db, clinic, naming.sessionId("S3"));

        const rowsBefore = await snapshotRows(ctx.db);
        const res = await get(ctx.server, impactPath(P.from, P.to), owner.cookie);
        const rowsAfter = await snapshotRows(ctx.db);

        expect(res.status, res.text.slice(0, 200)).toBe(200);
        expect(res.body).toStrictEqual(F_T2_ANSWER);

        const needles = [
          ...patientKeys.flatMap((k) => Object.values(naming.patient(k)) as string[]),
          ...sessionKeys.flatMap((k) => [naming.sessionId(k), `zztok_${k}`]),
          owner.staffId,
          therapist.staffId,
          therapistName,
          clinic,
          other,
        ];
        expect(needles.filter((n) => res.text.includes(n)), "identifiers found in the body").toEqual([]);

        expect(keySets(res.body)).toEqual({
          body: ["adherence", "handoutsUsed", "minPatients", "painChange", "period", "sessionsDocumented"],
          "body.period": ["from", "to"],
          "body.sessionsDocumented": ["patients", "sessions", "status"],
          "body.handoutsUsed": ["patients", "percent", "sessions", "status", "used"],
          "body.adherence": ["checked", "expected", "patients", "percent", "status"],
          "body.painChange": ["change", "patients", "status"],
        });

        expect(Object.keys(rowsBefore)).toContain("audit_events");
        expect(rowsAfter).toStrictEqual(rowsBefore);
      }),
    TIMEOUT,
  );

  it(
    "T11: the follow-up screen still counts only the last 7 days",
    () =>
      withServerOnFreshDb(async (ctx) => {
        let last = "";
        for (let attempt = 0; attempt < 2; attempt++) {
          const now = Date.now();
          const today = riyadhDay(now);
          const c = `t11_${attempt}`;
          const { cookie } = await clinicAndOwner(ctx, c);
          await addPatient(ctx.db, c, { id: `${c}_p1`, name: "مريض المتابعة" });
          await addSession(ctx.db, c, {
            id: `${c}_s1`,
            patientId: `${c}_p1`,
            finishedAt: new Date(now - 10 * DAY_MS).toISOString(),
            exercises: 2,
          });
          await addTick(ctx.db, c, `${c}_s1`, riyadhDay(now - 6 * DAY_MS), 0);
          await addTick(ctx.db, c, `${c}_s1`, riyadhDay(now - 7 * DAY_MS), 0);

          const res = await request(ctx.server.base, "GET", "/api/followup", { cookie });
          if (riyadhDay(Date.now()) !== today) {
            last = `the Riyadh day changed from ${today} during attempt ${attempt}`;
            continue;
          }
          expect(res.status).toBe(200);
          expect(res.body.rows).toHaveLength(1);
          expect(res.body.rows[0].adherence).toMatchObject({ checked: 1, slots: 14, pct: 7 });
          return;
        }
        throw new Error(last);
      }),
    TIMEOUT,
  );
});
