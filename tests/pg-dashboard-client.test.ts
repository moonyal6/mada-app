import { chromium, type Browser, type Page } from "playwright";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, migrate, signIn, withServerOnFreshDb, type Server, type TestDb } from "./pg/harness.mjs";

// T9-T12 of #261 (Rebuild the home dashboard around patients and sessions),
// part 261-0: the /dashboard page in a real browser against `next start` on a
// fresh database, written before the implementation, in a separate session,
// from the approved spec (revision 1). PR 261-0 ships them with no app code,
// so T9-T12 are all red on main by design, until 261a merges:
//  - T9: main has no `جلسات غير مكتملة` or `مرضى بحاجة إلى متابعة` tile or
//    card, and no `متابعة الجلسة` link.
//  - T10: main renders `مواعيد اليوم`, `تنبيهات المخزون`, `الدخل المُحصّل`,
//    `إدارة المواعيد`, `إدارة المخزون` and links to /appointments and /inventory
//    in the main content.
//  - T11: main has no `لا مرضى بعد. أضف أول مريض لتبدأ.` message and no
//    `إضافة مريض` link on the dashboard.
//  - T12: main has neither `لا جلسات غير مكتملة.` nor `لا مرضى بحاجة إلى متابعة.`.
//
// Each test starts its own server on a fresh database (`withServerOnFreshDb`),
// inserts its clinic, patients and sessions as admin with SQL, signs a new
// owner in with SQL (`signIn`) and hands its token to the browser as the
// mada_session cookie. The sidebar (`nav.nav`) is outside the main content
// (`.view`), which is where the page's own links are looked for.
//
// The browser: playwright's bundled Chromium headless shell, else the
// installed Google Chrome, else the test fails with both errors and the fix.
// It is never skipped. The tests import no app code.

const TIMEOUT = SERVER_START_MS + 120_000;

const T_PATIENTS = "إجمالي المرضى";
const T_UNFINISHED = "جلسات غير مكتملة";
const T_FOLLOWUP = "مرضى بحاجة إلى متابعة";
const RESUME = "متابعة الجلسة";
const EMPTY_CLINIC = "لا مرضى بعد. أضف أول مريض لتبدأ.";
const EMPTY_UNFINISHED = "لا جلسات غير مكتملة.";
const EMPTY_FOLLOWUP = "لا مرضى بحاجة إلى متابعة.";

async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #261 tests.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

type Ctx = { db: TestDb; server: Server; defer: (cleanup: () => unknown) => void };

/* ─── Seeding, as admin ────────────────────────────────────────────────── */

const DAY_MS = 86_400_000;

/** The clinicToday() formula, for the instant `ms`. */
function riyadhDay(ms: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}

async function addClinic(db: TestDb, id: string): Promise<void> {
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [id, `عيادة ${id}`, new Date().toISOString()]);
}

async function addPatient(db: TestDb, clinic: string, id: string, name: string): Promise<void> {
  await db.query(
    `INSERT INTO patients(id, name, "caseKey", status, "createdAt", clinic_id) VALUES ($1, $2, 'back', 'نشط', '2026-12-01T09:00:00.000Z', $3)`,
    [id, name, clinic],
  );
}

async function addSession(
  db: TestDb,
  clinic: string,
  s: { id: string; patientId: string; status: "draft" | "final"; createdAt: string; finishedAt?: string | null; exercises?: number },
): Promise<void> {
  const selected: Record<string, unknown> = {};
  for (let i = 0; i < (s.exercises ?? 0); i++) selected[`ex${i}`] = { sets: 1 };
  await db.query(
    `INSERT INTO sessions(id, "patientId", status, "therapistName", date, selected, "handoutToken", "createdAt", "updatedAt", "finishedAt", clinic_id)
     VALUES ($1, $2, $3, 'معالج', '2026-12-01', $4, $5, $6, $6, $7, $8)`,
    [s.id, s.patientId, s.status, JSON.stringify(selected), `tok_${s.id}`, s.createdAt, s.finishedAt ?? null, clinic],
  );
}

/**
 * A patient with a final plan of `exercises` exercises finished three days
 * before `now` (daysElapsed = 4, slots = exercises x 4) and `checks` distinct
 * (day, exIdx) cells done, in day order from today backwards.
 */
async function addPlanPatient(
  db: TestDb,
  clinic: string,
  p: { id: string; name: string; exercises: number; checks: number; now: number },
): Promise<void> {
  await addPatient(db, clinic, p.id, p.name);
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
      await db.query(`INSERT INTO adherence("sessionId", day, "exIdx", done, "updatedAt", clinic_id) VALUES ($1, $2, $3, 1, $4, $5)`, [
        sid,
        riyadhDay(p.now - k * DAY_MS),
        ex,
        new Date().toISOString(),
        clinic,
      ]);
      left--;
    }
  }
  expect(left, `seeded all ${p.checks} checks of ${p.id}`).toBe(0);
}

/* ─── The browser ──────────────────────────────────────────────────────── */

/** A page signed in as a new owner of `clinic`, on /dashboard, after the stat grid has rendered. */
async function openDashboard({ db, server, defer }: Ctx, clinic: string): Promise<Page> {
  const { token } = await signIn(server.base, db, { clinicId: clinic, role: "owner" });
  const browser = await launchBrowser();
  defer(() => browser.close());
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addCookies([{ name: "mada_session", value: token, url: server.base }]);
  const page = await ctx.newPage();
  await page.goto(`${server.base}/dashboard`);
  await page.waitForLoadState("networkidle");
  await page.locator(".view .statgrid").waitFor({ state: "visible", timeout: 20_000 });
  return page;
}

const view = (page: Page) => page.locator(".view");
const tile = (page: Page, label: string) => page.locator(".view .stat", { has: page.locator(".l", { hasText: label }) });
const card = (page: Page, heading: string) =>
  page.locator(".view .card", { has: page.getByRole("heading", { name: heading, exact: true }) });

/** The tile's value text, or null when the tile is not on the page. */
async function tileValue(page: Page, label: string): Promise<string | null> {
  const t = tile(page, label);
  return (await t.count()) === 1 ? ((await t.locator(".v").textContent())?.trim() ?? null) : null;
}

describe("#261 the home dashboard in a browser", () => {
  it(
    "T9: the tiles carry the counts, each draft resumes at /session?id=, and follow-up rows show a dash or the percentage",
    () =>
      withServerOnFreshDb(async (ctx) => {
        await migrate(ctx.server.base);
        const now = Date.now();
        const c = "t9";
        await addClinic(ctx.db, c);
        // 4 patients, 3 drafts, 2 in follow-up: the three tile values differ.
        await addPlanPatient(ctx.db, c, { id: "t9_t", name: "تركي", exercises: 5, checks: 4, now }); // 4 / 20 = 20%
        await addPlanPatient(ctx.db, c, { id: "t9_h1", name: "هيفاء", exercises: 2, checks: 8, now }); // 100%
        await addPlanPatient(ctx.db, c, { id: "t9_h2", name: "هند", exercises: 2, checks: 8, now }); // 100%
        await addPatient(ctx.db, c, "t9_n", "نورة"); // no plan: null
        await addSession(ctx.db, c, { id: "t9_d1", patientId: "t9_n", status: "draft", createdAt: "2026-12-05T09:00:00.000Z" });
        await addSession(ctx.db, c, { id: "t9_d2", patientId: "t9_h1", status: "draft", createdAt: "2026-12-04T09:00:00.000Z" });
        await addSession(ctx.db, c, { id: "t9_d3", patientId: "t9_h2", status: "draft", createdAt: "2026-12-03T09:00:00.000Z" });

        const before = riyadhDay(now);
        const page = await openDashboard(ctx, c);
        // Midnight guard: a Riyadh day that changed shifts the slots, so the answer can't be trusted.
        expect(riyadhDay(Date.now()), "the Riyadh day did not change while the test ran").toBe(before);

        expect(await tileValue(page, T_PATIENTS), `tile ${T_PATIENTS}`).toBe("٤");
        expect(await tileValue(page, T_UNFINISHED), `tile ${T_UNFINISHED}`).toBe("٣");
        expect(await tileValue(page, T_FOLLOWUP), `tile ${T_FOLLOWUP}`).toBe("٢");

        const unfinished = card(page, T_UNFINISHED);
        expect(await unfinished.count(), `a card headed ${T_UNFINISHED}`).toBe(1);
        const links = unfinished.locator("a", { hasText: RESUME });
        expect(await links.count(), `${RESUME} links`).toBe(3);
        const hrefs = await links.evaluateAll((as) => as.map((a) => a.getAttribute("href")));
        expect(hrefs).toEqual(["/session?id=t9_d1", "/session?id=t9_d2", "/session?id=t9_d3"]);

        const follow = card(page, T_FOLLOWUP);
        expect(await follow.count(), `a card headed ${T_FOLLOWUP}`).toBe(1);
        const rowText = async (name: string) => (await follow.locator(".info-row", { hasText: name }).first().textContent()) ?? "";
        const nora = await rowText("نورة");
        expect(nora, "the null row shows a dash").toContain("—");
        expect(nora, "the null row never shows a percentage").not.toMatch(/[٠-٩]٪/);
        expect(await rowText("تركي")).toContain("٢٠٪");
        expect(await follow.locator(".info-row", { hasText: "هيفاء" }).count(), "a 100% patient is not in follow-up").toBe(0);

        await links.first().click();
        await page.waitForURL((u) => u.pathname === "/session" && u.search === "?id=t9_d1", { timeout: 15_000 });
      }),
    TIMEOUT,
  );

  it(
    "T10: none of the removed appointment, stock or income content is on the page, and no link to those screens in the main content",
    () =>
      withServerOnFreshDb(async (ctx) => {
        await migrate(ctx.server.base);
        const c = "t10";
        await addClinic(ctx.db, c);
        await addPatient(ctx.db, c, "t10_p", "مريض");
        await ctx.db.query(`INSERT INTO appointments(id, "patientId", date, time, type, status, clinic_id) VALUES ('t10_a', 't10_p', $1, '09:00', 'كشف', 'محجوز', $2)`, [
          riyadhDay(Date.now()),
          c,
        ]);
        await ctx.db.query(`INSERT INTO invoices(id, "patientId", date, items, total, paid, clinic_id) VALUES ('t10_i', 't10_p', $1, '[]', 300, 1, $2)`, [riyadhDay(Date.now()), c]);
        await ctx.db.query(`INSERT INTO inventory(id, name, qty, min, unit, clinic_id) VALUES ('t10_n', 'صنف شحيح', 1, 5, 'قطعة', $1)`, [c]);

        const page = await openDashboard(ctx, c);
        const text = (await view(page).textContent()) ?? "";
        expect(text, "the page rendered its content").toContain(T_PATIENTS);
        for (const gone of ["مواعيد اليوم", "تنبيهات المخزون", "الدخل المُحصّل", "إدارة المواعيد", "إدارة المخزون"]) {
          expect(text, `the main content must not carry ${gone}`).not.toContain(gone);
        }
        for (const href of ["/appointments", "/inventory", "/billing"]) {
          expect(await page.locator(`.view a[href="${href}"]`).count(), `links to ${href} in the main content`).toBe(0);
        }
      }),
    TIMEOUT,
  );

  it(
    "T11: an empty clinic shows the add-first-patient message and link, zero tiles, and no NaN or undefined",
    () =>
      withServerOnFreshDb(async (ctx) => {
        await migrate(ctx.server.base);
        const c = "t11";
        await addClinic(ctx.db, c);
        const page = await openDashboard(ctx, c);

        const text = (await view(page).textContent()) ?? "";
        expect(text, "the empty-clinic message").toContain(EMPTY_CLINIC);
        const add = page.locator(".view a", { hasText: "إضافة مريض" });
        expect(await add.count(), "one إضافة مريض link").toBe(1);
        expect(await add.getAttribute("href")).toBe("/patients");
        for (const label of [T_PATIENTS, T_UNFINISHED, T_FOLLOWUP]) {
          expect(await tileValue(page, label), `tile ${label}`).toBe("٠");
        }
        expect(text).not.toContain("NaN");
        expect(text).not.toContain("undefined");
      }),
    TIMEOUT,
  );

  it(
    "T12: patients at 100% and no drafts show both card empties and not the empty-clinic message",
    () =>
      withServerOnFreshDb(async (ctx) => {
        await migrate(ctx.server.base);
        const now = Date.now();
        const c = "t12";
        await addClinic(ctx.db, c);
        await addPlanPatient(ctx.db, c, { id: "t12_a", name: "أسيل", exercises: 2, checks: 8, now });
        await addPlanPatient(ctx.db, c, { id: "t12_b", name: "بدر", exercises: 3, checks: 12, now });

        const before = riyadhDay(now);
        const page = await openDashboard(ctx, c);
        expect(riyadhDay(Date.now()), "the Riyadh day did not change while the test ran").toBe(before);

        const text = (await view(page).textContent()) ?? "";
        expect(text, "the no-drafts empty").toContain(EMPTY_UNFINISHED);
        expect(text, "the no-follow-up empty").toContain(EMPTY_FOLLOWUP);
        expect(text, "not the empty-clinic message").not.toContain(EMPTY_CLINIC);
        expect(await tileValue(page, T_PATIENTS)).toBe("٢");
        expect(await tileValue(page, T_UNFINISHED)).toBe("٠");
        expect(await tileValue(page, T_FOLLOWUP)).toBe("٠");
      }),
    TIMEOUT,
  );
});
