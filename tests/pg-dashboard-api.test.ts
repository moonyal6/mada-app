import pg from "pg";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, migrate, request, signIn, withServerOnFreshDb, type Server, type TestDb } from "./pg/harness.mjs";

// T1-T8 of #261 (Rebuild the home dashboard around patients and sessions),
// part 261-0: GET /api/dashboard through `next start` on a fresh database,
// written before the implementation, in a separate session, from the approved
// spec (revision 1). PR 261-0 ships them with no app code, so T1-T6 are red on
// main by design, until 261a merges. T7 and T8 are guards: green on main, and
// they must stay green.
//
// What each does on main, where the answer is { today, patients, todaysAppts,
// sessionsCount, income, lowStock, counts: { patients, apptsToday, lowStock } }:
//  - T1: the key set is the old one, not { counts, unfinished, followup }, and
//    counts has apptsToday and lowStock besides patients.
//  - T2: the body carries the appointment's type, the paid invoice's total and
//    the low-stock item's name, and has the keys todaysAppts, income, lowStock.
//  - T3: counts.patients is 3 (green by itself), but the shape check on
//    `unfinished` and `followup` fails: both are undefined.
//  - T4: `unfinished` is undefined on main.
//  - T5: `followup` is undefined on main.
//  - T6: `unfinished` and `followup` are undefined on main.
//  - T7: green on main (the guard answers 401 signed_out before any read).
//  - T8: green on main (a read_only clinic still gets 200, and counts.patients
//    is there in both shapes). It fails if the route starts refusing reads.
//
// Each test starts its own server on a fresh database (`withServerOnFreshDb`).
// The clinics, patients, sessions and their logs are inserted as admin with
// SQL, in clinics of their own (not c1, which carries the demo seed). The
// tests import no app code: everything goes through HTTP or SQL.

const TIMEOUT = SERVER_START_MS + 120_000;

type Ctx = { db: TestDb; server: Server; defer: (cleanup: () => unknown) => void };
type Row = Record<string, unknown>;
/** The answer, as far as the tests read it: loose on purpose, since main's shape differs. */
type Dash = {
  counts: Record<string, number>;
  unfinished: Row[];
  followup: { patientId: string; patientName: string; pct: number | null }[];
} & Record<string, unknown>;

const SIGNED_OUT_BODY = { error: "signed_out" };

/* ─── Seeding, as admin ────────────────────────────────────────────────── */

let counter = 0;
const uniq = (p: string) => `${p}${++counter}`;

async function addClinic(db: TestDb, id: string): Promise<void> {
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [id, `عيادة ${id}`, new Date().toISOString()]);
}

async function addPatient(
  db: TestDb,
  clinic: string,
  p: { id: string; name: string; status?: string; createdAt?: string },
): Promise<void> {
  await db.query(
    `INSERT INTO patients(id, name, "caseKey", status, "createdAt", clinic_id) VALUES ($1, $2, 'back', $3, $4, $5)`,
    [p.id, p.name, p.status ?? "نشط", p.createdAt ?? "2026-12-01T09:00:00.000Z", clinic],
  );
}

type SessionSeed = {
  id: string;
  patientId: string;
  status: "draft" | "final";
  createdAt: string;
  updatedAt?: string;
  finishedAt?: string | null;
  exercises?: number;
};

async function addSession(db: TestDb, clinic: string, s: SessionSeed): Promise<void> {
  const selected: Record<string, unknown> = {};
  for (let i = 0; i < (s.exercises ?? 0); i++) selected[`ex${i}`] = { sets: 1 };
  await db.query(
    `INSERT INTO sessions(id, "patientId", status, "therapistName", date, selected, "handoutToken", "createdAt", "updatedAt", "finishedAt", clinic_id)
     VALUES ($1, $2, $3, 'معالج', '2026-12-01', $4, $5, $6, $7, $8, $9)`,
    [s.id, s.patientId, s.status, JSON.stringify(selected), `tok_${s.id}`, s.createdAt, s.updatedAt ?? s.createdAt, s.finishedAt ?? null, clinic],
  );
}

async function addCheck(db: TestDb, clinic: string, sessionId: string, day: string, exIdx: number): Promise<void> {
  await db.query(`INSERT INTO adherence("sessionId", day, "exIdx", done, "updatedAt", clinic_id) VALUES ($1, $2, $3, 1, $4, $5)`, [
    sessionId,
    day,
    exIdx,
    new Date().toISOString(),
    clinic,
  ]);
}

/** The clinicToday() formula, for the instant `ms`. */
function riyadhDay(ms: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}

const DAY_MS = 86_400_000;

/**
 * A patient with a final plan session of `exercises` exercises, finished three
 * days before `now` (startDay = that Riyadh day, daysElapsed = 4, slots =
 * exercises x 4), and `checks` distinct (day, exIdx) cells done, taken in
 * day order from today backwards (k = 0..3), exIdx < exercises.
 */
async function addPlanPatient(
  db: TestDb,
  clinic: string,
  p: { id: string; name: string; status?: string; exercises: number; checks: number; now: number },
): Promise<void> {
  await addPatient(db, clinic, { id: p.id, name: p.name, status: p.status });
  const sid = `s_${p.id}`;
  await addSession(db, clinic, {
    id: sid,
    patientId: p.id,
    status: "final",
    createdAt: "2026-12-02T09:00:00.000Z",
    finishedAt: new Date(p.now - 3 * DAY_MS).toISOString(),
    exercises: p.exercises,
  });
  let left = p.checks;
  for (let k = 0; k < 4 && left > 0; k++) {
    for (let ex = 0; ex < p.exercises && left > 0; ex++) {
      await addCheck(db, clinic, sid, riyadhDay(p.now - k * DAY_MS), ex);
      left--;
    }
  }
  expect(left, `seeded all ${p.checks} checks of ${p.id}`).toBe(0);
}

/** A new clinic with a signed-in owner. The cookie. */
async function clinicAndOwner({ db, server }: Ctx, id: string): Promise<string> {
  await migrate(server.base);
  await addClinic(db, id);
  return (await signIn(server.base, db, { clinicId: id, role: "owner" })).cookie;
}

async function getDashboard(server: Server, cookie: string): Promise<{ status: number; body: Dash }> {
  return request(server.base, "GET", "/api/dashboard", { cookie });
}

/** Every key at every depth. */
function allKeys(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) for (const x of v) allKeys(x, out);
  else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      allKeys(x, out);
    }
  }
  return out;
}

const FORBIDDEN_KEY = /appointment|appts|invoice|income|inventory|stock|qty|total|paid/i;

describe("#261 GET /api/dashboard", () => {
  it(
    "T1: the answer's keys are exactly counts, unfinished and followup, and counts has only patients",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const cookie = await clinicAndOwner(ctx, "t1");
        await addPatient(ctx.db, "t1", { id: "t1_p1", name: "مريض أول" });
        await addPatient(ctx.db, "t1", { id: "t1_p2", name: "مريض ثان" });
        await addSession(ctx.db, "t1", { id: "t1_s1", patientId: "t1_p1", status: "draft", createdAt: "2026-12-03T09:00:00.000Z" });

        const res = await getDashboard(ctx.server, cookie);
        expect(res.status).toBe(200);
        expect(Object.keys(res.body).sort()).toEqual(["counts", "followup", "unfinished"]);
        expect(Object.keys(res.body.counts)).toEqual(["patients"]);
      }),
    TIMEOUT,
  );

  it(
    "T2: no appointment, invoice or inventory data is in the body, and none of the forbidden keys",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const cookie = await clinicAndOwner(ctx, "t2");
        await addPatient(ctx.db, "t2", { id: "t2_p1", name: "مريض الاختبار" });
        await ctx.db.query(`INSERT INTO appointments(id, "patientId", date, time, type, status, clinic_id) VALUES ($1, $2, $3, '09:00', $4, 'محجوز', 't2')`, [
          "t2_a1",
          "t2_p1",
          riyadhDay(Date.now()),
          "نوع-موعد-فريد",
        ]);
        await ctx.db.query(`INSERT INTO invoices(id, "patientId", date, items, total, paid, clinic_id) VALUES ($1, $2, $3, $4, 98765.5, 1, 't2')`, [
          "t2_i1",
          "t2_p1",
          riyadhDay(Date.now()),
          JSON.stringify([{ desc: "بند-فاتورة-فريد", amount: 98765.5 }]),
        ]);
        await ctx.db.query(`INSERT INTO inventory(id, name, qty, min, unit, clinic_id) VALUES ('t2_n1', $1, 1, 5, 'قطعة', 't2')`, ["صنف-مخزون-فريد-٧٧"]);

        const res = await getDashboard(ctx.server, cookie);
        expect(res.status).toBe(200);
        const text = JSON.stringify(res.body);
        for (const needle of ["نوع-موعد-فريد", "بند-فاتورة-فريد", "98765", "صنف-مخزون-فريد-٧٧"]) {
          expect(text, `the body must not carry ${needle}`).not.toContain(needle);
        }
        const bad = allKeys(res.body).filter((k) => FORBIDDEN_KEY.test(k));
        expect(bad, "forbidden keys in the body").toEqual([]);
      }),
    TIMEOUT,
  );

  it(
    "T3: counts.patients is the clinic's patient count, and an empty clinic answers zero and two empty lists",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const cookie = await clinicAndOwner(ctx, "t3");
        for (const n of ["أ", "ب", "ج"]) await addPatient(ctx.db, "t3", { id: uniq("t3_p"), name: `مريض ${n}` });
        const full = await getDashboard(ctx.server, cookie);
        expect(full.status).toBe(200);
        expect(full.body.counts).toEqual({ patients: 3 });
        expect(Array.isArray(full.body.unfinished)).toBe(true);
        expect(Array.isArray(full.body.followup)).toBe(true);

        const cookie2 = await clinicAndOwner(ctx, "t3_empty");
        const empty = await getDashboard(ctx.server, cookie2);
        expect(empty.status).toBe(200);
        expect(empty.body).toEqual({ counts: { patients: 0 }, unfinished: [], followup: [] });
      }),
    TIMEOUT,
  );

  it(
    "T4: unfinished lists only drafts, newest first, with id, patientId, patientName and updatedAt, including a draft of an ended patient",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const cookie = await clinicAndOwner(ctx, "t4");
        await addPatient(ctx.db, "t4", { id: "t4_p1", name: "مريض نشط" });
        await addPatient(ctx.db, "t4", { id: "t4_p2", name: "مريض منتهٍ", status: "منتهٍ" });
        await addSession(ctx.db, "t4", { id: "t4_old", patientId: "t4_p1", status: "draft", createdAt: "2026-12-01T09:00:00.000Z", updatedAt: "2026-12-01T09:30:00.000Z" });
        await addSession(ctx.db, "t4", { id: "t4_end", patientId: "t4_p2", status: "draft", createdAt: "2026-12-02T09:00:00.000Z", updatedAt: "2026-12-02T09:30:00.000Z" });
        await addSession(ctx.db, "t4", { id: "t4_new", patientId: "t4_p1", status: "draft", createdAt: "2026-12-03T09:00:00.000Z", updatedAt: "2026-12-03T09:30:00.000Z" });
        await addSession(ctx.db, "t4", { id: "t4_fin", patientId: "t4_p1", status: "final", createdAt: "2026-12-04T09:00:00.000Z", finishedAt: "2026-12-04T10:00:00.000Z" });

        const res = await getDashboard(ctx.server, cookie);
        expect(res.status).toBe(200);
        const list = res.body.unfinished as Row[];
        expect(list.map((r) => r.id)).toEqual(["t4_new", "t4_end", "t4_old"]);
        const names: Record<string, string> = { t4_new: "مريض نشط", t4_end: "مريض منتهٍ", t4_old: "مريض نشط" };
        const pids: Record<string, string> = { t4_new: "t4_p1", t4_end: "t4_p2", t4_old: "t4_p1" };
        for (const r of list) {
          expect(typeof r.patientName).toBe("string");
          expect((r.patientName as string).length).toBeGreaterThan(0);
          expect(r.patientName).toBe(names[r.id as string]);
          expect(r.patientId).toBe(pids[r.id as string]);
          expect(typeof r.updatedAt).toBe("string");
          expect(Date.parse(r.updatedAt as string)).not.toBeNaN();
        }
        expect(res.body.followup.map((r: Row) => r.patientId), "the ended patient is not in followup").not.toContain("t4_p2");
      }),
    TIMEOUT,
  );

  it(
    "T5: followup lists active patients with no data or pct under 40, sorted by pct (null last) then name",
    () =>
      withServerOnFreshDb(async (ctx) => {
        // Day boundaries: the Riyadh day must be the same when the rows are
        // seeded and when the answer arrives, or the slots shift. Retry once.
        let last = "";
        for (let attempt = 0; attempt < 2; attempt++) {
          const now = Date.now();
          const before = riyadhDay(now);
          const c = `t5_${attempt}`;
          const cookie = await clinicAndOwner(ctx, c);
          // A2's id sorts after A's and its name before A's: only the name decides.
          await addPlanPatient(ctx.db, c, { id: `${c}_zz`, name: "أمل", exercises: 3, checks: 0, now });
          await addPlanPatient(ctx.db, c, { id: `${c}_aa`, name: "بسمة", exercises: 3, checks: 0, now });
          await addPlanPatient(ctx.db, c, { id: `${c}_b`, name: "جمال", exercises: 3, checks: 12, now });
          await addPatient(ctx.db, c, { id: `${c}_c`, name: "حنان" });
          await addPlanPatient(ctx.db, c, { id: `${c}_d`, name: "خالد", status: "منتهٍ", exercises: 3, checks: 0, now });
          await addPlanPatient(ctx.db, c, { id: `${c}_e`, name: "دينا", exercises: 5, checks: 8, now });
          await addPlanPatient(ctx.db, c, { id: `${c}_f`, name: "رنا", exercises: 7, checks: 11, now });

          const res = await getDashboard(ctx.server, cookie);
          const after = riyadhDay(Date.now());
          expect(res.status).toBe(200);
          if (before !== after) {
            last = `the Riyadh day changed from ${before} to ${after} during attempt ${attempt}`;
            continue;
          }
          const f = res.body.followup as { patientId: string; patientName: string; pct: number | null }[];
          expect(f.map((r) => [r.patientId, r.pct])).toEqual([
            [`${c}_zz`, 0],
            [`${c}_aa`, 0],
            [`${c}_f`, 39],
            [`${c}_c`, null],
          ]);
          expect(f.map((r) => r.patientName)).toEqual(["أمل", "بسمة", "رنا", "حنان"]);
          expect(Object.keys(f[0]).sort()).toEqual(["patientId", "patientName", "pct"]);
          return;
        }
        throw new Error(last);
      }),
    TIMEOUT,
  );

  it(
    "T6: another clinic's patients, drafts and adherence never appear",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const now = Date.now();
        const cookie = await clinicAndOwner(ctx, "t6a");
        await addClinic(ctx.db, "t6b");
        await addPatient(ctx.db, "t6a", { id: "t6a_p1", name: "مريض العيادة الأولى" });
        await addSession(ctx.db, "t6a", { id: "t6a_s1", patientId: "t6a_p1", status: "draft", createdAt: "2026-12-03T09:00:00.000Z" });
        for (const [i, name] of ["غريب أول", "غريب ثان"].entries()) {
          await addPlanPatient(ctx.db, "t6b", { id: `t6b_p${i}`, name, exercises: 3, checks: 0, now });
        }
        await addSession(ctx.db, "t6b", { id: "t6b_d1", patientId: "t6b_p0", status: "draft", createdAt: "2026-12-04T09:00:00.000Z" });

        const res = await getDashboard(ctx.server, cookie);
        expect(res.status).toBe(200);
        expect(res.body.counts).toEqual({ patients: 1 });
        expect(res.body.unfinished.map((r: Row) => r.id)).toEqual(["t6a_s1"]);
        expect(res.body.followup.map((r: Row) => r.patientId)).toEqual(["t6a_p1"]);
        const text = JSON.stringify(res.body);
        for (const leak of ["t6b", "غريب أول", "غريب ثان"]) expect(text, `the body must not carry ${leak}`).not.toContain(leak);
      }),
    TIMEOUT,
  );

  it(
    "T7: signed out answers 401 with the signed_out body",
    () =>
      withServerOnFreshDb(async ({ server }) => {
        const res = await request(server.base, "GET", "/api/dashboard");
        expect(res.status).toBe(401);
        expect(res.body).toEqual(SIGNED_OUT_BODY);
      }),
    TIMEOUT,
  );

  it(
    "T8: a read_only clinic still gets 200 and its patient count",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const cookie = await clinicAndOwner(ctx, "t8");
        await addPatient(ctx.db, "t8", { id: "t8_p1", name: "مريض القراءة" });
        await addSession(ctx.db, "t8", { id: "t8_s1", patientId: "t8_p1", status: "draft", createdAt: "2026-12-03T09:00:00.000Z" });
        await flip(ctx.db, "t8", "read_only");

        const res = await getDashboard(ctx.server, cookie);
        expect(res.status).toBe(200);
        expect(res.body.counts.patients).toBe(1);
      }),
    TIMEOUT,
  );
});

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
