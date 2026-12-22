import { chromium, type Browser } from "playwright";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { startAnthropicStub } from "./pg/anthropic-stub.mjs";
import { SERVER_START_MS, createTestDb, makeDataDir, migrate, request, signIn, startServer, withCleanup, type TestDb } from "./pg/harness.mjs";
import { rmSync } from "node:fs";

// T19 of #144 (Report allowance per plan), part 144b-0: the report step in a
// real browser against `next start` on a fresh database and the model stub
// (tests/pg/anthropic-stub.mjs), written before the implementation, in a
// separate session, from the approved spec (v2). PR 144b-0 ships it with no
// app code, so it is red on main by design, until 144b merges.
//
// What it does on main: the used-up clinic's click is answered 200 with the
// stub's text (the route doesn't count), so the draft appears and the status
// line shows no REPORT_ALLOWANCE_USED. The control, a clinic with room, is
// green on main and stays so.
//
// Two active Individual clinics (allowance 1, 1 seat, the period
// [2026-02-28T21:00:00Z, 2026-03-31T21:00:00Z), the clock replaced as admin at
// 2026-03-10T21:00:00Z): k1's allowance is used up (one slot taken with the
// real report_reserve / report_settle as mada_app), k2 has room. Each owner is
// signed in with SQL (`signIn`) and its token is handed to the browser as the
// mada_session cookie. The patient and the draft session are made through the
// API. The browser: playwright's bundled Chromium, else the installed Google
// Chrome, else the test fails with both errors. It is never skipped.

const TIMEOUT = 2 * SERVER_START_MS + 120_000;

// The spec's REPORT_ALLOWANCE_USED, copied byte for byte.
const REPORT_ALLOWANCE_USED =
  "نفد عدد التقارير المتاح في خطة العيادة لهذه الفترة. يبدأ العد من جديد مع الفترة القادمة، ويمكن لمالك العيادة تغيير الخطة من صفحة الاشتراك.";
const STUB_TEXT = "تقرير تجريبي للجلسة من الخادم الوهمي";
const CREATED_AT = "2026-12-01T09:00:00.000Z";

async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #144 test.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

/** One admin transaction with the statements in order. */
async function adminTx(db: TestDb, statements: { sql: string; params?: unknown[] }[], url = db.ownerUrl, clinic: string | null = null) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("BEGIN");
    if (clinic !== null) await client.query(`SELECT set_config('app.clinic_id', $1, true)`, [clinic]);
    let rows: Record<string, unknown>[] = [];
    for (const s of statements) rows = (await client.query(s.sql, s.params)).rows;
    await client.query("COMMIT");
    return rows;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/** A clinic on individual v1 (allowance 1), active, 1 seat, the period [S, E). */
async function activeClinic(db: TestDb, id: string) {
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [id, `عيادة ${id}`, CREATED_AT]);
  await adminTx(db, [
    { sql: `SELECT set_config('mada.subscription_cause', 'founder', true)` },
    {
      sql: `UPDATE subscriptions SET reason = 'اختبار', status = 'active', plan_code = 'individual', plan_version = 1, seats = 1,
              price_per_seat_override_halalas = NULL, current_period_start = '2026-02-28T21:00:00Z', current_period_end = '2026-03-31T21:00:00Z'
            WHERE clinic_id = $1`,
      params: [id],
    },
  ]);
}

/** A setup request that must answer `status`; returns its JSON. */
async function must(base: string, method: string, url: string, cookie: string, status: number, body?: unknown) {
  const res = await request(base, method, url, { cookie, body });
  if (res.status !== status) throw new Error(`setup: ${method} ${url} answered ${res.status} ${JSON.stringify(res.body)}, not ${status}`);
  return res.body as { patient: { id: string }; session: { id: string } };
}

describe("#144 report allowance in the browser (144b-0)", () => {
  it(
    "T19: with the allowance used up, the report step shows exactly the allowance sentence and no draft, and a clinic with room gets the model's text in its draft",
    () =>
      withCleanup(async (defer) => {
        const db = await createTestDb();
        defer(db.drop);
        const stub = await startAnthropicStub();
        defer(stub.stop);
        stub.setDefault({ kind: "text", text: STUB_TEXT });
        const dataDir = makeDataDir();
        defer(() => rmSync(dataDir, { recursive: true, force: true }));
        const server = await startServer({
          dataDir,
          env: { DATABASE_URL: db.url, ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: stub.url },
        });
        defer(server.stop);
        await migrate(server.base);

        await db.query(
          `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats,
                             report_allowance_per_seat, features, active, public, created_at)
           VALUES ('individual', 1, 'الفردي', 'Individual', 20000, 1, 1, 1, ARRAY[]::text[], true, true, $1)`,
          [CREATED_AT],
        );
        await db.query(
          `CREATE OR REPLACE FUNCTION public.billing_now() RETURNS timestamptz LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$ BEGIN RETURN '2026-03-10T21:00:00Z'::timestamptz; END $$`,
        );
        await activeClinic(db, "k1");
        await activeClinic(db, "k2");
        const o1 = await signIn(server.base, db, { clinicId: "k1", role: "owner" });
        const o2 = await signIn(server.base, db, { clinicId: "k2", role: "owner" });
        // k1's one slot, taken the real way.
        const slot = (
          await adminTx(db, [{ sql: `SELECT public.report_reserve('k1', 'session_report') AS r` }], db.url, "k1")
        )[0].r as { answer: string; id: number };
        if (slot.answer !== "reserved") throw new Error(`setup: report_reserve answered ${JSON.stringify(slot)}`);
        await adminTx(db, [{ sql: `SELECT public.report_settle('k1', ${Number(slot.id)}::bigint, 'counted') AS r` }], db.url, "k1");

        const sessionOf = async (cookie: string) => {
          const patient = (await must(server.base, "POST", "/api/patients", cookie, 201, { name: "مريض اختبار", caseKey: "back" })).patient.id;
          return (await must(server.base, "POST", "/api/sessions", cookie, 201, { patientId: patient })).session.id;
        };
        const s1 = await sessionOf(o1.cookie);
        const s2 = await sessionOf(o2.cookie);

        const browser = await launchBrowser();
        defer(() => browser.close());

        /** Opens the session at the report step, clicks generate, and reports what the page shows. */
        const generate = async (token: string, sessionId: string) => {
          const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
          await ctx.addCookies([{ name: "mada_session", value: token, url: server.base }]);
          const page = await ctx.newPage();
          await page.goto(`${server.base}/session?id=${sessionId}`);
          await page.locator(".wiz-step", { hasText: "التقرير" }).click({ timeout: 15_000 });
          const [res] = await Promise.all([
            page.waitForResponse((r) => new URL(r.url()).pathname === "/api/report" && r.request().method() === "POST", { timeout: 15_000 }),
            page.getByRole("button", { name: "توليد التقرير" }).click({ timeout: 10_000 }),
          ]);
          // Either the status line (an error) or the draft (a success) settles the click.
          await page
            .waitForFunction(
              () =>
                [...document.querySelectorAll(".status-line")].some((e) => (e.textContent ?? "").includes("تعذّر") || !(e.textContent ?? "").includes("جارٍ")) ||
                document.querySelector(".report-draft") !== null,
              undefined,
              { timeout: 10_000 },
            )
            .catch(() => {});
          const statusLines = (await page.locator(".status-line").allTextContents()).map((t) => t.trim());
          const preview = page.locator(".report-draft .report-preview");
          return {
            status: res.status(),
            "status lines": statusLines,
            "draft panels": await page.locator(".report-draft").count(),
            "draft text": (await preview.count()) > 0 ? ((await preview.first().textContent()) ?? "").trim() : null,
            url: page.url(),
          };
        };

        const refused = await generate(o1.token, s1);
        const callsAfterRefused = stub.calls();
        const control = await generate(o2.token, s2);

        expect(
          {
            "the used-up clinic": { status: refused.status, "status lines": refused["status lines"], "draft panels": refused["draft panels"] },
            "the model calls before the control": callsAfterRefused,
            "the clinic with room": { status: control.status, "status lines": control["status lines"], "draft text": control["draft text"] },
          },
          `${refused.url}; ${control.url}`,
        ).toEqual({
          "the used-up clinic": { status: 403, "status lines": [REPORT_ALLOWANCE_USED], "draft panels": 0 },
          "the model calls before the control": 0,
          "the clinic with room": { status: 200, "status lines": [], "draft text": STUB_TEXT },
        });
      }),
    TIMEOUT,
  );
});
