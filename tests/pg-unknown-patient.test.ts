import { describe, expect, it } from "vitest";
import { SERVER_START_MS, request, signIn, withServerOnFreshDb, type TestDb } from "./pg/harness.mjs";

// T1–T5 of #25 (404 on an unknown patientId on appointment and invoice
// create), written before the implementation, in a separate session, from the
// approved spec (v1). PR 25-0 ships them with no app code. T6 is I4 in
// pg-clinic-isolation.test.ts; T7 is the baseline replay.
//
// What each does on main, where neither route looks the patient up and the
// foreign key rejects the insert uncaught:
//  - T1, T2: the first request (an unknown patientId) answers 500, not 404.
//    Red on main by design, until 25a merges.
//  - T3, T4: pass on main by design. The order of checks they pin (signed
//    out, then bad JSON, then the existing validation, all before the
//    lookup) is already what main does for these bodies.
//  - T5: passes on main by design. Real patients are accepted (201); after
//    25a it fails if the lookup rejects them.
//
// Each test starts its own server on a fresh database (the harness's
// `withServerOnFreshDb`) and signs a new account in to c1 with SQL
// (`signIn`). The seed puts p1–p3 in c1. Every HTTP response (status and
// full body) is asserted before the SQL that checks what was written; rows
// are counted as admin with `db.query`. The tests import no app code.

const TIMEOUT = SERVER_START_MS + 60_000;

/** A body that passes the appointments route's validation, for an unknown patient. */
const APPT_UNKNOWN = { patientId: "p-unknown", date: "2026-01-15", time: "09:00", type: "كشف" };
/** A body that passes the invoices route's validation, for an unknown patient. */
const INV_UNKNOWN = { patientId: "p-unknown", amount: 10 };

const NOT_FOUND = { status: 404, body: { error: "not_found" } };
const INVALID_BODY = { status: 400, body: { error: "invalid_body" } };
const INVALID_JSON = { status: 400, body: { error: "invalid_json" } };
const SIGNED_OUT = { status: 401, body: { error: "signed_out" } };

const NOT_JSON = new TextEncoder().encode("{not json");

/** The clinic's calendar date, as the API writes it. */
const DATE = /^\d{4}-\d{2}-\d{2}$/;

async function count(db: TestDb, table: "appointments" | "invoices"): Promise<number> {
  const [{ n }] = await db.query(`SELECT count(*)::int AS n FROM ${table}`);
  return n as number;
}

/** Status and body only, so a mismatch prints both. */
const answer = (res: { status: number; body: unknown }) => ({ status: res.status, body: res.body });

describe("#25 an unknown patientId on appointment and invoice create", () => {
  it(
    "T1: appointments: a well-formed body for an unknown patient answers 404 not_found and writes nothing",
    () =>
      withServerOnFreshDb(async ({ db, server }) => {
        const { cookie } = await signIn(server.base, db, { clinicId: "c1" });
        const before = await count(db, "appointments");

        const unknown = await request(server.base, "POST", "/api/appointments", { cookie, body: APPT_UNKNOWN });
        expect(answer(unknown), "POST /api/appointments with patientId p-unknown").toEqual(NOT_FOUND);

        // D3: appointments has never rejected "", so it reaches the lookup.
        const empty = await request(server.base, "POST", "/api/appointments", {
          cookie,
          body: { ...APPT_UNKNOWN, patientId: "" },
        });
        expect(answer(empty), 'POST /api/appointments with patientId ""').toEqual(NOT_FOUND);

        expect(await count(db, "appointments"), "appointments rows, before and after").toBe(before);
      }),
    TIMEOUT,
  );

  it(
    "T2: invoices: a well-formed body for an unknown patient answers 404 not_found and writes nothing",
    () =>
      withServerOnFreshDb(async ({ db, server }) => {
        const { cookie } = await signIn(server.base, db, { clinicId: "c1" });
        const before = await count(db, "invoices");

        const unknown = await request(server.base, "POST", "/api/invoices", { cookie, body: INV_UNKNOWN });
        expect(answer(unknown), "POST /api/invoices with patientId p-unknown").toEqual(NOT_FOUND);

        expect(await count(db, "invoices"), "invoices rows, before and after").toBe(before);
      }),
    TIMEOUT,
  );

  it(
    "T3: appointments: auth, JSON and the existing validation all answer before the patient lookup",
    () =>
      withServerOnFreshDb(async ({ db, server }) => {
        const { cookie } = await signIn(server.base, db, { clinicId: "c1" });
        const post = (opts: Parameters<typeof request>[3]) => request(server.base, "POST", "/api/appointments", opts);
        const withoutPatient = { date: APPT_UNKNOWN.date, time: APPT_UNKNOWN.time, type: APPT_UNKNOWN.type };

        const actual = {
          "patientId 42 (not a string)": answer(await post({ cookie, body: { ...APPT_UNKNOWN, patientId: 42 } })),
          "unknown patient, date 15/01/2026": answer(await post({ cookie, body: { ...APPT_UNKNOWN, date: "15/01/2026" } })),
          'unknown patient, time ""': answer(await post({ cookie, body: { ...APPT_UNKNOWN, time: "" } })),
          "no patientId": answer(await post({ cookie, body: withoutPatient })),
          "body {not json": answer(await post({ cookie, raw: NOT_JSON })),
          "no cookie, unknown patient": answer(await post({ body: APPT_UNKNOWN })),
        };
        expect(actual).toEqual({
          "patientId 42 (not a string)": INVALID_BODY,
          "unknown patient, date 15/01/2026": INVALID_BODY,
          'unknown patient, time ""': INVALID_BODY,
          "no patientId": INVALID_BODY,
          "body {not json": INVALID_JSON,
          "no cookie, unknown patient": SIGNED_OUT,
        });
      }),
    TIMEOUT,
  );

  it(
    "T4: invoices: auth, JSON and the existing validation all answer before the patient lookup",
    () =>
      withServerOnFreshDb(async ({ db, server }) => {
        const { cookie } = await signIn(server.base, db, { clinicId: "c1" });
        const post = (opts: Parameters<typeof request>[3]) => request(server.base, "POST", "/api/invoices", opts);

        const actual = {
          "no patientId": answer(await post({ cookie, body: { amount: 10 } })),
          "patientId 42": answer(await post({ cookie, body: { patientId: 42, amount: 10 } })),
          "patientId null": answer(await post({ cookie, body: { patientId: null, amount: 10 } })),
          'patientId ""': answer(await post({ cookie, body: { patientId: "", amount: 10 } })),
          "body {not json": answer(await post({ cookie, raw: NOT_JSON })),
          "no cookie, unknown patient": answer(await post({ body: INV_UNKNOWN })),
        };
        expect(actual).toEqual({
          "no patientId": INVALID_BODY,
          "patientId 42": INVALID_BODY,
          "patientId null": INVALID_BODY,
          'patientId ""': INVALID_BODY,
          "body {not json": INVALID_JSON,
          "no cookie, unknown patient": SIGNED_OUT,
        });
      }),
    TIMEOUT,
  );

  it(
    "T5: controls: a seed patient and a patient created in the test still get appointments and invoices (201)",
    () =>
      withServerOnFreshDb(async ({ db, server }) => {
        const { cookie } = await signIn(server.base, db, { clinicId: "c1" });
        const post = (url: string, body: unknown) => request(server.base, "POST", url, { cookie, body });

        const created = await post("/api/patients", { name: "مريض جديد للاختبار", caseKey: "back" });
        expect(created.status, `POST /api/patients: ${JSON.stringify(created.body).slice(0, 300)}`).toBe(201);
        const fresh = created.body.patient.id as string;
        expect(fresh, "the created patient's id").toEqual(expect.any(String));

        /** Appointment and invoice ids by patient, read back from SQL below. */
        const written: { table: "appointments" | "invoices"; id: string; patientId: string }[] = [];
        for (const patientId of ["p1", fresh]) {
          const appt = await post("/api/appointments", { ...APPT_UNKNOWN, patientId });
          expect(answer(appt), `POST /api/appointments for ${patientId}`).toEqual({
            status: 201,
            body: {
              appointment: {
                id: expect.any(String),
                patientId,
                date: APPT_UNKNOWN.date,
                time: APPT_UNKNOWN.time,
                type: APPT_UNKNOWN.type,
                status: "محجوز",
              },
            },
          });
          written.push({ table: "appointments", id: appt.body.appointment.id, patientId });

          const inv = await post("/api/invoices", { patientId, amount: 10 });
          expect(answer(inv), `POST /api/invoices for ${patientId}`).toEqual({
            status: 201,
            body: {
              invoice: {
                id: expect.any(String),
                patientId,
                date: expect.stringMatching(DATE),
                items: [{ desc: "جلسة", amount: 10 }],
                total: 10,
                paid: false,
              },
            },
          });
          written.push({ table: "invoices", id: inv.body.invoice.id, patientId });
        }

        for (const { table, id, patientId } of written) {
          const rows = await db.query(`SELECT clinic_id, "patientId" FROM ${table} WHERE id = $1`, [id]);
          expect(rows, `${table} row ${id}`).toEqual([{ clinic_id: "c1", patientId }]);
        }
      }),
    TIMEOUT,
  );
});
