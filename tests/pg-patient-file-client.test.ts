import { chromium, type Browser, type Page } from "playwright";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, migrate, signIn, withServerOnFreshDb } from "./pg/harness.mjs";

// T4 and T5 of #262 (Remove the appointments, billing and inventory
// screens): the patient file, in a real browser against `next start` on a
// fresh database, written before the implementation, in a separate session,
// from the approved spec. PR 262-0 ships them with no app code, so both are
// red on main by design, until 262a merges:
//  - T4: on main GET /api/patients/p1 returns the keys adherence,
//    appointments, invoices, patient and sessions, not adherence, patient and
//    sessions.
//  - T5: on main /patients/p1 shows the `المواعيد` and `الفواتير` headings,
//    the `موعد جديد` and `فاتورة جديدة` buttons, two drawers, and the two
//    rows inserted by SQL.
//
// One server per test on a fresh database (`withServerOnFreshDb`), accounts
// signed in with SQL (`signIn`), rows inserted as admin. T5's token is handed
// to the browser as the mada_session cookie. The seed's p1 has appointments
// and an invoice of its own; the two extra rows carry unique text, so the
// test can tell them apart from the seed's.
//
// The browser (pg-dashboard-client's): playwright's bundled Chromium headless
// shell, else the installed Google Chrome, else the test fails with both
// errors and the fix. It is never skipped. The tests import no app code.

const TIMEOUT = SERVER_START_MS + 120_000;

const START = "بدء جلسة سريرية";
const PREVIOUS = "الجلسات السابقة";
const UNIQUE_APPOINTMENT = "نوع موعد فريد ٢٦٢";
/** The invoice's total, which the old card showed as Arabic digits and the currency (money()). */
const UNIQUE_INVOICE_TOTAL = 7654;
const UNIQUE_INVOICE_TEXT = "٧٦٥٤";

async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #262 tests.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

async function open(url: string, token: string, defer: (cleanup: () => unknown) => void, base: string): Promise<Page> {
  const browser = await launchBrowser();
  defer(() => browser.close());
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addCookies([{ name: "mada_session", value: token, url: base }]);
  const page = await ctx.newPage();
  await page.goto(`${base}${url}`);
  await page.waitForLoadState("networkidle");
  return page;
}

describe("#262 the patient file has no appointments or invoices", () => {
  it(
    "T4: GET /api/patients/p1 returns exactly adherence, patient and sessions, an unknown id gets the unchanged 404, and one patient_opened row is written",
    () =>
      withServerOnFreshDb(async ({ db, server }) => {
        await migrate(server.base);
        const t1 = await signIn(server.base, db, { clinicId: "c1", role: "therapist" });
        const get = async (id: string) => {
          const res = await fetch(`${server.base}/api/patients/${id}`, { headers: { cookie: t1.cookie }, signal: AbortSignal.timeout(20_000) });
          const text = await res.text();
          return { status: res.status, json: JSON.parse(text) as Record<string, unknown> };
        };
        const opens = async () =>
          Number(
            (
              await db.query(`SELECT count(*)::int AS n FROM audit_events WHERE staff_id = $1 AND patient_id = 'p1' AND kind = 'patient_opened'`, [
                t1.staffId,
              ])
            )[0].n,
          );
        expect(await opens(), "fixture: no open yet").toBe(0);

        const found = await get("p1");
        expect({ status: found.status, keys: Object.keys(found.json).sort() }, "GET /api/patients/p1").toEqual({
          status: 200,
          keys: ["adherence", "patient", "sessions"],
        });
        expect((found.json.patient as { id: string }).id, "the patient").toBe("p1");
        expect(await opens(), "patient_opened rows for t1 and p1").toBe(1);

        const missing = await get("p-unknown");
        expect({ status: missing.status, body: missing.json }, "GET /api/patients/p-unknown").toEqual({
          status: 404,
          body: { error: "not_found" },
        });
        expect(await opens(), "an unknown id writes no row").toBe(1);
      }),
    TIMEOUT,
  );

  it(
    "T5: /patients/p1, with an appointment and an invoice inserted by SQL, shows the start button, the previous sessions card and the demographics, and no appointment or invoice heading, button, drawer or row",
    () =>
      withServerOnFreshDb(async ({ db, server, defer }) => {
        await migrate(server.base);
        await db.query(
          `INSERT INTO appointments(id, "patientId", date, time, type, status, clinic_id) VALUES ('a_t5', 'p1', '2026-12-20', '08:30', $1, 'محجوز', 'c1')`,
          [UNIQUE_APPOINTMENT],
        );
        await db.query(
          `INSERT INTO invoices(id, "patientId", date, items, total, paid, clinic_id) VALUES ('i_t5', 'p1', '2026-12-20', '[]', $1, 0, 'c1')`,
          [UNIQUE_INVOICE_TOTAL],
        );
        const o1 = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
        const page = await open("/patients/p1", o1.token, defer, server.base);
        await page.getByText(PREVIOUS, { exact: true }).first().waitFor({ state: "visible", timeout: 20_000 });

        const text = (await page.locator(".view").textContent()) ?? "";
        const count = (loc: ReturnType<Page["locator"]>) => loc.count();
        expect(
          {
            "start button": await count(page.getByRole("button", { name: START })),
            "previous sessions heading": await count(page.getByRole("heading", { name: PREVIOUS, exact: true })),
            "demographics: the patient's name": text.includes("محمد عبدالله العتيبي"),
            "demographics: the labels": ["الجوال", "العمر / الجنس", "رقم الملف", "نوع الحالة", "الشكوى", "الالتزام"].filter((k) => !text.includes(k)),
          },
          "what stays",
        ).toEqual({
          "start button": 1,
          "previous sessions heading": 1,
          "demographics: the patient's name": true,
          "demographics: the labels": [],
        });
        expect(
          {
            "heading المواعيد": await count(page.getByRole("heading", { name: "المواعيد", exact: true })),
            "heading الفواتير": await count(page.getByRole("heading", { name: "الفواتير", exact: true })),
            "button موعد جديد": await count(page.getByRole("button", { name: "موعد جديد" })),
            "button فاتورة جديدة": await count(page.getByRole("button", { name: "فاتورة جديدة" })),
            "drawers": await count(page.locator(".drawer")),
            "scrims": await count(page.locator(".scrim")),
            "the unique appointment text": text.includes(UNIQUE_APPOINTMENT) || (await page.content()).includes(UNIQUE_APPOINTMENT),
            "the unique invoice total": text.includes(UNIQUE_INVOICE_TEXT),
          },
          "what is gone",
        ).toEqual({
          "heading المواعيد": 0,
          "heading الفواتير": 0,
          "button موعد جديد": 0,
          "button فاتورة جديدة": 0,
          drawers: 0,
          scrims: 0,
          "the unique appointment text": false,
          "the unique invoice total": false,
        });
      }),
    TIMEOUT,
  );
});
