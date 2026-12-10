import { createHash, randomBytes } from "node:crypto";
import { chromium, type Browser, type Page, type Response as PageResponse } from "playwright";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, migrate, withServerOnFreshDb, type Server, type TestDb } from "./pg/harness.mjs";

// AC10 of #112 (record clinical changes), in a real browser against
// `next start` on a fresh database, written before the implementation, in a
// separate session, from the approved spec (v2, with the notes of its second
// review). PR 112-0 ships it with no app code and no migration, so it is red
// on main by design, until 112a merges: on main step 1's form saves the
// patient and shows its toast, then `changes` is [], not one patient_created
// row. AC1–AC9 are in pg-audit-changes.test.ts.
//
// The test starts its own server on a fresh database (the harness's
// `withServerOnFreshDb`). As admin it adds the account th1, a c1 therapist,
// and a session for it through the real auth_session_create, and hands the
// token to the browser as the mada_session cookie. Everything else is done on
// the screens: the patient, the session and every save.
//
// `changes(db)` is, as admin, SELECT clinic_id, staff_id, patient_id, kind,
// session_id FROM audit_events WHERE kind NOT IN ('patient_opened',
// 'session_opened') ORDER BY id, or { error: <SQLSTATE> } when the query
// fails: the screens' own opens write rows too, and they are #111's. A row is
// written [clinic, account, patient, kind, session].
//
// How a save is awaited. The wizard saves 0.8 s after the last change, in one
// PATCH of all 17 fields. Its hint stays the same between saves and the
// network is quiet before the debounce fires, so neither shows that a save
// has happened. For every save the wait for the session's PATCH response is
// registered before the action and awaited together with it (so a failed
// action is the failure reported, and a save that never comes fails the step
// after 15 s), its status is asserted, then the network is left to go idle,
// and only then are the rows and the stored row read. One action per save: a
// click on a wizard step is a save too.
//
// The browser: playwright's bundled Chromium headless shell, else the
// installed Google Chrome (`channel: "chrome"`), else the test fails with
// both errors and the fix. It is never skipped.

/** About 17 awaited saves, three retries of 4.8 s each and the page loads: twice AE8's limit. */
const TIMEOUT = 2 * (SERVER_START_MS + 120_000);

/** The fixed "createdAt" of the account the test adds. */
const CREATED_AT = "2026-12-01T09:00:00.000Z";

/** The seed's first patient, as the list shows it. */
const P1_NAME = "محمد عبدالله العتيبي";

/* The screens' own words, each copied from the component that renders it. */

/** app/(clinic)/patients/page.tsx: the toolbar button that opens the form's drawer. */
const NEW_PATIENT = "مريض جديد";
/** components/forms/PatientForm.tsx: the name field's label, the save button and its two toasts. */
const NAME_LABEL = "الاسم الكامل";
const SAVE_PATIENT = "حفظ المريض";
const PATIENT_ADDED = "أُضيف المريض";
const PATIENT_NOT_SAVED = "تعذّر حفظ المريض";
/** app/(clinic)/patients/[id]/page.tsx. */
const START_SESSION = "بدء جلسة سريرية";
/** lib/data/steps.ts: the wizard's steps after the first. */
const STEP_PLAN = "الخطة والتمارين";
const STEP_REPORT = "التقرير";
const STEP_HANDOUT = "نشرة المريض";
/** components/session/StepPlan.tsx. */
const DX_LABEL = "التشخيص المعتمد";
const COMMON_DX = "تشخيصات شائعة:";
const ADVICE_LABEL = "نصائح وإرشادات للمريض";
/** components/session/StepReport.tsx. */
const MANUAL_MODE = "نسخ ولصق يدوي";
const REVIEW_PASTED = "مراجعة التقرير الملصوق";
const SEAL = "اعتماد بختم الطبيب";
const SEALED_TOAST = "اعتُمد التقرير";
const UNSEAL = "إلغاء الاعتماد للتعديل";
/** components/session/SessionWizard.tsx: the save hint, the finish button and its two toasts. */
const SAVED = "حُفظ تلقائياً";
const SAVE_FAILED = "تعذّر الحفظ — يُعاد تلقائياً";
const FINISH = "إنهاء وحفظ الجلسة";
const FINISH_FAILED = "تعذّر حفظ الجلسة";
const FINISHED = "حُفظت الجلسة وأُنشئت فاتورتها";

/* What the test types. */

const UI_PATIENT = "مريض الواجهة";
const UNSAVED_PATIENT = "مريض لم يُحفظ";
const DIALOGUE = "حوار من الواجهة";
const DX_TYPED = "تشخيص مكتوب";
const DX_REFUSED_THEN_SAVED = "تشخيص بعد العطل";
const ADVICE = "نصيحة مكتوبة";
const PASTED = "تقرير ملصوق";
const REPORT_EDITED = "تقرير محرَّر باليد";

/** The two spans in the wizard's top bar: index 0 the therapist, index 1 the save hint. */
const HINT = ".view > div.no-print:first-child > span.meta";
/** The one toast, in the root layout; its text stays after it hides. */
const TOAST = ".toast[role=status]";

/** AC5's first break: no row can be inserted. */
const BREAK = `ALTER TABLE audit_events ADD CONSTRAINT ac_refuse CHECK (false) NOT VALID`;
const REPAIR = `ALTER TABLE audit_events DROP CONSTRAINT ac_refuse`;

/** Launches Chromium: the bundled one, else Google Chrome. */
async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #112 test.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

type Ctx = { db: TestDb; server: Server; defer: (cleanup: () => unknown) => void };

/* ─── The audit record ─────────────────────────────────────────────────── */

/** One audit_events row: [clinic, account, patient, kind, session]. */
type EventRow = [string, string, string, string, string | null];
type Changes = EventRow[] | { error: string };

/** Every change row, as admin, in id order; `{ error: <SQLSTATE> }` when the query fails. */
async function changes(db: TestDb): Promise<Changes> {
  try {
    return (
      await db.query(
        `SELECT clinic_id, staff_id, patient_id, kind, session_id FROM audit_events
         WHERE kind NOT IN ('patient_opened', 'session_opened') ORDER BY id`,
      )
    ).map((r): EventRow => [r.clinic_id, r.staff_id, r.patient_id, r.kind, r.session_id]);
  } catch (e) {
    const err = e as { code?: string; message: string };
    return { error: err.code ?? err.message };
  }
}

/** The rows the test expects in the table so far, in order. */
function ledger() {
  const rows: EventRow[] = [];
  return {
    /** Adds the rows a step writes, and gives every row expected so far. */
    plus(...more: EventRow[]): EventRow[] {
      rows.push(...more);
      return [...rows];
    },
  };
}

/** Some columns of the session's stored row, as admin; a marker when there is none. */
async function stored(db: TestDb, id: string, columns: string[]): Promise<Record<string, unknown> | string> {
  const rows = await db.query(`SELECT * FROM sessions WHERE id = $1`, [id]);
  if (rows.length !== 1) return `${rows.length} sessions rows with id ${id}`;
  return Object.fromEntries(columns.map((c) => [c, rows[0][c]]));
}

async function invoiceCount(db: TestDb): Promise<number> {
  const [{ n }] = await db.query(`SELECT count(*)::int AS n FROM invoices`);
  return n as number;
}

/* ─── Setup ────────────────────────────────────────────────────────────── */

/** sha256 of the cookie token, as #46 D3 defines it (the harness's rule). */
const tokenHash = (token: string) => createHash("sha256").update(`mada-session/v1\n${token}`, "utf8").digest("hex");

/**
 * Counts the page's requests in flight. `idle()` resolves once none has been
 * in flight for `quiet` ms, or after `max` ms whatever is still open; the row
 * counts that follow fail if a request was still on its way.
 */
function trackNetwork(page: Page) {
  let inFlight = 0;
  let lastChange = Date.now();
  page.on("request", () => {
    inFlight++;
    lastChange = Date.now();
  });
  const done = () => {
    inFlight = Math.max(0, inFlight - 1);
    lastChange = Date.now();
  };
  page.on("requestfinished", done);
  page.on("requestfailed", done);
  return async function idle(quiet = 700, max = 15_000) {
    const deadline = Date.now() + max;
    for (;;) {
      if (inFlight === 0 && Date.now() - lastChange >= quiet) return;
      if (Date.now() > deadline) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  };
}

/**
 * The setup: th1 added as admin and signed in, and a signed-in page whose
 * requests are counted. Not navigated yet. The browser is closed in a
 * deferred cleanup.
 */
async function setup(ctx: Ctx) {
  const { db, server } = ctx;
  await migrate(server.base);
  await db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ('th1', 'د. ليلى الحربي', NULL, 'th1@ac10.test', $1)`, [
    CREATED_AT,
  ]);
  await db.query(`INSERT INTO memberships(staff_id, clinic_id, role, "createdAt") VALUES ('th1', 'c1', 'therapist', $1)`, [CREATED_AT]);
  const token = randomBytes(32).toString("base64url");
  await db.query(`SELECT auth_session_create($1, 'th1')`, [tokenHash(token)]);

  const browser = await launchBrowser();
  ctx.defer(() => browser.close());
  const bctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await bctx.addCookies([{ name: "mada_session", value: token, url: server.base }]);
  const page = await bctx.newPage();
  const idle = trackNetwork(page);
  /** After a page load: the load's own network idle, then the page's requests. */
  const settled = async () => {
    await page.waitForLoadState("networkidle");
    await idle();
  };
  return { page, idle, settled };
}

/* ─── Reading the page ─────────────────────────────────────────────────── */

/** The save hint's trimmed text; a marker string when the wizard's top bar isn't there. */
async function hintText(page: Page): Promise<string> {
  const n = await page.locator(HINT).count();
  if (n !== 2) return `<${HINT} count ${n}, not 2>`;
  return ((await page.locator(HINT).nth(1).textContent()) ?? "").trim();
}

/** The hint, after waiting up to 15 s for it to read `text`: the screen updates a tick after the response. */
async function hintOnce(page: Page, text: string): Promise<string> {
  await page
    .waitForFunction(([sel, want]) => document.querySelectorAll(sel)[1]?.textContent?.trim() === want, [HINT, text] as const, {
      timeout: 15_000,
    })
    .catch(() => {});
  return hintText(page);
}

/** The toast's text, after waiting up to 15 s for it to read `text`. */
async function toastOnce(page: Page, text: string): Promise<string> {
  await page
    .waitForFunction(([sel, want]) => document.querySelector(sel)?.textContent?.trim() === want, [TOAST, text] as const, { timeout: 15_000 })
    .catch(() => {});
  return ((await page.locator(TOAST).textContent()) ?? "").trim();
}

/** Which of `strings` the content area's rendered text contains. */
async function shownInView(page: Page, strings: string[]): Promise<string[]> {
  const text = await page.locator(".view").innerText();
  return strings.filter((s) => text.includes(s));
}

const where = (page: Page) => `current URL ${page.url()}`;

/** Opens the patient form's drawer on /patients, fills the name, and gives the save button. */
async function patientForm(page: Page, name: string) {
  await page.locator(".view .toolbar button", { hasText: NEW_PATIENT }).click({ timeout: 10_000 });
  const drawer = page.locator(".view .drawer.show");
  await drawer
    .locator(".field", { has: page.locator("label", { hasText: NAME_LABEL }) })
    .locator("input")
    .fill(name, { timeout: 10_000 });
  return drawer.locator("button", { hasText: SAVE_PATIENT });
}

/** The response to the form's POST /api/patients, registered now. */
const patientPost = (page: Page) =>
  page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/patients", { timeout: 15_000 });

describe("#112 one action on the screens is one change row, and a refused save says so in the existing words (browser)", () => {
  it(
    "AC10: creating a patient writes one patient_created row; in the wizard each save that changes the diagnosis, the report or its seal writes its one row and a save of the dialogue, a step or the advice writes none; finishing writes one session_finished row; while the row can't be written the wizard shows its failed-save hint and retries until it lands, the finish and the patient form show their failed-save toasts, and nothing is saved",
    () =>
      withServerOnFreshDb(async (ctx) => {
        // Done-when 1 (D1, D2, D10, D11). On main step 1's form saves the
        // patient and shows its toast, then `changes` is [].
        const { db, server } = ctx;
        const { page, idle, settled } = await setup(ctx);
        const want = ledger();
        /** Asserts the change rows so far, after the rows a step writes. */
        const rowsAre = async (label: string, ...more: EventRow[]) =>
          expect(await changes(db), `${label}: changes; ${where(page)}`).toEqual(want.plus(...more));

        // 1. The patient form: one save, one row.
        await page.goto(`${server.base}/patients`);
        const saveButton = await patientForm(page, UI_PATIENT);
        const [created] = await Promise.all([patientPost(page), saveButton.click({ timeout: 10_000 })]);
        expect(created.status(), `1. the form's POST /api/patients; ${where(page)}`).toBe(201);
        const patientId = String(((await created.json()) as { patient?: { id?: unknown } }).patient?.id ?? "no-patient-id");
        expect(await toastOnce(page, PATIENT_ADDED), `1. the toast; ${where(page)}`).toBe(PATIENT_ADDED);
        await page.waitForURL((u) => u.pathname === `/patients/${patientId}`, { timeout: 15_000 });
        await page.locator(".view h3", { hasText: UI_PATIENT }).first().waitFor({ state: "visible", timeout: 15_000 });
        await settled();
        await rowsAre("1. after the form saves", ["c1", "th1", patientId, "patient_created", null]);

        // 2. A new session from the patient's page.
        await page.locator(".view button", { hasText: START_SESSION }).click({ timeout: 10_000 });
        await page.waitForURL((u) => u.pathname === "/session" && u.searchParams.has("id"), { timeout: 15_000 });
        const id = new URL(page.url()).searchParams.get("id") ?? "no-session-id";
        expect(id, "2. the session id in the wizard's URL").toMatch(/^[A-Za-z0-9_-]+$/);
        const sessionPath = `/api/sessions/${id}`;
        await page.locator(".view textarea.tall").waitFor({ state: "visible", timeout: 15_000 });
        await idle();
        await rowsAre("2. once the wizard shows the new session (starting it writes no row)");

        const isPatch = (r: PageResponse) => r.request().method() === "PATCH" && new URL(r.url()).pathname === sessionPath;
        const isFinish = (r: PageResponse) => r.request().method() === "POST" && new URL(r.url()).pathname === `${sessionPath}/finish`;
        /**
         * The session's next PATCH response, with the wait registered before
         * `action` and awaited together with it: a save that never comes
         * fails here after 15 s, and a failed action is the failure reported.
         */
        const patchAfter = async (action: () => Promise<unknown>, accept: (r: PageResponse) => boolean = () => true) => {
          const [res] = await Promise.all([page.waitForResponse((r) => isPatch(r) && accept(r), { timeout: 15_000 }), action()]);
          return res;
        };
        const row = (kind: string): EventRow => ["c1", "th1", patientId, kind, id];
        /**
         * One save: the action, its own PATCH and that PATCH's status, then
         * the idle network, then the rows it wrote and what it stored.
         */
        const save = async (label: string, action: () => Promise<unknown>, kinds: string[], storedAfter: Record<string, unknown>) => {
          const res = await patchAfter(action);
          expect(res.status(), `${label}: its PATCH; ${where(page)}`).toBe(200);
          await idle();
          await rowsAre(label, ...kinds.map(row));
          expect(await stored(db, id, Object.keys(storedAfter)), `${label}: the stored row`).toEqual(storedAfter);
        };
        const step = (label: string) => page.locator(".view .wiz-step", { hasText: label });
        const dxBox = page.locator(".view .field", { has: page.locator("label", { hasText: DX_LABEL }) }).locator("textarea");

        // Five saves on the first two steps.
        await save("2. fill the dialogue box", () => page.locator(".view textarea.tall").fill(DIALOGUE, { timeout: 10_000 }), [], {
          dialogue: DIALOGUE,
          step: 0,
        });
        await save(`2. click the step ${STEP_PLAN}`, () => step(STEP_PLAN).click({ timeout: 10_000 }), [], { step: 1, dx: "" });
        await save(`2. fill the ${DX_LABEL} box`, () => dxBox.fill(DX_TYPED, { timeout: 10_000 }), ["diagnosis_changed"], { dx: DX_TYPED });
        const chip = page.locator(`.view .chips-label:has-text("${COMMON_DX}") + .chips > button.chip-btn`).first();
        const chipText = ((await chip.textContent({ timeout: 10_000 })) ?? "").trim();
        expect(chipText, `2. the first chip under ${COMMON_DX}`).not.toBe("");
        const dxAfterChip = `${DX_TYPED}\n${chipText}`;
        await save(`2. click the first chip under ${COMMON_DX}`, () => chip.click({ timeout: 10_000 }), ["diagnosis_changed"], { dx: dxAfterChip });
        await save(
          `2. fill the box under ${ADVICE_LABEL}`,
          () =>
            page
              .locator(".view .field", { has: page.locator("label", { hasText: ADVICE_LABEL }) })
              .locator("textarea")
              .fill(ADVICE, { timeout: 10_000 }),
          [],
          { advice: ADVICE, dx: dxAfterChip },
        );

        // 3. The report: a pasted draft, its seal, its unseal, an edit by hand.
        await save(`3. click the step ${STEP_REPORT}`, () => step(STEP_REPORT).click({ timeout: 10_000 }), [], { step: 2, report: "" });
        // Neither the mode nor the paste box is a save: no PATCH to wait for.
        await page.locator(".view .card > .mode-toggle button", { hasText: MANUAL_MODE }).click({ timeout: 10_000 });
        await page.locator(".view .card textarea.tall").fill(PASTED, { timeout: 10_000 });
        await save(
          `3. click ${REVIEW_PASTED}`,
          () => page.locator(".view .card button", { hasText: REVIEW_PASTED }).click({ timeout: 10_000 }),
          ["report_changed"],
          { report: PASTED, sealed: 0 },
        );
        // The seal's toast shows at the click, before the save: it is read
        // inside the action, ahead of the PATCH.
        let sealToast = "";
        await save(
          `3. click ${SEAL}`,
          async () => {
            await page.locator(".view .report-draft .rf button", { hasText: SEAL }).click({ timeout: 10_000 });
            sealToast = await toastOnce(page, SEALED_TOAST);
          },
          ["report_sealed"],
          { report: PASTED, sealed: 1 },
        );
        expect(sealToast, `3. the toast at the click on ${SEAL}`).toBe(SEALED_TOAST);
        expect((await stored(db, id, ["sealDate"])) as unknown, "3. the stored seal date").not.toEqual({ sealDate: "" });
        await save(
          `3. click ${UNSEAL}`,
          () => page.locator(".view .report-draft .rf button", { hasText: UNSEAL }).click({ timeout: 10_000 }),
          ["report_unsealed"],
          { report: PASTED, sealed: 0 },
        );
        await save(
          "3. fill the report editor",
          () => page.locator(".view .report-draft textarea").fill(REPORT_EDITED, { timeout: 10_000 }),
          ["report_changed"],
          { report: REPORT_EDITED, sealed: 0 },
        );

        // 4. While no row can be written: a save that needs none still lands,
        // one that needs one fails, says so, and is retried until it lands.
        await db.query(BREAK);
        await save(`4. click the step ${STEP_PLAN} while the insert is broken`, () => step(STEP_PLAN).click({ timeout: 10_000 }), [], {
          step: 1,
          dx: dxAfterChip,
        });

        const refused = await patchAfter(() => dxBox.fill(DX_REFUSED_THEN_SAVED, { timeout: 10_000 }));
        expect(refused.status(), `4. the PATCH of the new diagnosis while the insert is broken; ${where(page)}`).toBe(503);
        // The wait for the retry is registered at once; the checks of the
        // first failure run while it is on its way (4.8 s after the answer).
        const retry = await patchAfter(async () => {
          expect(await hintOnce(page, SAVE_FAILED), `4. the hint after the 503; ${where(page)}`).toBe(SAVE_FAILED);
          await idle();
          await rowsAre("4. after the refused save");
          expect(await stored(db, id, ["dx"]), "4. the stored dx after the refused save").toEqual({ dx: dxAfterChip });
        });
        expect(retry.status(), `4. the retry's PATCH, still broken; ${where(page)}`).toBe(503);
        const hintAgain = await hintOnce(page, SAVE_FAILED);
        expect(
          { hint: hintAgain, "the hint matches [A-Za-z]": /[A-Za-z]/.test(hintAgain) },
          `4. the hint after the retry; ${where(page)}`,
        ).toEqual({ hint: SAVE_FAILED, "the hint matches [A-Za-z]": false });
        await idle();
        await rowsAre("4. after the refused retry");
        expect(await stored(db, id, ["dx"]), "4. the stored dx after the refused retry").toEqual({ dx: dxAfterChip });

        // Repaired: a later retry lands, with its one row.
        const landed = await patchAfter(
          () => db.query(REPAIR),
          (r) => r.status() === 200,
        );
        expect(landed.status(), "4. the retry after the repair").toBe(200);
        expect(await hintOnce(page, SAVED), `4. the hint once the retry lands; ${where(page)}`).toBe(SAVED);
        await idle();
        await rowsAre("4. once the retry lands", row("diagnosis_changed"));
        expect(await stored(db, id, ["dx"]), "4. the stored dx once the retry lands").toEqual({ dx: DX_REFUSED_THEN_SAVED });

        // 5. Finishing. The click sends its own PATCH of the 17 fields, then
        // POST …/finish only if that PATCH succeeded, so both are awaited.
        await db.query(BREAK);
        await save(`5. click the step ${STEP_HANDOUT} while the insert is broken`, () => step(STEP_HANDOUT).click({ timeout: 10_000 }), [], {
          step: 3,
          status: "draft",
        });
        const invoicesBefore = await invoiceCount(db);
        const finishButton = page.locator(".view button", { hasText: FINISH });
        /** A click on the finish button, with both of its requests' responses. */
        const finishClick = async () => {
          const [patch, finish] = await Promise.all([
            page.waitForResponse(isPatch, { timeout: 15_000 }),
            page.waitForResponse(isFinish, { timeout: 15_000 }),
            finishButton.click({ timeout: 10_000 }),
          ]);
          return { PATCH: patch.status(), "POST finish": finish.status() };
        };

        expect(await finishClick(), `5. the click on ${FINISH} while the insert is broken; ${where(page)}`).toEqual({
          PATCH: 200,
          "POST finish": 503,
        });
        expect(await toastOnce(page, FINISH_FAILED), `5. the toast; ${where(page)}`).toBe(FINISH_FAILED);
        await idle();
        expect(
          { path: new URL(page.url()).pathname, search: new URL(page.url()).search },
          "5. the URL after the refused finish",
        ).toEqual({ path: "/session", search: `?id=${id}` });
        expect(await stored(db, id, ["status", "finishedAt"]), "5. the stored session after the refused finish").toEqual({
          status: "draft",
          finishedAt: null,
        });
        expect(await invoiceCount(db), "5. invoices after the refused finish").toBe(invoicesBefore);
        await rowsAre("5. after the refused finish");

        await db.query(REPAIR);
        expect(await finishClick(), `5. the click on ${FINISH} after the repair; ${where(page)}`).toEqual({ PATCH: 200, "POST finish": 200 });
        expect(await toastOnce(page, FINISHED), `5. the toast; ${where(page)}`).toBe(FINISHED);
        await page.waitForURL((u) => u.pathname === `/patients/${patientId}`, { timeout: 15_000 });
        await page.locator(".view h3", { hasText: UI_PATIENT }).first().waitFor({ state: "visible", timeout: 15_000 });
        await settled();
        await rowsAre("5. once the session is finished", row("session_finished"));
        expect(await stored(db, id, ["status"]), "5. the stored session once finished").toEqual({ status: "final" });
        expect(await invoiceCount(db), "5. invoices once finished").toBe(invoicesBefore + 1);

        // 6. The patient form while no row can be written: its failed-save
        // toast, and no patient.
        await db.query(BREAK);
        await page.goto(`${server.base}/patients`);
        const saveAgain = await patientForm(page, UNSAVED_PATIENT);
        const [notCreated] = await Promise.all([patientPost(page), saveAgain.click({ timeout: 10_000 })]);
        expect(notCreated.status(), `6. the form's POST /api/patients while the insert is broken; ${where(page)}`).toBe(503);
        expect(await toastOnce(page, PATIENT_NOT_SAVED), `6. the toast; ${where(page)}`).toBe(PATIENT_NOT_SAVED);
        await page.reload();
        await page.locator(".view").getByText(P1_NAME).first().waitFor({ state: "visible", timeout: 15_000 });
        await settled();
        expect(await shownInView(page, [P1_NAME, UI_PATIENT, UNSAVED_PATIENT]), `6. the list after a reload; ${where(page)}`).toEqual([
          P1_NAME,
          UI_PATIENT,
        ]);
        expect(
          (await db.query(`SELECT count(*)::int AS n FROM patients WHERE name = $1`, [UNSAVED_PATIENT]))[0].n,
          "6. patients with the refused name",
        ).toBe(0);
        await rowsAre("6. after the refused create");
        await db.query(REPAIR);
      }),
    TIMEOUT,
  );
});
