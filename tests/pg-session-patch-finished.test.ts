import { describe, expect, it } from "vitest";
import { SERVER_START_MS, request, signIn, withServerOnFreshDb, type Server, type TestDb } from "./pg/harness.mjs";

// T1–T5 of #27 row 63 (PATCH /api/sessions/[id] on a finished session),
// written before the implementation, in a separate session, from the approved
// spec (v1, with the approval's corrections). PR 27-0 ships them with no app
// code. T6 is W6 in pg-therapist.test.ts; T7–T10 are the browser tests in
// pg-session-finished-client.test.ts; T11 is the baseline replay.
//
// What each does on main, where the route answers {session} with 200 whatever
// the status, and the UPDATE's `status='draft'` silently matches nothing on a
// finished row:
//  - T1, T2: the first PATCH of the finished session answers 200 with the
//    row, not 409 {"error":"not_draft"}. Red on main by design, until 27a
//    merges.
//  - T3: passes on main by design. The order of checks it pins (401, then
//    the clinic-scoped 404, then 400 invalid_json) is already main's; after
//    27a it fails if the 409 moves before any of them or leaks across
//    clinics.
//  - T4: passes on main by design. Drafts still patch, and an empty patch
//    leaves updatedAt alone; after 27a it fails if the row-count logic
//    refuses drafts or churns updatedAt.
//  - T5: the PATCH blocked behind the held finish answers 200 once the
//    finish commits, not 409. Red on main by design, until 27a merges. A
//    route-side status check (probe P2) fails it the same way.
//
// Each test starts its own server on a fresh database (the harness's
// `withServerOnFreshDb`) and signs a new c1 therapist in with SQL (`signIn`).
// The seed puts p1–p3 in c1. Every HTTP response (status and full body) is
// asserted before the SQL that checks what was written; rows are read as
// admin with `db.query`. The tests import no app code.

const TIMEOUT = SERVER_START_MS + 60_000;

const NOT_DRAFT = { status: 409, body: { error: "not_draft" } };
const NOT_FOUND = { status: 404, body: { error: "not_found" } };
const INVALID_JSON = { status: 400, body: { error: "invalid_json" } };
const SIGNED_OUT = { status: 401, body: { error: "signed_out" } };

const NOT_JSON = new TextEncoder().encode("{not json");

/** Status and body only, so a mismatch prints both. */
const answer = (res: { status: number; body: unknown }) => ({ status: res.status, body: res.body });

/** A request that must answer `status`; used to build fixtures. Returns the body. */
async function call(
  server: Server,
  cookie: string,
  method: string,
  url: string,
  status: number,
  body?: unknown,
) {
  const res = await request(server.base, method, url, { cookie, body });
  expect(res.status, `${method} ${url}: ${JSON.stringify(res.body).slice(0, 300)}`).toBe(status);
  return res.body;
}

/** A new draft session on `patientId`, created over HTTP. Returns its id. */
async function newDraft(server: Server, cookie: string, patientId = "p1"): Promise<string> {
  const { session } = await call(server, cookie, "POST", "/api/sessions", 201, { patientId });
  expect(session.status, "the new session is a draft").toBe("draft");
  return session.id as string;
}

/** Finishes a session over HTTP (200). */
async function finish(server: Server, cookie: string, id: string) {
  const { session } = await call(server, cookie, "POST", `/api/sessions/${id}/finish`, 200);
  expect(session.status, `${id} after /finish`).toBe("final");
}

/** The whole sessions row, read as admin. */
async function row(db: TestDb, id: string): Promise<Record<string, unknown>> {
  const rows = await db.query(`SELECT * FROM sessions WHERE id = $1`, [id]);
  expect(rows.length, `sessions row ${id}`).toBe(1);
  return rows[0];
}

describe("#27 row 63: PATCH on a finished session answers 409 not_draft", () => {
  it(
    "T1: a finished session refuses a PATCH with 409 not_draft and the row is unchanged",
    () =>
      withServerOnFreshDb(async ({ db, server }) => {
        const { cookie } = await signIn(server.base, db, { clinicId: "c1", role: "therapist" });
        const id = await newDraft(server, cookie);
        await finish(server, cookie, id);
        const before = await row(db, id);

        const first = await request(server.base, "PATCH", `/api/sessions/${id}`, {
          cookie,
          body: { dx: "تعديل بعد الإنهاء", step: 3 },
        });
        expect(answer(first), 'PATCH {dx:"تعديل بعد الإنهاء", step:3} on the finished session').toEqual(NOT_DRAFT);
        const second = await request(server.base, "PATCH", `/api/sessions/${id}`, {
          cookie,
          body: { dialogue: "x", selected: {} },
        });
        expect(answer(second), 'PATCH {dialogue:"x", selected:{}} on the finished session').toEqual(NOT_DRAFT);

        expect(await row(db, id), "the whole row (dx, step, dialogue, updatedAt …), before and after").toEqual(before);
      }),
    TIMEOUT,
  );

  it(
    "T2: no-op bodies on a finished session also answer 409 not_draft and change nothing",
    () =>
      withServerOnFreshDb(async ({ db, server }) => {
        const { cookie } = await signIn(server.base, db, { clinicId: "c1", role: "therapist" });
        const id = await newDraft(server, cookie);
        await finish(server, cookie, id);
        const before = await row(db, id);
        const patch = (body: unknown) => request(server.base, "PATCH", `/api/sessions/${id}`, { cookie, body });

        const actual = {
          "{}": answer(await patch({})),
          '{"step":7}': answer(await patch({ step: 7 })),
          '{"therapistName":"x","status":"draft"}': answer(await patch({ therapistName: "x", status: "draft" })),
          'the JSON string "x"': answer(await patch("x")),
        };
        expect(actual).toEqual({
          "{}": NOT_DRAFT,
          '{"step":7}': NOT_DRAFT,
          '{"therapistName":"x","status":"draft"}': NOT_DRAFT,
          'the JSON string "x"': NOT_DRAFT,
        });

        const after = await row(db, id);
        expect(after.status, "status in SQL").toBe("final");
        expect(after, "the whole row, before and after").toEqual(before);
      }),
    TIMEOUT,
  );

  it(
    "T3: 401, the clinic-scoped 404 and 400 invalid_json all answer before the 409",
    () =>
      withServerOnFreshDb(async ({ db, server }) => {
        const { cookie } = await signIn(server.base, db, { clinicId: "c1", role: "therapist" });
        const id = await newDraft(server, cookie);
        await finish(server, cookie, id);

        // c2, with its own finished session, made over HTTP as c2 on the same server.
        await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('c2', $1, $2)`, [
          "عيادة الاختبار الثانية",
          "2026-12-01T09:00:00.000Z",
        ]);
        const c2 = (await signIn(server.base, db, { clinicId: "c2" })).cookie;
        const { patient } = await call(server, c2, "POST", "/api/patients", 201, {
          name: "مريض العيادة الثانية",
          caseKey: "back",
        });
        const c2Session = await newDraft(server, c2, patient.id as string);
        await finish(server, c2, c2Session);
        const c2Before = await row(db, c2Session);

        const patch = (url: string, opts: Parameters<typeof request>[3]) => request(server.base, "PATCH", url, opts);
        const valid = { dx: "تعديل بعد الإنهاء", step: 3 };
        const actual = {
          "finished session, no cookie, valid body": answer(await patch(`/api/sessions/${id}`, { body: valid })),
          "s-unknown, valid body": answer(await patch("/api/sessions/s-unknown", { cookie, body: valid })),
          "finished session, body {not json": answer(await patch(`/api/sessions/${id}`, { cookie, raw: NOT_JSON })),
          "s-unknown, body {not json": answer(await patch("/api/sessions/s-unknown", { cookie, raw: NOT_JSON })),
          "c2's finished session, c1 cookie, valid body": answer(
            await patch(`/api/sessions/${c2Session}`, { cookie, body: valid }),
          ),
        };
        expect(actual).toEqual({
          "finished session, no cookie, valid body": SIGNED_OUT,
          "s-unknown, valid body": NOT_FOUND,
          "finished session, body {not json": INVALID_JSON,
          "s-unknown, body {not json": NOT_FOUND,
          "c2's finished session, c1 cookie, valid body": NOT_FOUND,
        });

        expect(await row(db, c2Session), "c2's row, before and after").toEqual(c2Before);
      }),
    TIMEOUT,
  );

  it(
    "T4: drafts still patch, an empty patch leaves updatedAt alone, and the draft then finishes",
    () =>
      withServerOnFreshDb(async ({ db, server }) => {
        const { cookie } = await signIn(server.base, db, { clinicId: "c1", role: "therapist" });
        const id = await newDraft(server, cookie);

        const patched = await request(server.base, "PATCH", `/api/sessions/${id}`, { cookie, body: { dx: "د", step: 2 } });
        expect(
          { status: patched.status, keys: Object.keys(patched.body ?? {}), session: patched.body?.session },
          'PATCH {dx:"د", step:2} on the draft',
        ).toEqual({
          status: 200,
          keys: ["session"],
          session: expect.objectContaining({ id, dx: "د", step: 2, status: "draft" }),
        });

        const empty = await request(server.base, "PATCH", `/api/sessions/${id}`, { cookie, body: {} });
        expect(answer(empty), "PATCH {} on the draft: 200 with the row unchanged").toEqual({
          status: 200,
          body: { session: patched.body.session },
        });

        const stored = await row(db, id);
        expect(
          { dx: stored.dx, step: stored.step, status: stored.status, updatedAt: stored.updatedAt },
          "the stored row after both PATCHes",
        ).toEqual({ dx: "د", step: 2, status: "draft", updatedAt: patched.body.session.updatedAt });

        const finished = await request(server.base, "POST", `/api/sessions/${id}/finish`, { cookie });
        expect(
          { status: finished.status, sessionStatus: finished.body?.session?.status },
          `POST /finish: ${JSON.stringify(finished.body).slice(0, 300)}`,
        ).toEqual({ status: 200, sessionStatus: "final" });
        expect((await row(db, id)).status, "status in SQL after /finish").toBe("final");
      }),
    TIMEOUT,
  );

  it(
    "T5: a PATCH blocked behind a finish that commits answers 409 not_draft and writes nothing",
    () =>
      withServerOnFreshDb(async ({ db, server, defer }) => {
        const { cookie } = await signIn(server.base, db, { clinicId: "c1", role: "therapist" });
        const id = await newDraft(server, cookie);
        // The held connection's query takes SQL only, so the id is inlined.
        expect(id, "the session id is safe to inline").toMatch(/^[A-Za-z0-9_-]+$/);

        const conn = await db.connect();
        let ended = false;
        const end = async () => {
          if (ended) return;
          ended = true;
          await conn.end();
        };
        defer(end);
        const pidResult = (await conn.query(`SELECT pg_backend_pid() AS pid`)) as { rows: { pid: number }[] };
        const holder = pidResult.rows[0].pid;
        await conn.query(`BEGIN`);
        await conn.query(
          `UPDATE sessions SET status='final', "finishedAt"='2026-12-01T00:00:00.000Z', "updatedAt"='2026-12-01T00:00:00.000Z' WHERE id='${id}'`,
        );

        // Not awaited yet: it has to block on the row lock the held UPDATE took.
        const pending = request(server.base, "PATCH", `/api/sessions/${id}`, { cookie, body: { dx: "سباق" } }).then(
          (res) => res,
          (e: unknown) => (e instanceof Error ? e : new Error(String(e))),
        );

        const deadline = Date.now() + 10_000;
        for (;;) {
          const [{ n }] = await db.query(
            `SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`,
            [holder],
          );
          if ((n as number) >= 1) break;
          if (Date.now() > deadline) {
            await end();
            throw new Error("the PATCH never blocked on the row lock (no backend waited on the held finish within 10 s)");
          }
          await new Promise((r) => setTimeout(r, 100));
        }

        await conn.query(`COMMIT`);
        await end();

        const res = await pending;
        if (res instanceof Error) throw res;
        expect(answer(res), 'PATCH {dx:"سباق"} that waited on the finish').toEqual(NOT_DRAFT);

        const after = await row(db, id);
        expect({ dx: after.dx, status: after.status }, "the row after the race").toEqual({ dx: "", status: "final" });
      }),
    TIMEOUT,
  );
});
