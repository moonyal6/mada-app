import { describe, expect, it } from "vitest";
import { SERVER_START_MS, request, signIn, withServerOnFreshDb } from "./pg/harness.mjs";

// T7 of #30 (8b-2), written before the implementation. Finishing a session
// marks it final and writes its audit row in one transaction (#260: no
// invoice). A BEFORE UPDATE trigger on sessions that the test installs makes
// the finish's UPDATE fail; the session must then stay a draft with no
// finishedAt, no audit row and no invoice. Repeating the failure more times than the
// pool's default of 10 clients proves each failed transaction gives its
// client back, rolled back: the server still answers afterwards.

const FORCED_FAILURES = 12;

describe("finishSession on Postgres (#30, 8b-2)", () => {
  it(
    "T7: a failed finish UPDATE leaves the session a draft with no audit row or invoice, and the pool survives 12 such failures",
    () =>
      withServerOnFreshDb(async ({ db, server }) => {
        // Signed in to c1 (#47).
        const { cookie } = await signIn(server.base, db, { clinicId: "c1" });
        const first = await request(server.base, "GET", "/api/patients", { cookie });
        expect(first.status, JSON.stringify(first.body)).toBe(200);

        const created = await request(server.base, "POST", "/api/sessions", { cookie, body: { patientId: "p1" } });
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        const id: string = created.body.session.id;

        const invoicesBefore = await db.query("SELECT id FROM invoices ORDER BY id");
        const auditBefore = await db.query(`SELECT count(*)::int AS n FROM audit_events WHERE kind = 'session_finished'`);

        await db.query(`
          CREATE FUNCTION mada_test_fail_finish_update() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            RAISE EXCEPTION 'finish UPDATE forced to fail by the T7 test';
          END
          $$`);
        await db.query(
          "CREATE TRIGGER mada_test_fail_finish_update BEFORE UPDATE ON sessions FOR EACH ROW EXECUTE FUNCTION mada_test_fail_finish_update()",
        );

        for (let i = 1; i <= FORCED_FAILURES; i++) {
          const res = await request(server.base, "POST", `/api/sessions/${id}/finish`, { cookie, timeoutMs: 10_000 });
          expect(res.status, `forced failure ${i}: ${JSON.stringify(res.body).slice(0, 200)}`).toBe(500);

          const after = await request(server.base, "GET", `/api/sessions/${id}`, { cookie, timeoutMs: 10_000 });
          expect(after.status, `GET the session after forced failure ${i}`).toBe(200);
          expect(after.body.session, `after forced failure ${i}`).toMatchObject({ status: "draft", finishedAt: null });
        }

        const row = await db.query(`SELECT status, "finishedAt" FROM sessions WHERE id = $1`, [id]);
        expect(row).toEqual([{ status: "draft", finishedAt: null }]);
        expect(await db.query("SELECT id FROM invoices ORDER BY id")).toEqual(invoicesBefore);
        expect(await db.query(`SELECT count(*)::int AS n FROM audit_events WHERE kind = 'session_finished'`)).toEqual(auditBefore);

        const patients = await request(server.base, "GET", "/api/patients", { cookie, timeoutMs: 10_000 });
        expect(patients.status, `GET /api/patients after ${FORCED_FAILURES} forced failures`).toBe(200);
      }),
    SERVER_START_MS + 120_000,
  );
});
