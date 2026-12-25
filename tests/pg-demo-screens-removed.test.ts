import pg from "pg";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, migrate, signIn, withServerOnFreshDb, type Server, type TestDb } from "./pg/harness.mjs";

// T1, T2, T3, T6 and T7 of #262 (Remove the appointments, billing and
// inventory screens), through `next start` on a fresh database, written
// before the implementation, in a separate session, from the approved spec.
// PR 262-0 ships them with no app code, so T1, T2 and T3 are red on main by
// design, until 262a merges; T6 and T7 are guards and are green on main.
//
// What each does on main, where the three screens, their sidebar items and
// their API routes still exist:
//  - T1: GET /api/appointments (and the other first requests) answers 200,
//    not 404, and the POSTs and PATCHes answer 201 and 200 and change rows.
//  - T2: /appointments, /billing and /inventory answer 200 for a signed-in
//    account and 307 to /signin with no cookie or a malformed one, not 404.
//  - T3: the sidebar of /dashboard links to /appointments, /billing and
//    /inventory and carries their three labels.
//  - T6 (guard): the seeded rows and two rows inserted by SQL are still in
//    their tables and in the owner's export; a therapist's export is 403.
//  - T7 (guard): /subscription is 200 for the owner; the owner's download of a
//    subscription invoice answers as it does on main; an unknown number is
//    404 and a therapist is refused with 403.
//
// Each test starts one server on its own fresh database
// (`withServerOnFreshDb`) and signs its accounts in with the harness's
// `signIn` (SQL, through the real auth_session_create). Rows of the three
// tables are inserted as admin with SQL. T4 and T5 are in
// pg-patient-file-client.test.ts, T8 in demo-screens-removed-static.test.ts.
//
// The tests import no app code: everything goes through HTTP or SQL.

const TIMEOUT = SERVER_START_MS + 120_000;

/** The three removed areas, as the URL segment each one has. */
const AREAS = ["appointments", "invoices", "inventory"] as const;

/** The three removed page routes. */
const PAGES = ["/appointments", "/billing", "/inventory"];
/** The sidebar labels of those pages, copied byte for byte. */
const REMOVED_LABELS = ["المواعيد والاستقبال", "الفوترة والمدفوعات", "المخزون"];

type Answer = { status: number; text: string; headers: Headers };

/** One request, never following a redirect. `cookie` is sent as the Cookie header. */
async function call(server: Server, method: string, urlPath: string, cookie: string | null, body?: unknown): Promise<Answer> {
  const headers: Record<string, string> = {};
  if (cookie !== null) headers.cookie = cookie;
  if (body !== undefined) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(server.base + urlPath, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    throw new Error(`${method} ${urlPath} got no response within 20000 ms: ${(e as Error).message}`);
  }
  return { status: res.status, text: await res.text(), headers: res.headers };
}

/** One admin transaction on its own connection. */
async function adminTx<T>(db: TestDb, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/** Every row of the three tables, as text, sorted: "nothing changed" compares this before and after. */
async function snapshot(db: TestDb): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const table of AREAS) {
    out[table] = (await db.query(`SELECT t::text AS r FROM ${table} t ORDER BY 1`)).map((r) => r.r as string);
  }
  return out;
}

/** An appointment, an invoice and an inventory item of c1, inserted as admin, with text that appears nowhere else. */
async function insertDemoRows(db: TestDb, tag: string) {
  await db.query(
    `INSERT INTO appointments(id, "patientId", date, time, type, status, clinic_id) VALUES ($1, 'p1', '2026-12-20', '08:30', $2, 'محجوز', 'c1')`,
    [`a_${tag}`, `نوع موعد فريد ${tag}`],
  );
  await db.query(
    `INSERT INTO invoices(id, "patientId", date, items, total, paid, clinic_id) VALUES ($1, 'p1', '2026-12-20', $2, 7654, 0, 'c1')`,
    [`i_${tag}`, JSON.stringify([{ desc: `بند فاتورة فريد ${tag}`, amount: 7654 }])],
  );
  await db.query(`INSERT INTO inventory(id, name, qty, min, unit, clinic_id) VALUES ($1, $2, 3, 1, 'قطعة', 'c1')`, [
    `n_${tag}`,
    `صنف فريد ${tag}`,
  ]);
}

/** A c1 owner and a c1 therapist, signed in. */
async function accounts({ db, server }: { db: TestDb; server: Server }) {
  await migrate(server.base);
  const o1 = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
  const t1 = await signIn(server.base, db, { clinicId: "c1", role: "therapist" });
  return { o1, t1 };
}

describe("the appointments, billing and inventory screens are gone (#262)", () => {
  it(
    "T1: as a c1 owner and as a c1 therapist, every request to /api/appointments, /api/invoices and /api/inventory (GET, POST, and PATCH of a1, i1, n1 and unknown ids) answers 404, and the three tables are unchanged",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const { db, server } = ctx;
        const { o1, t1 } = await accounts(ctx);
        await insertDemoRows(db, "t1");
        const before = await snapshot(db);
        expect(
          Object.fromEntries(Object.entries(before).map(([t, rows]) => [t, rows.length > 0])),
          "fixture: each table has rows",
        ).toEqual({ appointments: true, invoices: true, inventory: true });

        const requests: [string, string, unknown?][] = [
          ["GET", "/api/appointments"],
          ["GET", "/api/invoices"],
          ["GET", "/api/inventory"],
          ["POST", "/api/appointments", { patientId: "p1", date: "2026-12-21", time: "09:00", type: "متابعة" }],
          ["POST", "/api/invoices", { patientId: "p1", desc: "جلسة", amount: 150 }],
          ["POST", "/api/inventory", { name: "شاش", qty: 2, min: 1 }],
          ["PATCH", "/api/appointments/a1", { status: "حضر" }],
          ["PATCH", "/api/invoices/i1", { paid: true }],
          ["PATCH", "/api/inventory/n1", { delta: 1 }],
          ["PATCH", "/api/appointments/a-unknown", { status: "حضر" }],
          ["PATCH", "/api/invoices/i-unknown", { paid: true }],
          ["PATCH", "/api/inventory/n-unknown", { delta: 1 }],
        ];
        const actual: Record<string, number> = {};
        const expected: Record<string, number> = {};
        for (const [who, cookie] of [
          ["owner", o1.cookie],
          ["therapist", t1.cookie],
        ] as const) {
          for (const [method, url, body] of requests) {
            const label = `${who} ${method} ${url}`;
            actual[label] = (await call(server, method, url, cookie, body)).status;
            expected[label] = 404;
          }
        }
        expect(actual, "status of each request").toEqual(expected);
        expect(await snapshot(db), "the three tables, after").toEqual(before);
      }),
    TIMEOUT,
  );

  it(
    "T2: /appointments, /billing and /inventory answer 404 for an owner, a therapist, no cookie and a malformed cookie",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const { server } = ctx;
        const { o1, t1 } = await accounts(ctx);
        const cookies: [string, string | null][] = [
          ["an owner", o1.cookie],
          ["a therapist", t1.cookie],
          ["no cookie", null],
          ["a malformed cookie", "mada_session=not-a-session"],
        ];
        const actual: Record<string, number> = {};
        const expected: Record<string, number> = {};
        for (const [who, cookie] of cookies) {
          for (const page of PAGES) {
            const label = `GET ${page} with ${who}`;
            actual[label] = (await call(server, "GET", page, cookie)).status;
            expected[label] = 404;
          }
        }
        expect(actual).toEqual(expected);
      }),
    TIMEOUT,
  );

  it(
    "T3: the sidebar links to dashboard, patients, session, followup (and, for the owner, staff, subscription and settings) and to no removed screen, and carries none of the three removed labels",
    () =>
      withServerOnFreshDb(async (ctx) => {
        const { server } = ctx;
        const { o1, t1 } = await accounts(ctx);

        /** The `<nav class="nav">` element of the page's HTML. */
        const sidebar = (html: string): string => {
          const m = /<nav\b[^>]*\bclass="nav"[^>]*>([\s\S]*?)<\/nav>/.exec(html);
          return m ? m[1] : "";
        };
        const hrefs = (nav: string) => [...nav.matchAll(/\bhref="([^"]+)"/g)].map((m) => m[1]);

        const seen: Record<string, unknown> = {};
        const want: Record<string, unknown> = {};
        for (const [who, cookie, links] of [
          // #267 (PR 267-0): the owner also has /settings. Red on main until 267a merges.
          // #276 (PR 276-0): and /impact, before the team item. Red on main until 276a merges.
          ["owner", o1.cookie, ["/dashboard", "/patients", "/session", "/followup", "/impact", "/staff", "/subscription", "/settings"]],
          ["therapist", t1.cookie, ["/dashboard", "/patients", "/session", "/followup"]],
        ] as const) {
          const page = await call(server, "GET", "/dashboard", cookie);
          const nav = sidebar(page.text);
          seen[`${who} GET /dashboard`] = page.status;
          want[`${who} GET /dashboard`] = 200;
          seen[`${who} sidebar hrefs`] = hrefs(nav);
          want[`${who} sidebar hrefs`] = [...links];
          seen[`${who} removed labels in the sidebar`] = REMOVED_LABELS.filter((l) => nav.includes(l));
          want[`${who} removed labels in the sidebar`] = [];
          seen[`${who} removed hrefs anywhere in the sidebar`] = PAGES.filter((h) => nav.includes(`href="${h}"`));
          want[`${who} removed hrefs anywhere in the sidebar`] = [];
        }
        expect(seen).toEqual(want);
      }),
    TIMEOUT,
  );

  it(
    "T6: the demo rows stay: the seeded rows and two rows inserted by SQL are still in the three tables and in the owner's export, and a therapist's export is 403",
    () =>
      withServerOnFreshDb(async (ctx) => {
        // A guard: green on main and after 262a. The data stays, and #132's
        // export still carries it.
        const { db, server } = ctx;
        const { o1, t1 } = await accounts(ctx);
        await insertDemoRows(db, "t6");

        const ids = async (table: string) => (await db.query(`SELECT id FROM ${table} WHERE clinic_id = 'c1'`)).map((r) => r.id as string).sort();
        const inSql = { appointments: await ids("appointments"), invoices: await ids("invoices"), inventory: await ids("inventory") };
        expect(
          {
            "seeded a1 and a_t6": ["a1", "a_t6"].every((i) => inSql.appointments.includes(i)),
            "seeded i1 and i_t6": ["i1", "i_t6"].every((i) => inSql.invoices.includes(i)),
            "seeded n1 and n_t6": ["n1", "n_t6"].every((i) => inSql.inventory.includes(i)),
          },
          "the rows in SQL",
        ).toEqual({ "seeded a1 and a_t6": true, "seeded i1 and i_t6": true, "seeded n1 and n_t6": true });

        const file = await call(server, "GET", "/api/export", o1.cookie);
        expect(file.status, `the owner's export: ${file.text.slice(0, 200)}`).toBe(200);
        const data = JSON.parse(file.text) as {
          appointments: { id: string; type: string }[];
          invoices: { id: string }[];
          inventory: { id: string; name: string }[];
        };
        const ofExport = {
          appointments: data.appointments.map((r) => r.id).sort(),
          invoices: data.invoices.map((r) => r.id).sort(),
          inventory: data.inventory.map((r) => r.id).sort(),
        };
        expect(ofExport, "the owner's export lists the same rows as SQL").toEqual(inSql);
        expect(data.appointments.find((r) => r.id === "a_t6")?.type, "the unique appointment text").toBe("نوع موعد فريد t6");
        expect(data.inventory.find((r) => r.id === "n_t6")?.name, "the unique inventory text").toBe("صنف فريد t6");

        const refused = await call(server, "GET", "/api/export", t1.cookie);
        expect({ status: refused.status, body: refused.text }, "a therapist's export").toEqual({
          status: 403,
          body: '{"error":"forbidden"}',
        });
      }),
    TIMEOUT,
  );

  it(
    "T7: Mada's own subscription is unchanged: /subscription is 200 for the owner, a subscription invoice downloads with its status and headers, an unknown number is 404 and a therapist is refused with 403",
    () =>
      withServerOnFreshDb(async (ctx) => {
        // A guard: green on main and after 262a. The statuses and headers are
        // those of GET /api/subscription/invoices/[number] on main (#137).
        const { db, server } = ctx;
        const { o1, t1 } = await accounts(ctx);
        const n = await adminTx(db, async (client) => {
          const number = Number(
            (
              await client.query(
                `INSERT INTO subscription_invoices(clinic_id, period_start, period_end, subtotal_halalas, vat_rate_basis_points, vat_halalas, total_halalas, status)
                 VALUES ('c1', '2027-01-17T21:00:00Z', '2027-02-14T21:00:00Z', 15000, 0, 0, 15000, 'open') RETURNING number`,
              )
            ).rows[0].number,
          );
          await client.query(
            `INSERT INTO subscription_invoice_lines(invoice_number, clinic_id, line_no, kind, description, quantity, unit_price_halalas, amount_halalas)
             VALUES ($1, 'c1', 1, 'seats', 'مقاعد العيادة', 1, 15000, 15000)`,
            [number],
          );
          return number;
        });

        const headersOf = (a: Answer) => ({
          status: a.status,
          "content-type": a.headers.get("content-type"),
          "content-disposition": a.headers.get("content-disposition"),
          "cache-control": a.headers.get("cache-control"),
          "x-content-type-options": a.headers.get("x-content-type-options"),
          "content-security-policy": a.headers.get("content-security-policy"),
        });

        const page = await call(server, "GET", "/subscription", o1.cookie);
        expect({ status: page.status, html: (page.headers.get("content-type") ?? "").includes("text/html") }, "owner GET /subscription").toEqual({
          status: 200,
          html: true,
        });

        const file = await call(server, "GET", `/api/subscription/invoices/${n}`, o1.cookie);
        expect(headersOf(file), "the owner's download").toEqual({
          status: 200,
          "content-type": "text/html; charset=utf-8",
          "content-disposition": `attachment; filename="mada-invoice-${n}.html"`,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'",
        });
        expect(file.text, "the download is the invoice of its number").toContain(`data-invoice="number"`);

        const unknown = await call(server, "GET", "/api/subscription/invoices/987654", o1.cookie);
        expect(
          { status: unknown.status, body: unknown.text, "cache-control": unknown.headers.get("cache-control") },
          "an unknown number",
        ).toEqual({ status: 404, body: '{"error":"not_found"}', "cache-control": "no-store" });

        const refused = await call(server, "GET", `/api/subscription/invoices/${n}`, t1.cookie);
        expect(
          { status: refused.status, body: refused.text, "cache-control": refused.headers.get("cache-control") },
          "a therapist's download",
        ).toEqual({ status: 403, body: '{"error":"forbidden"}', "cache-control": "no-store" });
      }),
    TIMEOUT,
  );
});
