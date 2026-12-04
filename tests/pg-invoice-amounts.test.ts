import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { describe, expect, it } from "vitest";
import {
  SERVER_START_MS,
  createTestDb,
  request,
  signIn,
  testDatabaseUrl,
  withCleanup,
  withServerOnFreshDb,
  type TestDb,
} from "./pg/harness.mjs";

// T1–T6 of #26 (store invoice amounts as numeric, not double precision),
// written before the implementation, in a separate session, from the
// approved spec (v2, issuecomment-7414107352, with the amendments of the
// approval, issuecomment-7414278049). PR 26-0 ships them with no app code
// and no migration, so every one is red on main by design, until 26a merges.
// T7 and T8 are edits to pg-migrations.test.ts and pg-clinic-schema.test.ts;
// T9 is the baseline replay, unchanged.
//
// What each does on main, where `invoices.total` is double precision, the
// route takes any non-negative JS number and zeroes everything else, and
// neither lib/amount.ts nor migrations/0009_invoice_amounts.sql exists:
//  - T1: every valid amount gets 201 with the right numbers, so the HTTP
//    part passes; then `total::text` is "150.5", "0.1" and so on, not
//    "150.50", "0.10", and the SUM of the 0.1 and 0.2 rows is
//    "0.30000000000000004", not "0.30".
//  - T2: every invalid amount gets 201, not 400 invalid_amount: 150.505 is
//    stored as given, `1e400` as Infinity, and non-numbers, negatives and the
//    absent key as 0; the unknown-patient order row gets 404.
//  - T3, T4, T5: reading migrations/0009_invoice_amounts.sql throws ENOENT.
//  - T6: lib/amount.ts is missing.
//
// T1 and T2 each start their own server on a fresh database (the harness's
// `withServerOnFreshDb`) and sign a new account in to c1 with SQL (`signIn`).
// The seed puts p1–p3 in c1 and invoice i1 (300, for p2). Every response
// (status and full body) is asserted before the SQL that checks what was
// written. SQL totals are compared as `total::text`; API amounts by `typeof`
// and value.
//
// T3–T5 start no server. Each applies 0001–0008 as the owner of a fresh
// database, a new BYPASSRLS role, the way O10 in pg-staff-admin.test.ts does,
// inserts rows as that owner, then applies 0009 as the runner would: the
// file's text in one `query` call inside BEGIN … COMMIT. The test's own reads
// run as admin, which sees every row under FORCE RLS.
//
// The tests import no app code (D13): on main lib/amount.ts doesn't exist,
// and an import would break the typecheck and `next build`. T6 reads source
// files as text. The helpers below are copied from pg-staff-admin.test.ts;
// nothing is shared.

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** One server, a few dozen requests. */
const SERVER_TEST_MS = SERVER_START_MS + 60_000;
/** A test with no server. */
const NO_SERVER_MS = 120_000;

const CREATED_AT = "2026-12-01T09:00:00.000Z";

/** The clinic's calendar date, as the API writes it. */
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const INVALID_AMOUNT = { status: 400, body: { error: "invalid_amount" } };
const INVALID_BODY = { status: 400, body: { error: "invalid_body" } };

/**
 * The six ASCII characters backslash, u, 0, 0, 0, 0: the JSON escape for
 * U+0000, built from char codes so this file never holds the character
 * itself, nor a source escape that an editor could turn into it.
 */
const JSON_NUL_ESCAPE = String.fromCharCode(92) + "u0000";

type Row = Record<string, unknown>;
type Defer = (cleanup: () => unknown) => void;

/** Status and body only, so a mismatch prints both. */
const answer = (res: { status: number; body: unknown }) => ({ status: res.status, body: res.body });

async function countInvoices(db: TestDb): Promise<number> {
  const [{ n }] = await db.query(`SELECT count(*)::int AS n FROM invoices`);
  return n as number;
}

/* ─── SQL helpers (O10's, from pg-staff-admin.test.ts) ─────────────────── */

async function runOn(connectionString: string, sql: string, params?: unknown[]): Promise<Row[]> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    return (await client.query(sql, params)).rows as Row[];
  } finally {
    await client.end();
  }
}

type PgErr = { code?: string; message: string };

/** The error a step fails with, or null when it succeeds. */
async function pgError(run: () => Promise<unknown>): Promise<PgErr | null> {
  try {
    await run();
    return null;
  } catch (e) {
    const err = e as PgErr;
    return { code: err.code, message: err.message };
  }
}

/** `url` with another role as its user. Trust auth locally and in CI, so no password. */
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
 * attributes. Cleanups run in reverse: the database is dropped first, then
 * the role, which by then owns nothing.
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

const BEFORE_0009 = [
  "0001_init.sql",
  "0002_clinics.sql",
  "0003_rls.sql",
  "0004_staff.sql",
  "0005_login_codes.sql",
  "0006_auth_sessions.sql",
  "0007_session_staff.sql",
  "0008_manage_staff.sql",
];
const MIGRATION = "0009_invoice_amounts.sql";

/** A database owned by a new BYPASSRLS role, with 0001–0008 applied as that role. */
async function ownedDbBefore0009(defer: Defer) {
  const owned = await dbOwnedByNewRole(defer, "LOGIN NOSUPERUSER BYPASSRLS");
  expect(await applyEach(owned.url, BEFORE_0009), `0001–0008 as ${owned.role}`).toEqual(applied(BEFORE_0009));
  return owned;
}

/** Inserts a patient as `url` (the owner). */
async function insertPatient(url: string, id: string, clinicId: string) {
  await runOn(url, `INSERT INTO patients(id, name, "caseKey", "createdAt", clinic_id) VALUES ($1, $2, 'back', $3, $4)`, [
    id,
    "مريض اختبار",
    CREATED_AT,
    clinicId,
  ]);
}

/** Inserts an invoice as `url` (the owner). `total` is the text of a float8, cast in SQL. */
async function insertInvoice(
  url: string,
  inv: { id: string; patientId: string; clinicId: string; total: string; items: string },
) {
  await runOn(
    url,
    `INSERT INTO invoices(id, "patientId", date, items, total, paid, clinic_id)
     VALUES ($1, $2, '2026-11-12', $3, $4::double precision, 0, $5)`,
    [inv.id, inv.patientId, inv.items, inv.total, inv.clinicId],
  );
}

/** invoices.total in the catalog: its type as `format_type` prints it, NOT NULL, and its default's expression. */
async function totalColumn(db: TestDb) {
  const [col] = await db.query(
    `SELECT format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS "notNull",
            pg_get_expr(d.adbin, d.adrelid) AS "defaultExpr"
     FROM pg_attribute a
     LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attrelid = 'public.invoices'::regclass AND a.attname = 'total' AND NOT a.attisdropped`,
  );
  return col as { type: string; notNull: boolean; defaultExpr: string | null };
}

const totalType = async (db: TestDb) => (await totalColumn(db)).type;

/** Every invoices row, as admin. */
const allInvoices = (db: TestDb) => db.query(`SELECT * FROM invoices ORDER BY id COLLATE "C"`);

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("invoice amounts are exact decimals (#26)", () => {
  it(
    "T1: POST accepts valid amounts and stores them exactly at scale 2; the API still returns numbers, for the seed and a finished session too",
    () =>
      withServerOnFreshDb(async ({ db, server }) => {
        // On main every POST gets 201 and every number is right, so the HTTP
        // part passes. The SQL part is red: total::text is "150.5", "0.1" …
        // (double precision), and the SUM is "0.30000000000000004".
        const { cookie } = await signIn(server.base, db, { clinicId: "c1" });

        type Valid = { label: string; send: { json: number } | { raw: string }; value: number; text: string };
        const VALID: Valid[] = [
          { label: "150.5", send: { json: 150.5 }, value: 150.5, text: "150.50" },
          { label: "0.1", send: { json: 0.1 }, value: 0.1, text: "0.10" },
          { label: "0.2", send: { json: 0.2 }, value: 0.2, text: "0.20" },
          { label: "0.07", send: { json: 0.07 }, value: 0.07, text: "0.07" },
          { label: "1.15", send: { json: 1.15 }, value: 1.15, text: "1.15" },
          { label: "4.35", send: { json: 4.35 }, value: 4.35, text: "4.35" },
          { label: "9999999999.99", send: { json: 9999999999.99 }, value: 9999999999.99, text: "9999999999.99" },
          { label: "0", send: { json: 0 }, value: 0, text: "0.00" },
          // Raw JSON text: JSON.stringify(-0) is "0", so -0 can only be sent raw.
          { label: "raw -0", send: { raw: "-0" }, value: 0, text: "0.00" },
          { label: "raw 150.50", send: { raw: "150.50" }, value: 150.5, text: "150.50" },
          { label: "raw 1e2", send: { raw: "1e2" }, value: 100, text: "100.00" },
        ];

        const ids: string[] = [];
        for (const v of VALID) {
          const opts =
            "json" in v.send
              ? { cookie, body: { patientId: "p1", amount: v.send.json } }
              : { cookie, raw: new TextEncoder().encode(`{"patientId":"p1","amount":${v.send.raw}}`) };
          const res = await request(server.base, "POST", "/api/invoices", opts);
          expect(answer(res), `POST /api/invoices with amount ${v.label}`).toEqual({
            status: 201,
            body: {
              invoice: {
                id: expect.any(String),
                patientId: "p1",
                date: expect.stringMatching(DATE),
                items: [{ desc: "جلسة", amount: v.value }],
                total: v.value,
                paid: false,
              },
            },
          });
          expect(
            { total: typeof res.body.invoice.total, item: typeof res.body.invoice.items[0].amount },
            `amount ${v.label}: typeof in the answer`,
          ).toEqual({ total: "number", item: "number" });
          ids.push(res.body.invoice.id as string);
        }

        // GET /api/invoices and GET /api/patients/p1: the same ids, totals as numbers.
        const totalsIn = (list: { id: string; total: unknown }[]) =>
          Object.fromEntries(list.map((i) => [i.id, { typeof: typeof i.total, total: i.total }]));
        const wanted = Object.fromEntries(VALID.map((v, k) => [ids[k], { typeof: "number", total: v.value }]));

        const all = await request(server.base, "GET", "/api/invoices", { cookie });
        expect(all.status, `GET /api/invoices: ${JSON.stringify(all.body).slice(0, 300)}`).toBe(200);
        const allTotals = totalsIn(all.body.invoices);
        expect(
          Object.fromEntries(ids.map((id) => [id, allTotals[id]])),
          "GET /api/invoices: the posted invoices' totals",
        ).toEqual(wanted);
        expect(allTotals.i1, "GET /api/invoices: seed invoice i1").toEqual({ typeof: "number", total: 300 });

        const p1 = await request(server.base, "GET", "/api/patients/p1", { cookie });
        expect(p1.status, `GET /api/patients/p1: ${JSON.stringify(p1.body).slice(0, 300)}`).toBe(200);
        const p1Totals = totalsIn(p1.body.invoices);
        expect(
          Object.fromEntries(ids.map((id) => [id, p1Totals[id]])),
          "GET /api/patients/p1: the posted invoices' totals",
        ).toEqual(wanted);

        // Finishing a session writes its own invoice (finishSession), of 300.
        const created = await request(server.base, "POST", "/api/sessions", { cookie, body: { patientId: "p1" } });
        expect(created.status, `POST /api/sessions: ${JSON.stringify(created.body).slice(0, 300)}`).toBe(201);
        const sessionId = created.body.session.id as string;
        const finished = await request(server.base, "POST", `/api/sessions/${sessionId}/finish`, { cookie });
        expect(finished.status, `POST /finish: ${JSON.stringify(finished.body).slice(0, 300)}`).toBe(200);
        const afterFinish = await request(server.base, "GET", "/api/invoices", { cookie });
        expect(afterFinish.status, "GET /api/invoices after /finish").toBe(200);
        const known = new Set(Object.keys(allTotals));
        const fromFinish = (afterFinish.body.invoices as { id: string; total: unknown }[]).filter((i) => !known.has(i.id));
        expect(
          fromFinish.map((i) => ({ typeof: typeof i.total, total: i.total })),
          "GET /api/invoices: the one invoice /finish created",
        ).toEqual([{ typeof: "number", total: 300 }]);
        const finishId = fromFinish[0].id;

        // SQL, as admin.
        const rows = await db.query(`SELECT id, total::text AS total, items FROM invoices WHERE id = ANY($1)`, [ids]);
        const byId = new Map(rows.map((r) => [r.id as string, r]));
        expect(
          ids.map((id) => byId.get(id)?.total),
          "total::text of each posted invoice, in order",
        ).toEqual(["150.50", "0.10", "0.20", "0.07", "1.15", "4.35", "9999999999.99", "0.00", "0.00", "150.50", "100.00"]);
        expect(
          ids.map((id) => (JSON.parse(String(byId.get(id)?.items)) as { amount: unknown }[]).map((it) => it.amount)),
          "each posted invoice's item amounts, parsed",
        ).toEqual(VALID.map((v) => [v.value]));

        const [{ sum }] = await db.query(`SELECT SUM(total)::text AS sum FROM invoices WHERE id = ANY($1)`, [
          [ids[1], ids[2]],
        ]);
        expect(sum, "SUM(total) over the 0.1 and 0.2 invoices").toBe("0.30");

        const extra = await db.query(`SELECT id, total::text AS total FROM invoices WHERE id = ANY($1) ORDER BY id COLLATE "C"`, [
          ["i1", finishId],
        ]);
        expect(
          Object.fromEntries(extra.map((r) => [r.id === "i1" ? "seed i1" : "from /finish", r.total])),
          "total::text of the seed invoice and the finished session's invoice",
        ).toEqual({ "seed i1": "300.00", "from /finish": "300.00" });
      }),
    SERVER_TEST_MS,
  );

  it(
    "T2: POST refuses invalid amounts with 400 invalid_amount and writes nothing; the amount is checked after patientId and before the patient lookup",
    () =>
      withServerOnFreshDb(async ({ db, server }) => {
        // On main every amount below gets 201 and a row is written: 150.505
        // as given, 1e400 as Infinity, and non-numbers, negatives and the
        // absent key as 0. The unknown-patient row gets 404.
        const { cookie } = await signIn(server.base, db, { clinicId: "c1" });
        const before = await countInvoices(db);
        const post = (opts: Parameters<typeof request>[3]) => request(server.base, "POST", "/api/invoices", opts);
        const json = (amount: unknown) => post({ cookie, body: { patientId: "p1", amount } });
        const raw = (amountText: string) =>
          post({ cookie, raw: new TextEncoder().encode(`{"patientId":"p1","amount":${amountText}}`) });

        const actual = {
          "150.505": answer(await json(150.505)),
          "0.001": answer(await json(0.001)),
          "0.1 + 0.2": answer(await json(0.1 + 0.2)),
          "1.005": answer(await json(1.005)),
          "9999999999.995": answer(await json(9999999999.995)),
          "10000000000": answer(await json(10000000000)),
          "raw 1e400": answer(await raw("1e400")),
          "-0.01": answer(await json(-0.01)),
          "-1": answer(await json(-1)),
          'the string "300"': answer(await json("300")),
          'the string "150.50"': answer(await json("150.50")),
          null: answer(await json(null)),
          true: answer(await json(true)),
          "{}": answer(await json({})),
          "[300]": answer(await json([300])),
          "the amount key absent": answer(await post({ cookie, body: { patientId: "p1" } })),
          "order: unknown patient, amount 150.505": answer(
            await post({ cookie, body: { patientId: "p-unknown", amount: 150.505 } }),
          ),
          "order: no patientId, amount 150.505": answer(await post({ cookie, body: { amount: 150.505 } })),
        };
        expect(actual).toEqual({
          "150.505": INVALID_AMOUNT,
          "0.001": INVALID_AMOUNT,
          "0.1 + 0.2": INVALID_AMOUNT,
          "1.005": INVALID_AMOUNT,
          "9999999999.995": INVALID_AMOUNT,
          "10000000000": INVALID_AMOUNT,
          "raw 1e400": INVALID_AMOUNT,
          "-0.01": INVALID_AMOUNT,
          "-1": INVALID_AMOUNT,
          'the string "300"': INVALID_AMOUNT,
          'the string "150.50"': INVALID_AMOUNT,
          null: INVALID_AMOUNT,
          true: INVALID_AMOUNT,
          "{}": INVALID_AMOUNT,
          "[300]": INVALID_AMOUNT,
          "the amount key absent": INVALID_AMOUNT,
          "order: unknown patient, amount 150.505": INVALID_AMOUNT,
          "order: no patientId, amount 150.505": INVALID_BODY,
        });

        expect(await countInvoices(db), "invoices rows, before and after").toBe(before);
      }),
    SERVER_TEST_MS,
  );

  it(
    "T3: 0009 converts existing totals to numeric(12,2) and item amounts by the same path, leaves untouched and corrupt items byte for byte, and keeps grants, RLS and the policy",
    () =>
      withCleanup(async (defer) => {
        // No server. On main reading migrations/0009_invoice_amounts.sql
        // throws ENOENT.
        const { db, url } = await ownedDbBefore0009(defer);

        await runOn(url, `INSERT INTO clinics(id, name, "createdAt") VALUES ('c2', 'عيادة ثانية', $1)`, [CREATED_AT]);
        await insertPatient(url, "pa1", "c1");
        await insertPatient(url, "pb1", "c2");

        type Case = {
          id: string;
          clinicId: "c1" | "c2";
          total: string;
          items: string;
          totalAfter: string;
          /** null: the items text stays byte-identical. Otherwise what it parses to. */
          itemsAfter: unknown[] | null;
        };
        const CASES: Case[] = [
          { id: "i1", clinicId: "c1", total: "150.5", items: '[{"desc":"جلسة","amount":150.5}]', totalAfter: "150.50", itemsAfter: null },
          {
            id: "i2",
            clinicId: "c1",
            total: "0.30000000000000004",
            items: '[{"desc":"جلسة","amount":0.30000000000000004}]',
            totalAfter: "0.30",
            itemsAfter: [{ desc: "جلسة", amount: 0.3 }],
          },
          {
            id: "i3",
            clinicId: "c1",
            total: "150.505",
            items: '[{"desc":"جلسة","amount":10},{"desc":"أداة","amount":150.505}]',
            totalAfter: "150.51",
            itemsAfter: [
              { desc: "جلسة", amount: 10 },
              { desc: "أداة", amount: 150.51 },
            ],
          },
          // A c2 row: a loop that skipped other clinics' rows would leave it.
          {
            id: "i4",
            clinicId: "c2",
            total: "300.005",
            items: '[{"desc":"جلسة","amount":300.005}]',
            totalAfter: "300.01",
            itemsAfter: [{ desc: "جلسة", amount: 300.01 }],
          },
          { id: "i5", clinicId: "c1", total: "0", items: "[]", totalAfter: "0.00", itemsAfter: null },
          { id: "i6", clinicId: "c1", total: "250.5", items: "not json", totalAfter: "250.50", itemsAfter: null },
          {
            id: "i7",
            clinicId: "c1",
            total: "2.675",
            items: '[{"desc":"x","amount":"2.675"},{"desc":"y"},7]',
            totalAfter: "2.68",
            itemsAfter: null,
          },
          { id: "i8", clinicId: "c1", total: "1.005", items: "[]", totalAfter: "1.01", itemsAfter: null },
          // The same path as the total: 0.12499999999999999 is 0.13 for both.
          {
            id: "i9",
            clinicId: "c1",
            total: "0.12499999999999999",
            items: '[{"desc":"x","amount":0.12499999999999999}]',
            totalAfter: "0.13",
            itemsAfter: [{ desc: "x", amount: 0.13 }],
          },
          // jsonb refuses the U+0000 escape (22P05): the row is left, and its
          // item and total then disagree, which the spec accepts.
          {
            id: "i10",
            clinicId: "c1",
            total: "150.505",
            items: `[{"desc":"a${JSON_NUL_ESCAPE}b","amount":150.505}]`,
            totalAfter: "150.51",
            itemsAfter: null,
          },
          // An object, not an array.
          {
            id: "i11",
            clinicId: "c1",
            total: "150.505",
            items: '{"desc":"x","amount":150.505}',
            totalAfter: "150.51",
            itemsAfter: null,
          },
          // Deeper than the parser allows (54001).
          { id: "i12", clinicId: "c1", total: "1", items: "[".repeat(300000), totalAfter: "1.00", itemsAfter: null },
        ];
        expect(JSON_NUL_ESCAPE, "i10's escape: six ASCII characters").toHaveLength(6);
        for (const c of CASES) {
          await insertInvoice(url, { id: c.id, patientId: c.clinicId === "c1" ? "pa1" : "pb1", clinicId: c.clinicId, total: c.total, items: c.items });
        }

        const policies = (d: TestDb) =>
          d.query(
            `SELECT polname, polcmd, polpermissive, polroles::text AS roles,
                    pg_get_expr(polqual, polrelid) AS qual, pg_get_expr(polwithcheck, polrelid) AS "withCheck"
             FROM pg_policy WHERE polrelid = 'public.invoices'::regclass ORDER BY polname`,
          );
        const policiesBefore = await policies(db);
        expect(policiesBefore.length, "invoices has a policy before 0009").toBeGreaterThan(0);
        const without = (rows: Row[]) =>
          rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== "total" && k !== "items")));
        const otherColumnsBefore = without(await allInvoices(db));
        expect(otherColumnsBefore, "rows before 0009").toHaveLength(CASES.length);

        expect(await applyEach(url, [MIGRATION]), `${MIGRATION} as the BYPASSRLS owner`).toEqual(applied([MIGRATION]));

        const after = new Map((await db.query(`SELECT id, total::text AS total, items FROM invoices`)).map((r) => [r.id as string, r]));
        expect(
          Object.fromEntries(CASES.map((c) => [c.id, after.get(c.id)?.total])),
          "total::text after 0009",
        ).toEqual(Object.fromEntries(CASES.map((c) => [c.id, c.totalAfter])));
        expect(
          Object.fromEntries(
            CASES.map((c) => {
              const text = String(after.get(c.id)?.items);
              return [c.id, c.itemsAfter === null ? { "byte-identical": text === c.items } : { parsed: JSON.parse(text) }];
            }),
          ),
          "items after 0009",
        ).toEqual(
          Object.fromEntries(
            CASES.map((c) => [c.id, c.itemsAfter === null ? { "byte-identical": true } : { parsed: c.itemsAfter }]),
          ),
        );
        expect(without(await allInvoices(db)), "every other column of every row").toEqual(otherColumnsBefore);

        const col = await totalColumn(db);
        expect(
          {
            type: col.type,
            notNull: col.notNull,
            default: col.defaultExpr === null ? null : Number((await db.query(`SELECT (${col.defaultExpr}) AS v`))[0].v),
          },
          "invoices.total after 0009",
        ).toEqual({ type: "numeric(12,2)", notNull: true, default: 0 });

        const grants = await db.query(
          `SELECT a.privilege_type AS p
           FROM pg_class c, aclexplode(c.relacl) a
           JOIN pg_roles r ON r.oid = a.grantee
           WHERE c.oid = 'public.invoices'::regclass AND r.rolname = 'mada_app'
           ORDER BY 1`,
        );
        expect(grants.map((g) => g.p), "mada_app's privileges on invoices").toEqual(["INSERT", "SELECT", "UPDATE"]);
        expect(
          await db.query(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.invoices'::regclass`),
          "RLS on invoices",
        ).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
        expect(await policies(db), "pg_policy for invoices").toEqual(policiesBefore);
      }),
    NO_SERVER_MS,
  );

  it(
    "T4: 0009 refuses unrepresentable totals (NaN, ±Infinity, 1e10 or more after rounding) with P0001 naming each, and changes nothing",
    () =>
      withCleanup(async (defer) => {
        // No server. On main reading migrations/0009_invoice_amounts.sql
        // throws ENOENT. No id below is a substring of another.
        const refuses = async (label: string, bad: Record<string, string>) => {
          const { db, url } = await ownedDbBefore0009(defer);
          await insertPatient(url, "pa1", "c1");
          await insertInvoice(url, { id: "ok_row", patientId: "pa1", clinicId: "c1", total: "150.5", items: '[{"desc":"جلسة","amount":150.5}]' });
          for (const [id, total] of Object.entries(bad)) {
            await insertInvoice(url, { id, patientId: "pa1", clinicId: "c1", total, items: "[]" });
          }
          const typeBefore = await totalType(db);
          const rowsBefore = await allInvoices(db);
          expect({ type: typeBefore, rows: rowsBefore.length }, `(${label}) before 0009`).toEqual({
            type: "double precision",
            rows: 1 + Object.keys(bad).length,
          });

          const refused = await pgError(() => applyAs(url, readMigration(MIGRATION)));
          const message = refused?.message ?? "";
          expect(
            {
              code: refused?.code ?? null,
              "message contains numeric(12,2)": message.includes("numeric(12,2)"),
              ...Object.fromEntries(Object.keys(bad).map((id) => [`message contains ${id}`, message.includes(id)])),
              "message contains ok_row": message.includes("ok_row"),
              "total's type after": await totalType(db),
            },
            `(${label}) ${MIGRATION}: ${refused === null ? "applied" : message}`,
          ).toEqual({
            code: "P0001",
            "message contains numeric(12,2)": true,
            ...Object.fromEntries(Object.keys(bad).map((id) => [`message contains ${id}`, true])),
            "message contains ok_row": false,
            "total's type after": "double precision",
          });
          expect(await allInvoices(db), `(${label}) SELECT * after`).toEqual(rowsBefore);
        };

        await refuses("a", {
          nan_row: "NaN",
          pinf_row: "Infinity",
          ninf_row: "-Infinity",
          big_row: "1e10",
          round_row: "9999999999.995",
        });
        await refuses("b", { nan_row: "NaN" });
      }),
    NO_SERVER_MS,
  );

  it(
    "T5: 0009 refuses a migrating role that is neither superuser nor BYPASSRLS with P0001 and changes nothing",
    () =>
      withCleanup(async (defer) => {
        // No server. Under FORCE RLS such an owner sees no invoice rows, so
        // the totals check and the items loop would silently do nothing.
        // On main reading migrations/0009_invoice_amounts.sql throws ENOENT.
        const { db, role, url } = await ownedDbBefore0009(defer);
        // Inserted while the owner still has BYPASSRLS: after NOBYPASSRLS its
        // inserts would fail WITH CHECK.
        await insertPatient(url, "pa1", "c1");
        const i3Items = '[{"desc":"جلسة","amount":10},{"desc":"أداة","amount":150.505}]';
        await insertInvoice(url, { id: "i3", patientId: "pa1", clinicId: "c1", total: "150.505", items: i3Items });
        await runOn(testDatabaseUrl(), `ALTER ROLE ${role} NOBYPASSRLS`);

        const typeBefore = await totalType(db);
        const rowsBefore = await allInvoices(db);
        expect({ type: typeBefore, rows: rowsBefore.length }, "before 0009").toEqual({ type: "double precision", rows: 1 });

        const refused = await pgError(() => applyAs(url, readMigration(MIGRATION)));
        const message = refused?.message ?? "";
        const [i3] = await db.query(`SELECT items FROM invoices WHERE id = 'i3'`);
        expect(
          {
            code: refused?.code ?? null,
            "message matches /superuser/i": /superuser/i.test(message),
            "message matches /BYPASSRLS/i": /BYPASSRLS/i.test(message),
            "message contains the role's name": message.includes(role),
            "total's type after": await totalType(db),
            "i3's items text unchanged": i3?.items === i3Items,
          },
          `${MIGRATION} as ${role} without BYPASSRLS: ${refused === null ? "applied" : message}`,
        ).toEqual({
          code: "P0001",
          "message matches /superuser/i": true,
          "message matches /BYPASSRLS/i": true,
          "message contains the role's name": true,
          "total's type after": "double precision",
          "i3's items text unchanged": true,
        });
        expect(await allInvoices(db), "SELECT * after").toEqual(rowsBefore);
      }),
    NO_SERVER_MS,
  );

  it("T6: amounts are parsed in one place: lib/amount.ts exports parseAmount, the route reads body.amount only through it, and toInvoice reads r.total only through amountFromDb", () => {
    // On main lib/amount.ts is missing.
    const read = (f: string) => readFileSync(path.join(ROOT, f), "utf8");
    const count = (text: string, re: RegExp) => (text.match(re) ?? []).length;

    expect(existsSync(path.join(ROOT, "lib", "amount.ts")), "lib/amount.ts exists").toBe(true);
    const amountTs = read("lib/amount.ts");
    expect(
      /export\s+(?:async\s+)?function\s+parseAmount\b|export\s+(?:const|let|var)\s+parseAmount\b|export\s*\{[^}]*\bparseAmount\b[^}]*\}/.test(
        amountTs,
      ),
      "lib/amount.ts exports parseAmount",
    ).toBe(true);

    const route = read("app/api/invoices/route.ts");
    const inRoute = { "body.amount": count(route, /\bbody\.amount\b/g), "parseAmount(body.amount)": count(route, /\bparseAmount\(\s*body\.amount\s*\)/g) };
    expect(inRoute["parseAmount(body.amount)"], "app/api/invoices/route.ts: parseAmount(body.amount) calls").toBeGreaterThanOrEqual(1);
    expect(inRoute["body.amount"], "app/api/invoices/route.ts: every body.amount is inside parseAmount(body.amount)").toBe(
      inRoute["parseAmount(body.amount)"],
    );

    const sources = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) out.push(...sources(rel));
        else if (entry.isFile() && /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) out.push(rel);
      }
      return out;
    };
    const files = [...sources("app"), ...sources("lib"), ...sources("components")].sort();
    expect(files.length, "source files read").toBeGreaterThan(20);
    const defines = /\bfunction\s+parseAmount\b|\b(?:const|let|var)\s+parseAmount\b/;
    expect(
      files.filter((f) => f !== "lib/amount.ts" && defines.test(read(f))),
      "files other than lib/amount.ts that define parseAmount",
    ).toEqual([]);

    const dbTs = read("lib/server/db.ts");
    const inDb = { "r.total": count(dbTs, /\br\.total\b/g), "amountFromDb(r.total": count(dbTs, /\bamountFromDb\(\s*r\.total\b/g) };
    expect(inDb["amountFromDb(r.total"], "lib/server/db.ts: amountFromDb(r.total) calls").toBeGreaterThanOrEqual(1);
    expect(inDb["r.total"], "lib/server/db.ts: every r.total is inside amountFromDb(").toBe(inDb["amountFromDb(r.total"]);
  });
});
