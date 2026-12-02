import { describe, expect, it } from "vitest";
import { SERVER_START_MS, UNKNOWN_SESSION_COOKIE, request, signIn, withServerOnFreshDb } from "./pg/harness.mjs";

// T6 of #30 (8b-2), written before the implementation. Twenty requests
// arrive at once on a server that has never touched its (empty) database.
// Startup — migrate and seed — must happen once: every request succeeds,
// and the seed is there exactly once.
//
// #47: a signed-out request with no cookie never reaches the database, so
// the twenty first requests are GET /api/auth/session with a well-formed
// unknown cookie, which runs startup and answers 401. The clinic lists are
// then read signed in to c1.

describe("concurrent first requests (#30, 8b-2)", () => {
  it(
    "T6: 20 parallel first requests on a fresh database all answer 401 signed_out, the seed lands once, and a c1 sign-in lists it",
    () =>
      withServerOnFreshDb(async ({ db, server }) => {
        const results = await Promise.all(
          Array.from({ length: 20 }, () =>
            request(server.base, "GET", "/api/auth/session", { cookie: UNKNOWN_SESSION_COOKIE, timeoutMs: 30_000 }),
          ),
        );
        expect(results.map((r) => `${r.status} ${JSON.stringify(r.body).slice(0, 200)}`)).toEqual(
          results.map(() => '401 {"error":"signed_out"}'),
        );

        // And in the database itself.
        const patients = await db.query("SELECT id FROM patients ORDER BY id");
        expect(patients.map((r) => r.id)).toEqual(["p1", "p2", "p3"]);
        const inventory = await db.query("SELECT id FROM inventory ORDER BY id");
        expect(inventory.map((r) => r.id)).toEqual(["n1", "n2", "n3", "n4"]);

        // The seed, through the API, signed in to c1.
        const { cookie } = await signIn(server.base, db, { clinicId: "c1" });
        const listed = await request(server.base, "GET", "/api/patients", { cookie });
        expect(listed.status, JSON.stringify(listed.body).slice(0, 200)).toBe(200);
        expect(listed.body.patients.map((p: { id: string }) => p.id).sort()).toEqual(["p1", "p2", "p3"]);
        const items = await request(server.base, "GET", "/api/inventory", { cookie });
        expect(items.status, JSON.stringify(items.body).slice(0, 200)).toBe(200);
        expect(items.body.inventory.map((n: { id: string }) => n.id)).toEqual(["n1", "n2", "n3", "n4"]);
      }),
    SERVER_START_MS + 60_000,
  );

  // Added on the owner's approval after the first draft: the advisory lock
  // alone keeps the seed single even when every request runs startup, so the
  // test above can stay green without a shared startup promise. This one sees
  // startup run again. Once startup has run, the test holds an ACCESS
  // EXCLUSIVE lock on schema_migrations. A request that only reads patients
  // never touches that table and answers; one that runs startup again has to
  // read it to know what is applied, blocks on the lock, and times out.
  it(
    "T6: startup runs once per process — a later request doesn't touch schema_migrations",
    () =>
      withServerOnFreshDb(async ({ db, server, defer }) => {
        // The sign-in's first request runs startup (#47).
        const { cookie } = await signIn(server.base, db, { clinicId: "c1" });

        const locker = await db.connect();
        defer(() => locker.end());
        await locker.query("BEGIN");
        await locker.query("LOCK TABLE schema_migrations IN ACCESS EXCLUSIVE MODE");
        try {
          const later = await request(server.base, "GET", "/api/patients", { cookie, timeoutMs: 8_000 }).catch(
            (e: Error) => ({ status: 0, body: `${e.message} (startup ran again and waited on schema_migrations?)` }),
          );
          expect(later.status, JSON.stringify(later.body).slice(0, 200)).toBe(200);
        } finally {
          await locker.query("ROLLBACK");
        }
      }),
    SERVER_START_MS + 60_000,
  );
});
